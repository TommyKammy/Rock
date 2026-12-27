import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { openDb } from '@rock/db';

const DB_NAME = 'rock_mvp_test_documents';
process.env.ROCK_DB = DB_NAME;
let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB_NAME, true);
  db = openDb(DB_NAME);
  app = createApp(db);
});
after(() => db.close());

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
const get = async (user: string, path: string) => {
  const r = await call(user, 'GET', path);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
};
const one = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows[0];
const all = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;

const DTO_KEYS = [
  'account_id', 'created_at', 'created_by', 'created_by_name', 'deal_id', 'doc',
  'id', 'title', 'updated_at', 'updated_by', 'updated_by_name', 'version',
];

const noteDoc = (title: string, body: string) => ({
  version: 1,
  id: 'note-test-' + title,
  title,
  blocks: [
    {
      id: 'block-1', type: 'paragraph', props: {}, children: [],
      text: [{ text: body }],
    },
  ],
});

let dealId = '';
let dealDocId = '';
let dealDoc: any;
let accountId = '';
let accountDocId = '';
let dealDocV1: any;

test('a rep creates a deal document: full DTO, deal event, touched_at refreshed but customer-contact stall unchanged, audit and outbox', async () => {
  const deals = await get(USER.aoki, '/deals');
  const aokiDeals = deals.filter((d: any) => d.owner_id === USER.aoki && d.is_open);
  assert.ok(aokiDeals.length > 0);
  const chosen = aokiDeals[0];
  dealId = chosen.id;

  // Make the chosen open deal quiet enough to be stalled before the document is created (no customer contact for 30 days).
  await db.write((q) => q(`update rock.deal set touched_at = now() - interval '30 days', last_contact_at = now() - interval '30 days' where id = $1 and tenant_id = $2`, [dealId, TENANT]));
  const before = await get(USER.aoki, `/deals/${dealId}`);
  assert.equal(before.is_stalled, true);
  assert.ok(before.quiet_days >= 29, `quiet_days=${before.quiet_days}`);

  const initialDoc = noteDoc('初回商談メモ', '次回は 12/24 に技術検証を実施する。');
  const created = await call(USER.aoki, 'POST', `/deals/${dealId}/documents`, { title: '初回商談メモ', doc: initialDoc });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  dealDoc = created.body;
  dealDocId = dealDoc.id;
  dealDocV1 = structuredClone(dealDoc);

  assert.deepEqual(Object.keys(dealDoc).sort(), DTO_KEYS);
  assert.match(dealDoc.id, /^[0-9a-f-]{36}$/i);
  assert.equal(dealDoc.deal_id, dealId);
  assert.equal(dealDoc.account_id, null);
  assert.equal(dealDoc.title, '初回商談メモ');
  assert.deepEqual(dealDoc.doc, initialDoc);
  assert.equal(dealDoc.version, 1);
  assert.equal(dealDoc.created_by, USER.aoki);
  assert.equal(dealDoc.created_by_name, '青木 陽');
  assert.equal(dealDoc.updated_by, USER.aoki);
  assert.equal(dealDoc.updated_by_name, '青木 陽');
  assert.equal(typeof dealDoc.created_at, 'string');
  assert.equal(typeof dealDoc.updated_at, 'string');
  for (const hidden of ['tenant_id', 'archived_at']) assert.equal(Object.hasOwn(dealDoc, hidden), false, hidden);

  const row = await one('select tenant_id, archived_at, deal_id, account_id, doc from rock.note_document where id = $1', [dealDocId]);
  assert.equal(row.tenant_id, TENANT);
  assert.equal(row.archived_at, null);
  assert.equal(row.deal_id, dealId);
  assert.equal(row.account_id, null);
  assert.deepEqual(row.doc, initialDoc);

  const after = await get(USER.aoki, `/deals/${dealId}`);
  // Authoring an internal document is not customer contact: the stall clock stays where it was.
  assert.equal(after.is_stalled, true);
  assert.ok(after.quiet_days >= 29, `quiet_days=${after.quiet_days}`);
  assert.equal(new Date(after.last_contact_at).getTime(), new Date(before.last_contact_at).getTime());
  assert.ok(new Date(after.touched_at).getTime() > new Date(before.touched_at).getTime());
  assert.equal(after.version, before.version, 'document activity must not bump deal.version');
  assert.equal(after.events.length, before.events.length + 1);
  assert.equal(after.events[0].kind, 'document');
  assert.equal(after.events[0].body, '議事録『初回商談メモ』を作成');
  assert.equal(after.events[0].actor, '青木 陽');

  const audit = await one(`select actor_id, outcome, object_type, object_id, detail from rock.audit_event where action = 'document.create' and object_id = $1`, [dealDocId]);
  assert.equal(audit.outcome, 'success');
  assert.equal(audit.actor_id, USER.aoki);
  assert.equal(audit.object_type, 'document');
  const outbox = await one(`select event_type, aggregate_type, aggregate_id, payload from rock.outbox_event where aggregate_id = $1`, [dealDocId]);
  assert.equal(outbox.event_type, 'document.created');
  assert.equal(outbox.aggregate_type, 'document');
  assert.equal(outbox.payload.title, '初回商談メモ');

  const listed = await get(USER.aoki, `/deals/${dealId}/documents`);
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0], dealDoc);
  const fetched = await get(USER.aoki, `/documents/${dealDocId}`);
  assert.deepEqual(fetched, dealDoc);

  const overview = await get(USER.aoki, '/overview');
  assert.ok(overview.attention.some((d: any) => d.id === dealId && d.is_stalled === true), 'document creation alone does not hide a stalled deal from attention');
});

test('a manager can read and edit a subordinate\'s document; doc-only update skips validatePatch; updated_by/title/deal_event are tracked', async () => {
  const listed = await get(USER.east, `/deals/${dealId}/documents`);
  assert.ok(listed.some((d: any) => d.id === dealDocId));
  assert.equal((await call(USER.east, 'GET', `/documents/${dealDocId}`)).status, 200);

  // Updating the document touches the record but, without customer contact, the deal stays stalled.
  await db.write((q) => q(`update rock.deal set touched_at = now() - interval '30 days', last_contact_at = now() - interval '30 days' where id = $1 and tenant_id = $2`, [dealId, TENANT]));
  const beforeDocUpdate = await get(USER.aoki, `/deals/${dealId}`);
  assert.equal(beforeDocUpdate.is_stalled, true);
  const contactBeforeUpdate = beforeDocUpdate.last_contact_at;
  const eventCountBefore = beforeDocUpdate.events.length;

  const docV2 = noteDoc('初回商談メモ', '上長が追記：見積条件は 12/24 の技術検証後に確定。');
  const docOnly = await call(USER.east, 'PATCH', `/documents/${dealDocId}`, { version: 1, doc: docV2 });
  assert.equal(docOnly.status, 200, JSON.stringify(docOnly.body));
  assert.deepEqual(Object.keys(docOnly.body).sort(), DTO_KEYS);
  assert.equal(docOnly.body.version, 2);
  assert.equal(docOnly.body.title, '初回商談メモ');
  assert.deepEqual(docOnly.body.doc, docV2);
  assert.equal(docOnly.body.created_by, USER.aoki);
  assert.equal(docOnly.body.created_by_name, '青木 陽');
  assert.equal(docOnly.body.updated_by, USER.east);
  assert.equal(docOnly.body.updated_by_name, '白石 悠');

  const dealAfterDocOnly = await get(USER.aoki, `/deals/${dealId}`);
  assert.equal(dealAfterDocOnly.is_stalled, true);
  assert.ok(dealAfterDocOnly.quiet_days >= 29);
  assert.equal(new Date(dealAfterDocOnly.last_contact_at).getTime(), new Date(contactBeforeUpdate).getTime());
  assert.ok(new Date(dealAfterDocOnly.touched_at).getTime() > new Date(beforeDocUpdate.touched_at).getTime());
  assert.equal(dealAfterDocOnly.events.length, eventCountBefore + 1);
  assert.equal(dealAfterDocOnly.events[0].kind, 'document');
  assert.equal(dealAfterDocOnly.events[0].body, '議事録『初回商談メモ』を更新');
  assert.equal(dealAfterDocOnly.events[0].actor, '白石 悠');

  const docUpdateAudits = await all(`select detail from rock.audit_event where action = 'document.update' and object_id = $1 and outcome = 'success' order by id`, [dealDocId]);
  assert.equal(docUpdateAudits.length, 1);
  assert.deepEqual(docUpdateAudits[0].detail.fields, ['doc']);
  const docUpdateOutbox = await one(`select event_type, payload from rock.outbox_event where event_type = 'document.updated' and aggregate_id = $1 order by id desc`, [dealDocId]);
  assert.deepEqual(docUpdateOutbox.payload.fields, ['doc']);
  assert.equal(docUpdateOutbox.payload.version, 2);

  // Updating title and doc together passes title through AccessKit validatePatch.
  const docV3 = noteDoc('更新後の議事録', '12/24 14:00 技術検証。');
  const both = await call(USER.east, 'PATCH', `/documents/${dealDocId}`, { version: 2, title: '更新後の議事録', doc: docV3 });
  assert.equal(both.status, 200, JSON.stringify(both.body));
  assert.deepEqual(Object.keys(both.body).sort(), DTO_KEYS);
  assert.equal(both.body.version, 3);
  assert.equal(both.body.title, '更新後の議事録');
  assert.deepEqual(both.body.doc, docV3);
  assert.equal(both.body.updated_by, USER.east);
  assert.equal(both.body.updated_by_name, '白石 悠');

  const lastAudit = await one(`select detail from rock.audit_event where action = 'document.update' and object_id = $1 and outcome = 'success' order by id desc`, [dealDocId]);
  assert.deepEqual(lastAudit.detail.fields, ['title', 'doc']);
  const dealAfterBoth = await get(USER.east, `/deals/${dealId}`);
  assert.equal(dealAfterBoth.events[0].body, '議事録『更新後の議事録』を更新');
  dealDoc = both.body;
});

test('stale version gives 409 without changing anything; other reps and sideways managers get the same 404 as a missing record', async () => {
  const beforeDoc = await get(USER.aoki, `/documents/${dealDocId}`);
  const beforeEventCount = (await one('select count(*)::int as n from rock.deal_event where deal_id = $1', [dealId])).n;
  const beforeAuditCount = (await one("select count(*)::int as n from rock.audit_event where object_id = $1 and outcome = 'success'", [dealDocId])).n;
  const beforeOutboxCount = (await one('select count(*)::int as n from rock.outbox_event where aggregate_id = $1', [dealDocId])).n;

  const stale = await call(USER.aoki, 'PATCH', `/documents/${dealDocId}`, { version: 1, title: '古い版の更新', doc: noteDoc('x', 'stale') });
  assert.equal(stale.status, 409);
  assert.deepEqual(await get(USER.aoki, `/documents/${dealDocId}`), beforeDoc);
  const staleArchive = await call(USER.aoki, 'POST', `/documents/${dealDocId}/archive`, { version: 1 });
  assert.equal(staleArchive.status, 409);
  assert.deepEqual(await get(USER.aoki, `/documents/${dealDocId}`), beforeDoc);
  assert.equal((await one('select count(*)::int as n from rock.deal_event where deal_id = $1', [dealId])).n, beforeEventCount);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where object_id = $1 and outcome = 'success'", [dealDocId])).n, beforeAuditCount);
  assert.equal((await one('select count(*)::int as n from rock.outbox_event where aggregate_id = $1', [dealDocId])).n, beforeOutboxCount);

  const missing = '11111111-1111-4111-8111-111111111111';
  const same404 = (a: { status: number; body: any }, b: { status: number; body: any }) => {
    assert.deepEqual({ status: a.status, error: a.body.error, code: a.body.code }, { status: b.status, error: b.body.error, code: b.body.code });
    assert.match(String(a.body.errorId), /^err_[0-9a-f]{16}$/);
    assert.match(String(b.body.errorId), /^err_[0-9a-f]{16}$/);
  };
  for (const other of [USER.fujino, USER.west]) {
    const docGet = await call(other, 'GET', `/documents/${dealDocId}`);
    const missingGet = await call(other, 'GET', `/documents/${missing}`);
    assert.equal(docGet.status, 404);
    same404(docGet, missingGet);

    const docPatch = await call(other, 'PATCH', `/documents/${dealDocId}`, { version: beforeDoc.version, title: '乗っ取り' });
    const missingPatch = await call(other, 'PATCH', `/documents/${missing}`, { version: beforeDoc.version, title: '乗っ取り' });
    assert.equal(docPatch.status, 404);
    same404(docPatch, missingPatch);

    const docArchive = await call(other, 'POST', `/documents/${dealDocId}/archive`, { version: beforeDoc.version });
    const missingArchive = await call(other, 'POST', `/documents/${missing}/archive`, { version: beforeDoc.version });
    assert.equal(docArchive.status, 404);
    same404(docArchive, missingArchive);

    const dealList = await call(other, 'GET', `/deals/${dealId}/documents`);
    const missingList = await call(other, 'GET', `/deals/${missing}/documents`);
    assert.equal(dealList.status, 404);
    same404(dealList, missingList);

    const dealCreate = await call(other, 'POST', `/deals/${dealId}/documents`, { title: '侵入メモ', doc: noteDoc('侵入', 'x') });
    const missingCreate = await call(other, 'POST', `/deals/${missing}/documents`, { title: '侵入メモ', doc: noteDoc('侵入', 'x') });
    assert.equal(dealCreate.status, 404);
    same404(dealCreate, missingCreate);
  }
  assert.deepEqual(await get(USER.east, `/documents/${dealDocId}`), beforeDoc);
  assert.equal((await one('select count(*)::int as n from rock.note_document where deal_id = $1', [dealId])).n, 1);
  assert.equal((await call(USER.aoki, 'GET', '/documents/not-a-uuid')).status, 404);
  assert.equal((await call(USER.aoki, 'GET', '/deals/not-a-uuid/documents')).status, 404);
  assert.equal((await call(null, 'GET', `/documents/${dealDocId}`)).status, 401);
});

test('unknown keys, malformed or oversized doc, bad title, and AccessKit denials are refused without changing the document', async () => {
  const current = await get(USER.aoki, `/documents/${dealDocId}`);
  assert.equal(current.version, 3);
  const auditsBefore = (await one("select count(*)::int as n from rock.audit_event where action = 'document.update' and outcome = 'success' and object_id = $1", [dealDocId])).n;
  const deniedBefore = (await one("select count(*)::int as n from rock.audit_event where object_id = $1 and outcome = 'denied'", [dealDocId])).n;
  const eventCountBefore = (await one('select count(*)::int as n from rock.deal_event where deal_id = $1', [dealId])).n;
  const docCountBefore = (await one('select count(*)::int as n from rock.note_document where deal_id = $1', [dealId])).n;

  // Unknown keys are rejected by the host.
  for (const badBody of [
    { version: current.version, title: 'x', tenant_id: 'x' },
    { version: current.version, title: 'x', owner_id: USER.aoki },
    { version: current.version, extra: true },
    { version: current.version },
  ]) {
    const r = await call(USER.aoki, 'PATCH', `/documents/${dealDocId}`, badBody);
    assert.equal(r.status, 422, JSON.stringify(badBody));
  }
  assert.equal((await call(USER.aoki, 'POST', `/deals/${dealId}/documents`, { title: 'x', doc: {}, tenant_id: TENANT })).status, 422);
  assert.equal((await call(USER.aoki, 'POST', `/deals/${dealId}/documents`, { title: 'x', doc: {}, deal_id: dealId })).status, 422);
  assert.equal((await call(USER.aoki, 'POST', `/documents/${dealDocId}/archive`, { version: current.version, extra: 1 })).status, 422);

  // Host validation of the opaque doc: plain JSON object only, JSON string length <= 512 KiB.
  for (const badDoc of [
    null,
    [],
    'not json',
    '{"version":1,"blocks":[]}',
    JSON.stringify('just a string'),
    JSON.stringify([1, 2, 3]),
    42,
    true,
    { payload: 'x'.repeat(512 * 1024) },
  ]) {
    const created = await call(USER.aoki, 'POST', `/deals/${dealId}/documents`, { title: '不正な文書', doc: badDoc });
    assert.equal(created.status, 422, 'POST ' + JSON.stringify(badDoc).slice(0, 80));
    const patched = await call(USER.aoki, 'PATCH', `/documents/${dealDocId}`, { version: current.version, doc: badDoc });
    assert.equal(patched.status, 422, 'PATCH ' + JSON.stringify(badDoc).slice(0, 80));
  }
  for (const badTitle of ['', '   ', 'あ'.repeat(201)]) {
    const r = await call(USER.aoki, 'PATCH', `/documents/${dealDocId}`, { version: current.version, title: badTitle });
    assert.equal(r.status, 422, 'title ' + JSON.stringify(badTitle));
  }
  const afterBad = await get(USER.aoki, `/documents/${dealDocId}`);
  assert.deepEqual(afterBad, current);
  assert.equal((await one('select count(*)::int as n from rock.note_document where deal_id = $1', [dealId])).n, docCountBefore);
  assert.equal((await one('select count(*)::int as n from rock.deal_event where deal_id = $1', [dealId])).n, eventCountBefore);

  // A non-string title reaches AccessKit validatePatch -> INVALID_VALUE; the refusal is audit-logged.
  const denied = await call(USER.aoki, 'PATCH', `/documents/${dealDocId}`, { version: current.version, title: 123 });
  assert.equal(denied.status, 422);
  const deniedRow = await one(`select actor_id, object_id, detail from rock.audit_event where action = 'document.update' and outcome = 'denied' and object_id = $1 order by id desc limit 1`, [dealDocId]);
  assert.ok(deniedRow, 'denied audit row recorded');
  assert.equal(deniedRow.actor_id, USER.aoki);
  assert.equal(deniedRow.detail.reason, 'INVALID_VALUE');
  assert.equal((await one("select count(*)::int as n from rock.audit_event where object_id = $1 and outcome = 'denied'", [dealDocId])).n, deniedBefore + 1);
  assert.deepEqual(await get(USER.aoki, `/documents/${dealDocId}`), current);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'document.update' and outcome = 'success' and object_id = $1", [dealDocId])).n, auditsBefore);

  // doc must be a plain JSON object; strings (even JSON text) are rejected.
  const asString = await call(USER.aoki, 'PATCH', `/documents/${dealDocId}`, { version: current.version, doc: JSON.stringify(noteDoc('更新後の議事録', '文字列')) });
  assert.equal(asString.status, 422);
  assert.deepEqual(await get(USER.aoki, `/documents/${dealDocId}`), current);
  dealDoc = current;
});

test('account documents follow the account owner\'s visibility; unrelated reps get 404; updates do not touch deal events', async () => {
  const accounts = await get(USER.aoki, '/accounts');
  const owned = accounts.filter((a: any) => a.owner_id === USER.aoki);
  assert.ok(owned.length > 0);
  accountId = owned[0].id;

  const dealEventsBefore = (await one('select count(*)::int as n from rock.deal_event')).n;
  const accountDocData = noteDoc('取引先メモ', '取引先の全社方針メモ。');
  const created = await call(USER.aoki, 'POST', `/accounts/${accountId}/documents`, { title: '取引先メモ', doc: accountDocData });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  accountDocId = created.body.id;
  assert.deepEqual(Object.keys(created.body).sort(), DTO_KEYS);
  assert.equal(created.body.deal_id, null);
  assert.equal(created.body.account_id, accountId);
  assert.equal(created.body.version, 1);
  assert.equal(created.body.created_by, USER.aoki);
  assert.equal(created.body.updated_by, USER.aoki);
  assert.deepEqual(created.body.doc, accountDocData);

  const row = await one('select tenant_id, deal_id, account_id from rock.note_document where id = $1', [accountDocId]);
  assert.deepEqual([row.tenant_id, row.deal_id, row.account_id], [TENANT, null, accountId]);

  const listAoki = await get(USER.aoki, `/accounts/${accountId}/documents`);
  assert.deepEqual(listAoki, [created.body]);
  const listEast = await get(USER.east, `/accounts/${accountId}/documents`);
  assert.ok(listEast.some((d: any) => d.id === accountDocId));
  assert.deepEqual(await get(USER.east, `/documents/${accountDocId}`), created.body);

  const missing = '22222222-2222-4222-8222-222222222222';
  const same404 = (a: { status: number; body: any }, b: { status: number; body: any }) => {
    assert.deepEqual({ status: a.status, error: a.body.error, code: a.body.code }, { status: b.status, error: b.body.error, code: b.body.code });
  };
  for (const other of [USER.fujino, USER.west]) {
    const list = await call(other, 'GET', `/accounts/${accountId}/documents`);
    const missingList = await call(other, 'GET', `/accounts/${missing}/documents`);
    assert.equal(list.status, 404);
    same404(list, missingList);
    const create = await call(other, 'POST', `/accounts/${accountId}/documents`, { title: '横取り', doc: {} });
    const missingCreate = await call(other, 'POST', `/accounts/${missing}/documents`, { title: '横取り', doc: {} });
    assert.equal(create.status, 404);
    same404(create, missingCreate);
    const getDoc = await call(other, 'GET', `/documents/${accountDocId}`);
    const missingDoc = await call(other, 'GET', `/documents/${missing}`);
    assert.equal(getDoc.status, 404);
    same404(getDoc, missingDoc);
    const patch = await call(other, 'PATCH', `/documents/${accountDocId}`, { version: 1, title: '横取り更新' });
    const missingPatch = await call(other, 'PATCH', `/documents/${missing}`, { version: 1, title: '横取り更新' });
    assert.equal(patch.status, 404);
    same404(patch, missingPatch);
    const archive = await call(other, 'POST', `/documents/${accountDocId}/archive`, { version: 1 });
    const missingArchive = await call(other, 'POST', `/documents/${missing}/archive`, { version: 1 });
    assert.equal(archive.status, 404);
    same404(archive, missingArchive);
  }
  assert.equal((await one('select count(*)::int as n from rock.note_document where account_id = $1', [accountId])).n, 1);

  const updated = await call(USER.east, 'PATCH', `/documents/${accountDocId}`, { version: 1, title: '取引先メモ（上長更新）', doc: noteDoc('取引先メモ（上長更新）', '更新済み。') });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.version, 2);
  assert.equal(updated.body.title, '取引先メモ（上長更新）');
  assert.equal(updated.body.created_by, USER.aoki);
  assert.equal(updated.body.updated_by, USER.east);
  assert.equal(updated.body.updated_by_name, '白石 悠');
  assert.equal((await one('select count(*)::int as n from rock.deal_event')).n, dealEventsBefore, 'account document writes never add deal_event');
  const audit = await one("select detail from rock.audit_event where action = 'document.update' and object_id = $1 and outcome = 'success' order by id desc", [accountDocId]);
  assert.deepEqual(audit.detail.fields, ['title', 'doc']);
  const outbox = await one("select event_type, payload from rock.outbox_event where event_type = 'document.updated' and aggregate_id = $1 order by id desc", [accountDocId]);
  assert.equal(outbox.payload.accountId, accountId);

  // Archiving an account document hides it from reads/lists as well.
  const archived = await call(USER.east, 'POST', `/documents/${accountDocId}/archive`, { version: 2 });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.version, 3);
  assert.deepEqual(Object.keys(archived.body).sort(), DTO_KEYS);
  assert.equal((await call(USER.east, 'GET', `/documents/${accountDocId}`)).status, 404);
  assert.deepEqual(await get(USER.east, `/accounts/${accountId}/documents`), []);
  assert.equal((await one('select archived_at from rock.note_document where id = $1', [accountDocId])).archived_at instanceof Date, true);
});

test('deal document archive bumps version, emits audit/outbox, and hides it from reads/lists', async () => {
  const before = await get(USER.aoki, `/documents/${dealDocId}`);
  assert.equal(before.version, 3);
  const eventsBefore = (await one('select count(*)::int as n from rock.deal_event where deal_id = $1', [dealId])).n;

  const archived = await call(USER.aoki, 'POST', `/documents/${dealDocId}/archive`, { version: before.version });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.deepEqual(Object.keys(archived.body).sort(), DTO_KEYS);
  assert.equal(archived.body.version, 4);
  assert.equal(archived.body.title, before.title);
  assert.deepEqual(archived.body.doc, before.doc);
  assert.equal(archived.body.created_by, USER.aoki);
  assert.equal(archived.body.updated_by, USER.aoki);
  assert.equal(archived.body.updated_by_name, '青木 陽');

  const row = await one('select archived_at, version, updated_by from rock.note_document where id = $1', [dealDocId]);
  assert.equal(row.version, 4);
  assert.equal(row.updated_by, USER.aoki);
  assert.equal(row.archived_at instanceof Date, true);
  assert.equal((await one('select count(*)::int as n from rock.deal_event where deal_id = $1', [dealId])).n, eventsBefore, 'archive does not add a deal_event');

  const audit = await one("select actor_id, outcome, object_type from rock.audit_event where action = 'document.archive' and object_id = $1 and outcome = 'success'", [dealDocId]);
  assert.deepEqual([audit.actor_id, audit.outcome, audit.object_type], [USER.aoki, 'success', 'document']);
  const outbox = await one("select event_type, aggregate_type, aggregate_id from rock.outbox_event where aggregate_id = $1 and event_type = 'document.archived'", [dealDocId]);
  assert.deepEqual([outbox.event_type, outbox.aggregate_type, outbox.aggregate_id], ['document.archived', 'document', dealDocId]);

  const missing = '33333333-3333-4333-8333-333333333333';
  for (const user of [USER.aoki, USER.east]) {
    const gone = await call(user, 'GET', `/documents/${dealDocId}`);
    const missingGet = await call(user, 'GET', `/documents/${missing}`);
    assert.equal(gone.status, 404);
    assert.deepEqual({ status: gone.status, error: gone.body.error, code: gone.body.code }, { status: missingGet.status, error: missingGet.body.error, code: missingGet.body.code });
    const list = await get(user, `/deals/${dealId}/documents`);
    assert.equal(list.some((d: any) => d.id === dealDocId), false);
    assert.equal((await call(user, 'PATCH', `/documents/${dealDocId}`, { version: 4, title: '復活' })).status, 404);
    assert.equal((await call(user, 'POST', `/documents/${dealDocId}/archive`, { version: 4 })).status, 404);
  }
});
