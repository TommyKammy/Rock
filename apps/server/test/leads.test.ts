import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { openDb } from '@rock/db';
import { createApp } from '../src/app.ts';

// This file owns its throwaway database so parallel test files never share state.
const DB = 'rock_mvp_test_leads';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const parsed = await r.json().catch(() => undefined);
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => {
  const r = await call(user, 'GET', path);
  assert.equal(r.status, 200, `GET ${path}: ${JSON.stringify(r.body)}`);
  return r.body;
};
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;

const auditRows = async (action: string, outcome = 'success', objectId?: string) => rows(
  `select * from rock.audit_event where tenant_id = $1 and action = $2 and outcome = $3 ${objectId === undefined ? '' : 'and object_id = $4'} order by id`,
  objectId === undefined ? [TENANT, action, outcome] : [TENANT, action, outcome, objectId],
);
const outboxRows = async (eventType: string, aggregateId?: string) => rows(
  `select * from rock.outbox_event where tenant_id = $1 and event_type = $2 ${aggregateId === undefined ? '' : 'and aggregate_id = $3'} order by id`,
  aggregateId === undefined ? [TENANT, eventType] : [TENANT, eventType, aggregateId],
);
const counts = async () => (await rows(
  `select (select count(*)::int from rock.lead where tenant_id = $1) as leads,
     (select count(*)::int from rock.account where tenant_id = $1) as accounts,
     (select count(*)::int from rock.contact where tenant_id = $1) as contacts,
     (select count(*)::int from rock.deal where tenant_id = $1) as deals,
     (select count(*)::int from rock.deal_event where tenant_id = $1) as deal_events,
     (select count(*)::int from rock.audit_event where tenant_id = $1) as audits,
     (select count(*)::int from rock.outbox_event where tenant_id = $1) as outbox`, [TENANT]))[0];

let seq = 0;
const nextName = (prefix = 'テスト商会') => `${prefix}${++seq}`;
const MISSING = '11111111-1111-4111-8111-111111111111';
const NOT_FOUND = 'リードが見つかりません。';

async function newLead(user = USER.aoki, overrides: Record<string, unknown> = {}): Promise<any> {
  const r = await call(user, 'POST', '/leads', { companyName: nextName(), ...overrides });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const defaultCloseDate = async () => (await rows("select to_char(current_date + 30, 'YYYY-MM-DD') as d"))[0].d;
async function companyRecords(company: string) {
  return (await rows(
    `select
       (select count(*)::int from rock.account where tenant_id = $1 and name = $2) as accounts,
       (select count(*)::int from rock.contact c where c.tenant_id = $1 and c.account_id in (select id from rock.account where tenant_id = $1 and name = $2)) as contacts,
       (select count(*)::int from rock.deal d where d.tenant_id = $1 and d.account_id in (select id from rock.account where tenant_id = $1 and name = $2)) as deals`,
    [TENANT, company]))[0];
}

const DTO_KEYS = ['id', 'company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes', 'custom',
  'owner_id', 'owner_name', 'converted_at', 'converted_account_id', 'converted_contact_id', 'converted_deal_id',
  'version', 'created_at', 'updated_at', 'touched_at'].sort();
const searchable = (l: any, term: string) => [l.company_name, l.contact_name, l.email, l.notes].some((v) => String(v).toLowerCase().includes(term.toLowerCase()));

// ---------------------------------------------------------------------------
test('seed: 可視リードは担当3件・上長9件・部長18件、DTOの形は共通', async () => {
  const aoki = await get(USER.aoki, '/leads');
  assert.equal(aoki.length, 3);
  assert.ok(aoki.every((l: any) => l.owner_id === USER.aoki && l.owner_name === '青木 陽'));
  assert.equal(new Set(aoki.map((l: any) => l.status)).size >= 2, true, 'seed statuses are mixed');
  for (const l of aoki) {
    assert.deepEqual(Object.keys(l).sort(), DTO_KEYS);
    assert.deepEqual(l.custom, {});
    assert.equal(typeof l.estimated_amount, 'number');
    assert.equal(l.version, 1);
    assert.equal(l.converted_at, null); assert.equal(l.converted_account_id, null);
    assert.equal(l.converted_contact_id, null); assert.equal(l.converted_deal_id, null);
    assert.equal('tenant_id' in l, false); assert.equal('archived_at' in l, false);
  }
  const fujino = await get(USER.fujino, '/leads');
  assert.equal(fujino.length, 3); assert.ok(fujino.every((l: any) => l.owner_id === USER.fujino && l.owner_name === '藤野 澪'));
  const east = await get(USER.east, '/leads');
  assert.equal(east.length, 9);
  assert.deepEqual(new Set(east.map((l: any) => l.owner_id)), new Set([USER.aoki, USER.fujino, USER.manabe]));
  const west = await get(USER.west, '/leads');
  assert.equal(west.length, 9);
  assert.deepEqual(new Set(west.map((l: any) => l.owner_id)), new Set([USER.koyanagi, USER.hayase, USER.saegusa]));
  const director = await get(USER.director, '/leads');
  assert.equal(director.length, 18);
  assert.deepEqual(new Set(director.map((l: any) => l.owner_id)), new Set([USER.aoki, USER.fujino, USER.manabe, USER.koyanagi, USER.hayase, USER.saegusa]));
  for (const rep of [USER.aoki, USER.fujino, USER.manabe, USER.koyanagi, USER.hayase, USER.saegusa]) assert.equal(director.filter((l: any) => l.owner_id === rep).length, 3);
  assert.equal(director.filter((l: any) => l.owner_id === USER.east).length, 0);
  assert.equal(new Set(director.map((l: any) => l.id)).size, 18);
  assert.equal((await call(USER.west, 'GET', `/leads/${aoki[0].id}`)).status, 404);

  // empty query parameters mean "no filter"
  assert.deepEqual(await get(USER.east, '/leads?status=&q=&ownerId='), east);
  assert.equal((await call(USER.director, 'GET', `/leads/${aoki[0].id}`)).status, 200);

  assert.equal((await call(null, 'GET', '/leads')).status, 401);
  assert.equal((await call('00000000-0000-4000-8000-000000000000', 'GET', '/leads')).status, 401);
  for (const [method, suffix, body] of [['GET', '', undefined], ['PATCH', '', { version: 1, notes: 'x' }], ['POST', '/archive', { version: 1 }], ['POST', '/convert', {}]] as const) {
    const r = await call(USER.aoki, method, `/leads/not-an-id${suffix}`, body);
    assert.equal(r.status, 404, method + suffix);
    assert.equal(r.body.error, NOT_FOUND);
    assert.equal(r.body.code, 'NOT_FOUND');
    assert.match(String(r.body.errorId), /^err_[0-9a-f]{16}$/);
  }
});

test('seed: 状態・担当者フィルタと検索', async () => {
  const director = await get(USER.director, '/leads');
  const aoki = await get(USER.aoki, '/leads');
  const east = await get(USER.east, '/leads');
  for (const status of ['new', 'working', 'qualified', 'unqualified', 'converted']) {
    const got = await get(USER.director, `/leads?status=${status}`);
    assert.deepEqual(new Set(got.map((l: any) => l.id)), new Set(director.filter((l: any) => l.status === status).map((l: any) => l.id)), status);
    assert.ok(got.every((l: any) => l.status === status));
  }
  assert.equal((await get(USER.aoki, '/leads?status=qualified')).length, aoki.filter((l: any) => l.status === 'qualified').length);
  assert.equal((await call(USER.aoki, 'GET', '/leads?status=unknown')).status, 422);
  assert.equal((await call(USER.aoki, 'GET', '/leads?ownerId=not-a-uuid')).status, 422);

  // ownerId narrows within what the caller may already see; an invisible owner simply yields no rows.
  const eastForAoki = await get(USER.east, `/leads?ownerId=${USER.aoki}`);
  assert.equal(eastForAoki.length, 3); assert.ok(eastForAoki.every((l: any) => l.owner_id === USER.aoki));
  assert.deepEqual(await get(USER.aoki, `/leads?ownerId=${USER.fujino}`), []);
  assert.deepEqual(await get(USER.aoki, `/leads?ownerId=${USER.east}`), []);
  const eastQualifiedAoki = await get(USER.east, `/leads?ownerId=${USER.aoki}&status=qualified`);
  assert.deepEqual(new Set(eastQualifiedAoki.map((l: any) => l.id)), new Set(aoki.filter((l: any) => l.status === 'qualified').map((l: any) => l.id)));
  assert.equal((await get(USER.director, `/leads?ownerId=${USER.hayase}`)).length, 3);

  // q matches company / contact / email / notes, case-insensitively.
  const expectQ = (list: any[], term: string) => new Set(list.filter((l: any) => searchable(l, term)).map((l: any) => l.id));
  for (const term of ['見込み商会', '見込み商会13', '担当者7', 'LEAD7@EXAMPLE', 'web問い合わせ', '展示会']) {
    const got = await get(USER.aoki, `/leads?q=${encodeURIComponent(term)}`);
    const want = expectQ(aoki, term);
    assert.deepEqual(new Set(got.map((l: any) => l.id)), want, term);
  }
  assert.equal((await get(USER.aoki, '/leads?q=見込み商会13')).length, 1);
  assert.ok((await get(USER.aoki, '/leads?q=見込み商会1')).length >= 1);
  assert.deepEqual(await get(USER.east, `/leads?q=${encodeURIComponent('存在しない検索語')}`), []);
  assert.deepEqual(await get(USER.aoki, `/leads?q=${encodeURIComponent('  ')}`), aoki);
  // the title is not part of q, and notes of another owner never leak.
  assert.deepEqual(await get(USER.aoki, '/leads?q=購買担当'), []);
  assert.deepEqual(await get(USER.east, '/leads?q=zoki'), []);
});

// ---------------------------------------------------------------------------
test('作成: 必須・既定値・入力検証・ownerId権限と拒否監査', async () => {
  const minimal = await newLead(USER.aoki, { companyName: '  T3最小商会  ' });
  assert.equal(minimal.company_name, 'T3最小商会');
  assert.deepEqual([minimal.contact_name, minimal.title, minimal.email, minimal.phone, minimal.notes], ['', '', '', '', '']);
  assert.deepEqual([minimal.source, minimal.status, minimal.estimated_amount, minimal.custom], ['other', 'new', 0, {}]);
  assert.deepEqual([minimal.owner_id, minimal.owner_name, minimal.version], [USER.aoki, '青木 陽', 1]);
  assert.deepEqual([minimal.converted_at, minimal.converted_account_id, minimal.converted_contact_id, minimal.converted_deal_id], [null, null, null, null]);
  assert.deepEqual(Object.keys(minimal).sort(), DTO_KEYS);
  for (const k of ['created_at', 'updated_at', 'touched_at'] as const) assert.equal(Number.isNaN(Date.parse(minimal[k])), false, k);
  assert.deepEqual(await get(USER.aoki, `/leads/${minimal.id}`), minimal);
  assert.equal((await call(USER.fujino, 'GET', `/leads/${minimal.id}`)).status, 404);

  const createAudit = (await auditRows('lead.create', 'success', minimal.id)).at(-1);
  assert.deepEqual([createAudit.object_type, createAudit.actor_id, createAudit.outcome], ['lead', USER.aoki, 'success']);
  const created = (await outboxRows('lead.created', minimal.id));
  assert.equal(created.length, 1);
  assert.deepEqual([created[0].aggregate_type, created[0].payload.status, created[0].payload.source, created[0].payload.ownerId], ['lead', 'new', 'other', USER.aoki]);

  // manager/admin may specify ownerId, but only an active assignable user.
  const full = await call(USER.east, 'POST', '/leads', {
    companyName: 'T3満杯商会', contactName: ' 山田 太郎 ', title: '部長', email: '  Sales.Full@Example.TEST ', phone: '03-0000-0000',
    source: 'event', status: 'qualified', estimatedAmount: 1_000_000_000_000, notes: 'メモ本文', ownerId: USER.aoki,
  });
  assert.equal(full.status, 201, JSON.stringify(full.body));
  assert.deepEqual([full.body.company_name, full.body.contact_name, full.body.title, full.body.email, full.body.phone], ['T3満杯商会', '山田 太郎', '部長', 'sales.full@example.test', '03-0000-0000']);
  assert.deepEqual([full.body.source, full.body.status, full.body.estimated_amount, full.body.owner_id, full.body.owner_name], ['event', 'qualified', 1_000_000_000_000, USER.aoki, '青木 陽']);
  assert.equal((await outboxRows('lead.created', full.body.id))[0].payload.ownerId, USER.aoki);
  const admin = await call(USER.director, 'POST', '/leads', { companyName: 'T3部長作成商会', ownerId: USER.hayase });
  assert.equal(admin.status, 201); assert.deepEqual([admin.body.owner_id, admin.body.owner_name], [USER.hayase, '早瀬 律']);

  assert.equal((await call(USER.east, 'POST', '/leads', { companyName: 'T3範囲外割当', ownerId: USER.hayase })).status, 422);
  assert.equal((await call(USER.east, 'POST', '/leads', { companyName: 'T3不在割当', ownerId: MISSING })).status, 422);
  try {
    await db.write((q) => q('update rock.app_user set active = false where id = $1', [USER.saegusa]));
    const inactive = await call(USER.director, 'POST', '/leads', { companyName: 'T3休職者割当', ownerId: USER.saegusa });
    assert.equal(inactive.status, 422, 'inactive users are not assignable');
  } finally {
    await db.write((q) => q('update rock.app_user set active = true where id = $1', [USER.saegusa]));
  }
  const afterReactivate = await call(USER.director, 'POST', '/leads', { companyName: 'T3復職後割当', ownerId: USER.saegusa });
  assert.equal(afterReactivate.status, 201, JSON.stringify(afterReactivate.body));

  // reps may not set ownerId at all, not even to themselves: 422 + denied audit, nothing stored.
  const beforeDenied = await counts();
  for (const target of [USER.aoki, USER.fujino]) {
    const r = await call(USER.aoki, 'POST', '/leads', { companyName: `T3拒否されるリード${target === USER.aoki ? 'A' : 'B'}`, ownerId: target });
    assert.equal(r.status, 422); assert.equal(r.body.error, 'この項目を指定する権限がありません。');
  }
  const afterDenied = await counts();
  assert.deepEqual([afterDenied.leads, afterDenied.outbox], [beforeDenied.leads, beforeDenied.outbox]);
  assert.equal(afterDenied.audits, beforeDenied.audits + 2);
  const denied = (await auditRows('lead.create', 'denied')).filter((a) => a.detail.reason === 'FIELD_NOT_ALLOWED');
  assert.equal(denied.length, 2);
  for (const a of denied) {
    assert.deepEqual([a.actor_id, a.object_type, a.detail.reason], [USER.aoki, 'lead', 'FIELD_NOT_ALLOWED']);
    assert.equal((await outboxRows('lead.created', a.object_id)).length, 0);
  }
  const notAssignable = (await auditRows('lead.create', 'denied')).filter((a) => a.detail.reason === 'NOT_ASSIGNABLE');
  assert.equal(notAssignable.length, 3);
  assert.equal((await rows("select count(*)::int as n from rock.lead where company_name like 'T3拒否されるリード%'"))[0].n, 0);

  // invalid create input never stores a row.
  const base = { companyName: 'T3不正入力テスト商会' };
  const badCreates: [string, unknown][] = [
    ['body null', null], ['body array', []], ['body string', 'x'],
    ['missing companyName', {}], ['blank companyName', { companyName: '   ' }], ['long companyName', { companyName: 'あ'.repeat(121) }], ['non-string companyName', { companyName: 123 }],
    ['unknown key tenantId', { ...base, tenantId: TENANT }], ['unknown key custom', { ...base, custom: { a: 1 } }],
    ['long contactName', { ...base, contactName: 'あ'.repeat(101) }], ['long title', { ...base, title: 'あ'.repeat(101) }],
    ['bad email', { ...base, email: 'not-an-email' }], ['bad email no dot', { ...base, email: 'a@b' }], ['long email', { ...base, email: 'a'.repeat(246) + '@b.example' }],
    ['long phone', { ...base, phone: '0'.repeat(41) }], ['long notes', { ...base, notes: 'あ'.repeat(4001) }],
    ['bad source', { ...base, source: 'email' }], ['bad source type', { ...base, source: 1 }], ['bad status', { ...base, status: 'closed' }], ['converted on create', { ...base, status: 'converted' }],
    ['negative amount', { ...base, estimatedAmount: -1 }], ['fraction amount', { ...base, estimatedAmount: 1.5 }], ['string amount', { ...base, estimatedAmount: '100' }],
    ['too large amount', { ...base, estimatedAmount: 1_000_000_000_001 }], ['boolean amount', { ...base, estimatedAmount: true }],
  ];
  // a manager may name an owner, but a malformed id is still invalid input
  assert.equal((await call(USER.east, 'POST', '/leads', { ...base, ownerId: 'nope' })).status, 422);
  assert.equal((await call(USER.east, 'POST', '/leads', { ...base, ownerId: null })).status, 422);
  const beforeBad = await counts();
  for (const [label, body] of badCreates) {
    const r = await call(USER.aoki, 'POST', '/leads', body);
    assert.equal(r.status, 422, `${label}: ${JSON.stringify(r.body)}`);
  }
  const afterBad = await counts();
  assert.deepEqual([afterBad.leads, afterBad.accounts, afterBad.audits, afterBad.outbox], [beforeBad.leads, beforeBad.accounts, beforeBad.audits, beforeBad.outbox]);
});

// ---------------------------------------------------------------------------
test('更新: 通常項目の編集、version/touched_at更新、部分更新、no-op、不正入力と競合', async () => {
  const lead = await newLead(USER.aoki, { companyName: 'T4編集前商会', notes: '初期メモ', estimatedAmount: 100_000 });
  await new Promise((r) => setTimeout(r, 20));
  const r = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, {
    version: lead.version, companyName: 'T4編集後商会', contactName: ' 佐藤 花子 ', title: '課長', email: ' NEW.Mail@Example.test ', phone: '03-1111-2222',
    source: 'referral', status: 'working', estimatedAmount: 250_000, notes: '更新メモ',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const edited = r.body;
  assert.deepEqual([edited.company_name, edited.contact_name, edited.title, edited.email, edited.phone], ['T4編集後商会', '佐藤 花子', '課長', 'new.mail@example.test', '03-1111-2222']);
  assert.deepEqual([edited.source, edited.status, edited.estimated_amount, edited.notes, edited.owner_id, edited.owner_name], ['referral', 'working', 250_000, '更新メモ', USER.aoki, '青木 陽']);
  assert.equal(edited.version, lead.version + 1);
  assert.equal(Date.parse(edited.created_at), Date.parse(lead.created_at));
  assert.ok(Date.parse(edited.updated_at) > Date.parse(lead.updated_at), 'updated_at moves');
  assert.ok(Date.parse(edited.touched_at) > Date.parse(lead.touched_at), 'touched_at moves');
  const expectedFields = ['company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes'];
  const updateAudits = await auditRows('lead.update', 'success', lead.id);
  assert.equal(updateAudits.length, 1);
  assert.deepEqual([...updateAudits[0].detail.fields].sort(), [...expectedFields].sort());
  assert.equal(updateAudits[0].actor_id, USER.aoki);
  const updatedEvents = await outboxRows('lead.updated', lead.id);
  assert.equal(updatedEvents.length, 1);
  assert.deepEqual([...updatedEvents[0].payload.fields].sort(), [...expectedFields].sort());
  assert.deepEqual(await get(USER.aoki, `/leads/${lead.id}`), edited);

  // partial edit touches only the given field and bumps the version again
  const partial = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: edited.version, notes: '追記だけ' });
  assert.equal(partial.status, 200);
  assert.equal(partial.body.version, edited.version + 1);
  assert.deepEqual([partial.body.notes, partial.body.company_name, partial.body.estimated_amount], ['追記だけ', 'T4編集後商会', 250_000]);
  assert.deepEqual((await auditRows('lead.update', 'success', lead.id)).at(-1).detail.fields, ['notes']);

  // clearing optional fields, amount 0 and ordinary status moves are allowed
  const cleared = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: partial.body.version, contactName: '', title: '', email: '', phone: '', notes: '', estimatedAmount: 0, status: 'qualified', source: 'web' });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual([cleared.body.contact_name, cleared.body.title, cleared.body.email, cleared.body.phone, cleared.body.notes, cleared.body.estimated_amount, cleared.body.status, cleared.body.source], ['', '', '', '', '', 0, 'qualified', 'web']);
  const unqualified = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: cleared.body.version, status: 'unqualified' });
  assert.equal(unqualified.status, 200); assert.equal(unqualified.body.status, 'unqualified');

  // a version-only patch has no AccessKit-managed field to send: assertAllowed checks the action and the version still moves.
  await new Promise((r) => setTimeout(r, 20));
  const touchOnly = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: unqualified.body.version });
  assert.equal(touchOnly.status, 200, JSON.stringify(touchOnly.body));
  assert.equal(touchOnly.body.version, unqualified.body.version + 1);
  assert.ok(Date.parse(touchOnly.body.touched_at) > Date.parse(unqualified.body.touched_at));
  assert.deepEqual((await auditRows('lead.update', 'success', lead.id)).at(-1).detail.fields, []);
  assert.deepEqual((await outboxRows('lead.updated', lead.id)).at(-1).payload.fields, []);
  // the same value again also bumps the version (an update happened) but records no changed fields
  const same = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: touchOnly.body.version, status: 'unqualified' });
  assert.equal(same.status, 200); assert.equal(same.body.version, touchOnly.body.version + 1);
  assert.deepEqual((await auditRows('lead.update', 'success', lead.id)).at(-1).detail.fields, []);

  // invalid patches: all 422 and nothing changes or is audited
  let current = same.body;
  const beforeInvalid = await counts();
  const badPatches: [string, Record<string, unknown>][] = [
    ['unknown key custom', { custom: { a: 1 } }], ['unknown key tenantId', { tenantId: TENANT }], ['unknown key convertedAt', { convertedAt: null }],
    ['direct converted', { status: 'converted' }], ['bad status', { status: 'closed' }], ['bad source', { source: 'fax' }],
    ['bad email', { email: 'not-an-email' }], ['long email', { email: 'a'.repeat(246) + '@b.example' }],
    ['empty companyName', { companyName: '   ' }], ['long companyName', { companyName: 'あ'.repeat(121) }], ['long contactName', { contactName: 'あ'.repeat(101) }],
    ['long title', { title: 'あ'.repeat(101) }], ['long phone', { phone: '0'.repeat(41) }], ['long notes', { notes: 'あ'.repeat(4001) }],
    ['negative amount', { estimatedAmount: -1 }], ['fraction amount', { estimatedAmount: 1.5 }], ['string amount', { estimatedAmount: '100' }], ['too large amount', { estimatedAmount: 1_000_000_000_001 }],
    ['bad companyName type', { companyName: 5 }], ['bad ownerId shape', { ownerId: 'nope' }],
  ];
  for (const [label, patch] of badPatches) {
    const bad = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: current.version, ...patch });
    assert.equal(bad.status, 422, `${label}: ${JSON.stringify(bad.body)}`);
  }
  const afterInvalid = await counts();
  assert.deepEqual([afterInvalid.audits, afterInvalid.outbox, afterInvalid.leads], [beforeInvalid.audits, beforeInvalid.outbox, beforeInvalid.leads]);
  assert.deepEqual(await get(USER.aoki, `/leads/${lead.id}`), current);

  // stale or missing version -> 409, no write, no success audit, no outbox event
  for (const version of [current.version - 1, undefined, String(current.version)]) {
    const body = version === undefined ? { notes: '古い画面' } : { version, notes: '古い画面' };
    const conflict = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, body);
    assert.equal(conflict.status, 409, JSON.stringify(body));
  }
  assert.deepEqual(await get(USER.aoki, `/leads/${lead.id}`), current);
  assert.equal((await auditRows('lead.update', 'success', lead.id)).length, 6);
  assert.equal((await outboxRows('lead.updated', lead.id)).length, 6);

  // two simultaneous edits against the same version: exactly one wins.
  const both = await Promise.all([
    call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: current.version, notes: '同時編集A' }),
    call(USER.east, 'PATCH', `/leads/${lead.id}`, { version: current.version, notes: '同時編集B' }),
  ]);
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409]);
  const winner = both.find((x) => x.status === 200)!;
  assert.equal(winner.body.version, current.version + 1);
  const final = await get(USER.aoki, `/leads/${lead.id}`);
  assert.equal(final.version, current.version + 1); assert.equal(final.notes, winner.body.notes);
  assert.equal((await auditRows('lead.update', 'success', lead.id)).length, 7);
  assert.equal((await outboxRows('lead.updated', lead.id)).length, 7);
});

test('担当者の変更: repは422で拒否監査、managerはassignableな相手にだけ変更できる', async () => {
  const lead = await newLead(USER.aoki, { companyName: 'T5担当変更商会', notes: '元のメモ' });
  const before = await counts();
  for (const body of [
    { version: lead.version, ownerId: USER.aoki },
    { version: lead.version, ownerId: USER.fujino, notes: '一緒に変更しても拒否される' },
  ]) {
    const r = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, body);
    assert.equal(r.status, 422); assert.equal(r.body.error, 'この項目を変更する権限がありません。');
  }
  const afterDenied = await counts();
  assert.deepEqual([afterDenied.leads, afterDenied.outbox], [before.leads, before.outbox]);
  assert.equal(afterDenied.audits, before.audits + 2, 'two denied audits were appended in separate transactions');
  const denied = await auditRows('lead.update', 'denied', lead.id);
  assert.equal(denied.length, 2);
  for (const a of denied) assert.deepEqual([a.actor_id, a.detail.reason, a.outcome], [USER.aoki, 'FIELD_NOT_ALLOWED', 'denied']);
  assert.deepEqual(await get(USER.aoki, `/leads/${lead.id}`), lead, 'refused changes rolled back completely');
  assert.equal((await auditRows('lead.update', 'success', lead.id)).length, 0);

  // the rep can still make an ordinary edit afterwards
  const normal = await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: lead.version, notes: '正規の編集' });
  assert.equal(normal.status, 200); assert.equal(normal.body.notes, '正規の編集');
  let cur = normal.body;

  // a manager cannot hand a lead to someone outside their visible team
  const outOfTeam = await call(USER.east, 'PATCH', `/leads/${lead.id}`, { version: cur.version, ownerId: USER.hayase });
  assert.equal(outOfTeam.status, 422);
  assert.deepEqual(await get(USER.east, `/leads/${lead.id}`), cur);
  assert.equal((await auditRows('lead.update', 'success', lead.id)).length, 1);

  // within the team it succeeds: the old owner loses visibility, the new owner gains it
  const moved = await call(USER.east, 'PATCH', `/leads/${lead.id}`, { version: cur.version, ownerId: USER.manabe });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.owner_id, moved.body.owner_name, moved.body.version], [USER.manabe, '真鍋 樹', cur.version + 1]);
  assert.deepEqual((await auditRows('lead.update', 'success', lead.id)).at(-1).detail.fields, ['owner_id']);
  assert.deepEqual((await outboxRows('lead.updated', lead.id)).at(-1).payload.fields, ['owner_id']);
  assert.equal((await call(USER.aoki, 'GET', `/leads/${lead.id}`)).status, 404);
  assert.equal((await call(USER.fujino, 'GET', `/leads/${lead.id}`)).status, 404);
  assert.equal((await get(USER.manabe, `/leads/${lead.id}`)).owner_name, '真鍋 樹');
  assert.equal((await get(USER.east, `/leads/${lead.id}`)).owner_id, USER.manabe);

  // manager may pass the same owner again: allowed, no field changed
  const sameOwner = await call(USER.east, 'PATCH', `/leads/${lead.id}`, { version: moved.body.version, ownerId: USER.manabe });
  assert.equal(sameOwner.status, 200); assert.equal(sameOwner.body.version, moved.body.version + 1);
  assert.deepEqual((await auditRows('lead.update', 'success', lead.id)).at(-1).detail.fields, []);

  // the division director can move it across the organisation
  const across = await call(USER.director, 'PATCH', `/leads/${lead.id}`, { version: sameOwner.body.version, ownerId: USER.hayase });
  assert.equal(across.status, 200); assert.deepEqual([across.body.owner_id, across.body.owner_name], [USER.hayase, '早瀬 律']);
  assert.equal((await call(USER.east, 'GET', `/leads/${lead.id}`)).status, 404);
  assert.equal((await get(USER.west, `/leads/${lead.id}`)).owner_name, '早瀬 律');
  assert.equal((await call(USER.aoki, 'PATCH', `/leads/${lead.id}`, { version: across.body.version, notes: '見えない' })).status, 404);
});

// ---------------------------------------------------------------------------
test('アーカイブ: version CAS、archived_at、以後は不存在と同じ404、監査とoutbox', async () => {
  const lead = await newLead(USER.aoki, { companyName: 'T6アーカイブ商会' });
  const stale = await call(USER.aoki, 'POST', `/leads/${lead.id}/archive`, { version: lead.version + 1 });
  assert.equal(stale.status, 409);
  assert.equal((await get(USER.aoki, `/leads/${lead.id}`)).archived_at, undefined);
  assert.equal((await auditRows('lead.archive', 'success', lead.id)).length, 0);

  const archived = await call(USER.aoki, 'POST', `/leads/${lead.id}/archive`, { version: lead.version });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.version, lead.version + 1);
  assert.equal(Number.isNaN(Date.parse(archived.body.archived_at)), false);
  assert.equal(archived.body.status, lead.status);
  const dbRow = (await rows('select archived_at, version from rock.lead where id = $1', [lead.id]))[0];
  assert.equal(dbRow.version, lead.version + 1); assert.ok(dbRow.archived_at);
  const archAudit = (await auditRows('lead.archive', 'success', lead.id)).at(-1);
  assert.deepEqual([archAudit.object_type, archAudit.actor_id], ['lead', USER.aoki]);
  const archOutbox = await outboxRows('lead.archived', lead.id);
  assert.equal(archOutbox.length, 1); assert.equal(archOutbox[0].aggregate_type, 'lead');

  for (const [method, suffix, body] of [['GET', '', undefined], ['PATCH', '', { version: archived.body.version, notes: 'x' }], ['POST', '/archive', { version: archived.body.version }], ['POST', '/convert', {}]] as const) {
    const gone = await call(USER.aoki, method, `/leads/${lead.id}${suffix}`, body);
    const missing = await call(USER.aoki, method, `/leads/${MISSING}${suffix}`, body);
    assert.equal(gone.status, 404, method + suffix);
    assert.deepEqual({ status: gone.status, error: gone.body.error, code: gone.body.code }, { status: missing.status, error: missing.body.error, code: missing.body.code }, 'archived looks exactly like missing: ' + method + suffix);
  }
  const list = await get(USER.aoki, '/leads');
  assert.equal(list.some((l: any) => l.id === lead.id), false);
  assert.equal((await get(USER.director, '/leads')).some((l: any) => l.id === lead.id), false);
  assert.equal((await auditRows('lead.update', 'success', lead.id)).length, 0);
  assert.equal((await outboxRows('lead.converted', lead.id)).length, 0);

  // a manager can archive a subordinate's lead
  const sub = await newLead(USER.fujino, { companyName: 'T6部下アーカイブ商会' });
  const byManager = await call(USER.east, 'POST', `/leads/${sub.id}/archive`, { version: sub.version });
  assert.equal(byManager.status, 200);
  assert.equal((await auditRows('lead.archive', 'success', sub.id)).at(-1).actor_id, USER.east);
  assert.equal((await call(USER.fujino, 'GET', `/leads/${sub.id}`)).status, 404);
  // unknown keys / missing body on archive are refused cleanly
  const other = await newLead(USER.aoki, { companyName: 'T6未知キー商会' });
  assert.equal((await call(USER.aoki, 'POST', `/leads/${other.id}/archive`, { version: other.version, extra: 1 })).status, 422);
  assert.equal((await call(USER.aoki, 'POST', `/leads/${other.id}/archive`, { version: other.version })).status, 200);
});

test('不可視リードは不存在と同一404（GET/PATCH/convert/archive）、何も変更されない', async () => {
  const theirs = (await get(USER.fujino, '/leads'))[0];
  const before = await counts();
  for (const [method, suffix, body] of [
    ['GET', '', undefined], ['PATCH', '', { version: theirs.version, notes: '侵入メモ', ownerId: USER.aoki }],
    ['POST', '/convert', {}], ['POST', '/convert', { dealName: '侵入案件', stage: 'won' }], ['POST', '/archive', { version: theirs.version }],
  ] as const) {
    const a = await call(USER.aoki, method, `/leads/${theirs.id}${suffix}`, body);
    const b = await call(USER.aoki, method, `/leads/${MISSING}${suffix}`, body);
    assert.equal(a.status, 404, method + suffix); assert.equal(a.body.error, NOT_FOUND);
    assert.deepEqual({ status: a.status, error: a.body.error, code: a.body.code }, { status: b.status, error: b.body.error, code: b.body.code }, 'invisible and missing responses must match for ' + method + suffix);
    assert.match(String(a.body.errorId), /^err_[0-9a-f]{16}$/);
    assert.match(String(b.body.errorId), /^err_[0-9a-f]{16}$/);
  }
  // a sideways manager (west) cannot reach the east team either
  const sideways = await call(USER.west, 'POST', `/leads/${theirs.id}/convert`, {});
  assert.equal(sideways.status, 404);
  assert.equal(sideways.body.error, NOT_FOUND);
  assert.equal(sideways.body.code, 'NOT_FOUND');
  assert.match(String(sideways.body.errorId), /^err_[0-9a-f]{16}$/);
  const after = await counts();
  assert.deepEqual([after.leads, after.accounts, after.contacts, after.deals, after.deal_events, after.outbox], [before.leads, before.accounts, before.contacts, before.deals, before.deal_events, before.outbox]);
  assert.equal(after.audits, before.audits + 6, '6 unauthorized attempts on existing invisible lead record denied audits');
  const intact = await get(USER.fujino, `/leads/${theirs.id}`);
  assert.deepEqual([intact.status, intact.version, intact.notes, intact.owner_id, intact.converted_at], ['new', theirs.version, theirs.notes, USER.fujino, null]);
  assert.deepEqual(intact, theirs);
});

// ---------------------------------------------------------------------------
test('検索とフィルタ: ILIKEのメタ文字をエスケープし、部分一致する', async () => {
  const l1 = await newLead(USER.aoki, { companyName: 'ZQ特殊_100%商会', contactName: '検索太郎', email: 'Search.Taro@Example.TEST', notes: 'メモに検索語アルファ', status: 'working', source: 'web' });
  const l2 = await newLead(USER.aoki, { companyName: 'ZQ別会社', contactName: '別担当', email: 'other@example.test', notes: '割引100%対象', status: 'qualified', source: 'referral' });
  const l3 = await newLead(USER.aoki, { companyName: 'ZQびっくり!商会', contactName: '感嘆担当', email: 'bang@example.test', notes: 'アンダースコア_入り', status: 'new', source: 'other' });
  const all = await get(USER.aoki, '/leads');
  const idsFor = (term: string) => new Set(all.filter((l: any) => searchable(l, term)).map((l: any) => l.id));
  for (const term of ['ZQ', 'ZQ特殊', 'ZQ特殊_100%', '検索太郎', 'search.taro', 'SEARCH.TARO@EXAMPLE', '検索語アルファ', 'ZQびっくり!', 'びっくり!商', 'アンダースコア_入り']) {
    const got = await get(USER.aoki, `/leads?q=${encodeURIComponent(term)}`);
    assert.deepEqual(new Set(got.map((l: any) => l.id)), idsFor(term), term);
  }
  assert.deepEqual(new Set((await get(USER.aoki, '/leads?q=ZQ特殊')).map((l: any) => l.id)), new Set([l1.id]));
  assert.deepEqual(new Set((await get(USER.aoki, '/leads?q=' + encodeURIComponent('ZQ特殊_100%'))).map((l: any) => l.id)), new Set([l1.id]));
  assert.deepEqual(new Set((await get(USER.aoki, '/leads?q=検索太郎')).map((l: any) => l.id)), new Set([l1.id]));
  assert.deepEqual(new Set((await get(USER.aoki, '/leads?q=' + encodeURIComponent('ZQびっくり!商'))).map((l: any) => l.id)), new Set([l3.id]));
  // "%" and "_" are literal characters, not wildcards
  const percent = await get(USER.aoki, '/leads?q=' + encodeURIComponent('%'));
  assert.deepEqual(new Set(percent.map((l: any) => l.id)), idsFor('%'));
  assert.ok(percent.some((l: any) => l.id === l1.id) && percent.some((l: any) => l.id === l2.id) && !percent.some((l: any) => l.id === l3.id));
  const score = await get(USER.aoki, '/leads?q=' + encodeURIComponent('_'));
  assert.deepEqual(new Set(score.map((l: any) => l.id)), idsFor('_'));
  assert.ok(score.some((l: any) => l.id === l1.id) && score.some((l: any) => l.id === l3.id) && !score.some((l: any) => l.id === l2.id));
  const exclaim = await get(USER.aoki, '/leads?q=' + encodeURIComponent('!'));
  assert.deepEqual(new Set(exclaim.map((l: any) => l.id)), idsFor('!'));
  assert.ok(exclaim.some((l: any) => l.id === l3.id));
  // no accidental wildcard match: a pattern that would match l1 under raw ILIKE still needs the literal text
  assert.deepEqual(await get(USER.aoki, '/leads?q=' + encodeURIComponent('ZQ別%ZQ特殊')), []);
  assert.deepEqual(await get(USER.aoki, '/leads?q=' + encodeURIComponent('ZQ_会社')), []);

  const zoom = await get(USER.aoki, '/leads?q=ZQ');
  assert.equal(zoom.length, 3);
  assert.deepEqual(new Set((await get(USER.aoki, '/leads?q=ZQ&status=qualified')).map((l: any) => l.id)), new Set([l2.id]));
  assert.deepEqual(new Set((await get(USER.aoki, '/leads?q=ZQ&ownerId=' + USER.aoki)).map((l: any) => l.id)), new Set([l1.id, l2.id, l3.id]));
  assert.deepEqual(await get(USER.aoki, `/leads?q=ZQ&ownerId=${USER.fujino}`), []);
  assert.deepEqual(new Set((await get(USER.east, '/leads?q=ZQ&status=working')).map((l: any) => l.id)), new Set([l1.id]));
  const trimmed = await get(USER.aoki, '/leads?q=' + encodeURIComponent('  ZQ特殊  '));
  assert.deepEqual(new Set(trimmed.map((l: any) => l.id)), new Set([l1.id]));
  assert.equal((await call(USER.aoki, 'GET', '/leads?q=ZQ&status=nope')).status, 422);
  assert.equal((await call(USER.aoki, 'GET', '/leads?q=ZQ&ownerId=nope')).status, 422);
});

// ---------------------------------------------------------------------------
test('コンバート: 取引先・担当者・商談を同一トランザクションで作り、監査とイベントを残す', async () => {
  const company = 'T9変換商事';
  const lead = await newLead(USER.aoki, {
    companyName: company, contactName: '変換 太郎', title: '購買部長', email: 'Convert.User@Example.test', phone: '03-9999-0001',
    source: 'event', status: 'qualified', estimatedAmount: 1_234_567, notes: '変換メモ',
  });
  const expectedClose = await defaultCloseDate();
  const r = await call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const out = r.body;
  assert.equal(out.converted, true);
  assert.equal(out.alreadyConverted, undefined);
  assert.deepEqual(Object.keys(out).sort(), ['account', 'contact', 'converted', 'deal', 'lead']);
  const { account, contact, deal, lead: converted } = out;

  // lead row
  assert.equal(converted.id, lead.id);
  assert.equal(converted.status, 'converted');
  assert.equal(Number.isNaN(Date.parse(converted.converted_at)), false);
  assert.deepEqual([converted.converted_account_id, converted.converted_contact_id, converted.converted_deal_id], [account.id, contact.id, deal.id]);
  assert.equal(converted.version, lead.version + 1);
  assert.ok(Date.parse(converted.updated_at) > Date.parse(lead.updated_at));
  assert.equal(Date.parse(converted.touched_at), Date.parse(lead.touched_at));
  assert.deepEqual([converted.company_name, converted.contact_name, converted.title, converted.email, converted.phone, converted.notes, converted.estimated_amount, converted.owner_id, converted.owner_name],
    [company, '変換 太郎', '購買部長', 'convert.user@example.test', '03-9999-0001', '変換メモ', 1_234_567, USER.aoki, '青木 陽']);
  assert.deepEqual(await get(USER.aoki, `/leads/${lead.id}`), converted);
  const listed = await get(USER.east, '/leads?status=converted');
  assert.ok(listed.some((l: any) => l.id === lead.id && l.converted_deal_id === deal.id));
  assert.equal((await get(USER.east, '/leads')).find((l: any) => l.id === lead.id).status, 'converted');

  // account
  assert.equal(account.id.length, 36);
  assert.deepEqual([account.name, account.industry, account.website, account.phone, account.owner_id, account.owner_name, account.version], [company, '', '', '', USER.aoki, '青木 陽', 1]);
  const accountRow = (await rows('select * from rock.account where id = $1', [account.id]))[0];
  assert.deepEqual([accountRow.tenant_id, accountRow.name, accountRow.industry, accountRow.website, accountRow.phone, accountRow.address, accountRow.description, accountRow.owner_id, accountRow.archived_at], [TENANT, company, '', '', '', '', '', USER.aoki, null]);

  // contact
  assert.equal(contact.id.length, 36);
  assert.deepEqual([contact.account_id, contact.name, contact.title, contact.department, contact.email, contact.phone, contact.mobile, contact.is_primary, contact.owner_id, contact.owner_name, contact.version],
    [account.id, '変換 太郎', '購買部長', '', 'convert.user@example.test', '03-9999-0001', '', true, USER.aoki, '青木 陽', 1]);
  const contactRow = (await rows('select * from rock.contact where id = $1', [contact.id]))[0];
  assert.deepEqual([contactRow.tenant_id, contactRow.account_id, contactRow.name, contactRow.is_primary, contactRow.owner_id, contactRow.archived_at], [TENANT, account.id, '変換 太郎', true, USER.aoki, null]);

  // deal
  assert.equal(deal.id.length, 36);
  assert.deepEqual([deal.name, deal.account_id, deal.account_name, deal.owner_id, deal.owner_name, deal.stage, deal.amount, deal.close_date],
    [`${company} 案件`, account.id, company, USER.aoki, '青木 陽', 'discovery', 1_234_567, expectedClose]);
  // The conversion response now uses the same AccessKit read projection as GET /deals: a rep's copy has no management_note field.
  assert.equal('management_note' in deal, false);
  assert.deepEqual([deal.next_step, deal.primary_contact_id, deal.lost_reason, deal.management_note, deal.version], ['', contact.id, '', undefined, 1]);
  const dealRow = (await rows('select * from rock.deal where id = $1', [deal.id]))[0];
  assert.deepEqual([dealRow.tenant_id, dealRow.account_id, dealRow.owner_id, dealRow.name, dealRow.stage, dealRow.amount, dealRow.close_date, dealRow.primary_contact_id, dealRow.next_step, dealRow.archived_at],
    [TENANT, account.id, USER.aoki, `${company} 案件`, 'discovery', 1_234_567, expectedClose, contact.id, '', null]);
  // the converted records show up in the existing read APIs
  assert.ok((await get(USER.aoki, '/deals')).some((d: any) => d.id === deal.id && d.primary_contact_id === contact.id && d.account_name === company));
  assert.ok((await get(USER.aoki, '/accounts')).some((a: any) => a.id === account.id && a.name === company && a.owner_id === USER.aoki));

  // deal event + audit + outbox
  const events = await rows('select * from rock.deal_event where deal_id = $1', [deal.id]);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].tenant_id, events[0].kind, events[0].actor_id, events[0].body], [TENANT, 'created', USER.aoki, '']);
  const convertAudits = await auditRows('lead.convert', 'success', lead.id);
  assert.equal(convertAudits.length, 1);
  assert.deepEqual([convertAudits[0].object_type, convertAudits[0].actor_id, convertAudits[0].outcome], ['lead', USER.aoki, 'success']);
  assert.deepEqual(convertAudits[0].detail, { leadId: lead.id, accountId: account.id, contactId: contact.id, dealId: deal.id });
  const leadOutbox = await outboxRows('lead.converted', lead.id);
  assert.equal(leadOutbox.length, 1);
  assert.deepEqual([leadOutbox[0].aggregate_type, leadOutbox[0].payload], ['lead', { leadId: lead.id, accountId: account.id, contactId: contact.id, dealId: deal.id }]);
  const dealOutbox = await outboxRows('deal.created', deal.id);
  assert.equal(dealOutbox.length, 1);
  assert.deepEqual([dealOutbox[0].aggregate_type, dealOutbox[0].payload.stage, dealOutbox[0].payload.ownerId, dealOutbox[0].payload.accountId, dealOutbox[0].payload.leadId], ['deal', 'discovery', USER.aoki, account.id, lead.id]);
  // no extra account.created / contact.created style events were invented for this conversion
  const relatedOutbox = await rows("select event_type, aggregate_id from rock.outbox_event where tenant_id = $1 and aggregate_id = any($2::text[]) order by id", [TENANT, [lead.id, account.id, contact.id, deal.id]]);
  assert.deepEqual(relatedOutbox, [{ event_type: 'lead.created', aggregate_id: lead.id }, { event_type: 'lead.converted', aggregate_id: lead.id }, { event_type: 'deal.created', aggregate_id: deal.id }]);
  assert.deepEqual(await companyRecords(company), { accounts: 1, contacts: 1, deals: 1 });
});

test('コンバート応答は現在の項目権限と可視範囲を適用する（再送時の上長メモ漏えい防止）', async () => {
  const lead = await newLead(USER.aoki, { companyName: nextName('権限投影商会') });
  const first = await call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal('management_note' in first.body.deal, false, 'initial rep response has no management_note');
  const deal = first.body.deal;

  // A manager writes a manager-only note. Replaying the conversion as the rep must not return it.
  const secret = '上長専用メモ：コンバート再送で漏えてはいけない';
  const noted = await call(USER.east, 'PATCH', `/deals/${deal.id}`, { version: deal.version, managementNote: secret });
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  const replayAsRep = await call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(replayAsRep.status, 200);
  assert.equal(replayAsRep.body.alreadyConverted, true);
  assert.equal('management_note' in replayAsRep.body.deal, false);
  assert.equal(JSON.stringify(replayAsRep.body).includes(secret), false);
  assert.equal(JSON.stringify(replayAsRep.body).includes('management_note'), false);

  // The manager may read the field AccessKit allows for their role.
  const replayAsManager = await call(USER.east, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(replayAsManager.status, 200);
  assert.equal(replayAsManager.body.deal.management_note, secret);

  // Move the deal to a peer rep the original rep cannot see: the old replay must not return the hidden deal.
  const moved = await call(USER.east, 'PATCH', `/deals/${deal.id}`, { version: replayAsManager.body.deal.version, ownerId: USER.fujino });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const before = await counts();
  const hiddenReplay = await call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(hiddenReplay.status, 404);
  assert.equal(hiddenReplay.body.error, '商談が見つかりません。');
  assert.equal(JSON.stringify(hiddenReplay.body).includes(secret), false);
  const afterHidden = await counts();
  assert.deepEqual(
    { ...afterHidden, audits: before.audits },
    before,
    'a refused replay writes no business records',
  );
  assert.equal(afterHidden.audits, before.audits + 1, 'refused replay on existing lead records a denied audit');
  // The manager who can still see the new owner keeps the idempotent link response.
  const stillVisible = await call(USER.east, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(stillVisible.status, 200);
  assert.equal(stillVisible.body.deal.owner_id, USER.fujino);
  assert.equal(stillVisible.body.lead.id, lead.id);
});

test('コンバート: 再送は冪等—重複作成ゼロで同じリンクを返す', async () => {
  const company = 'T10冪等商会';
  const lead = await newLead(USER.aoki, { companyName: company, estimatedAmount: 880_000 });
  const first = await call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const snapshot = await counts();
  const companyBefore = await companyRecords(company);
  assert.deepEqual(companyBefore, { accounts: 1, contacts: 1, deals: 1 });

  const second = await call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.converted, true);
  assert.equal(second.body.alreadyConverted, true);
  assert.deepEqual(second.body.lead, first.body.lead);
  assert.deepEqual(second.body.account, first.body.account);
  assert.deepEqual(second.body.contact, first.body.contact);
  assert.deepEqual(second.body.deal, first.body.deal);
  assert.deepEqual([second.body.account.id, second.body.contact.id, second.body.deal.id], [first.body.account.id, first.body.contact.id, first.body.deal.id]);
  assert.deepEqual(await counts(), snapshot, 'a replay writes nothing at all');

  // different overrides on a replay are ignored: the already-created records stay untouched
  const third = await call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, { dealName: '別名案件', amount: 999, closeDate: '2030-01-01', stage: 'won' });
  assert.equal(third.status, 200);
  assert.equal(third.body.alreadyConverted, true);
  assert.deepEqual(third.body.deal, first.body.deal);
  assert.deepEqual(third.body.lead, first.body.lead);
  assert.deepEqual(await counts(), snapshot);

  // a manager who can see the converted lead also gets the existing links, with no new writes
  const byManager = await call(USER.east, 'POST', `/leads/${lead.id}/convert`, {});
  assert.equal(byManager.status, 200);
  assert.equal(byManager.body.alreadyConverted, true);
  assert.deepEqual([byManager.body.account.id, byManager.body.contact.id, byManager.body.deal.id], [first.body.account.id, first.body.contact.id, first.body.deal.id]);
  assert.deepEqual(await counts(), snapshot);
  assert.equal((await auditRows('lead.convert', 'success', lead.id)).length, 1);
  assert.equal((await outboxRows('lead.converted', lead.id)).length, 1);
  assert.equal((await outboxRows('deal.created', first.body.deal.id)).length, 1);
  assert.equal((await rows('select count(*)::int as n from rock.deal_event where deal_id = $1', [first.body.deal.id]))[0].n, 1);
  assert.deepEqual(await companyRecords(company), { accounts: 1, contacts: 1, deals: 1 });
});

test('コンバート: unqualifiedは422、任意引数の上書き・既定値・検証', async () => {
  // unqualified leads can never be converted and leave no trace
  const dead = await newLead(USER.aoki, { companyName: 'T11失格商会', status: 'unqualified', estimatedAmount: 500_000 });
  const beforeDead = await counts();
  const refused = await call(USER.aoki, 'POST', `/leads/${dead.id}/convert`, {});
  assert.equal(refused.status, 422);
  const afterDead = await counts();
  assert.deepEqual(afterDead, beforeDead);
  assert.deepEqual(await get(USER.aoki, `/leads/${dead.id}`), dead);
  assert.deepEqual(await companyRecords('T11失格商会'), { accounts: 0, contacts: 0, deals: 0 });

  // overrides: name is trimmed, amount 0 is valid, date and stage are honoured; empty contact name falls back
  const over = await newLead(USER.aoki, { companyName: 'T11上書き商会', contactName: '', title: '部長', email: '', phone: '03-0000-0000', estimatedAmount: 777_000 });
  const custom = await call(USER.aoki, 'POST', `/leads/${over.id}/convert`, { dealName: '  特別案件  ', amount: 0, closeDate: '2027-03-15', stage: 'proposal' });
  assert.equal(custom.status, 201, JSON.stringify(custom.body));
  assert.deepEqual([custom.body.deal.name, custom.body.deal.amount, custom.body.deal.close_date, custom.body.deal.stage], ['特別案件', 0, '2027-03-15', 'proposal']);
  assert.deepEqual([custom.body.contact.name, custom.body.contact.title, custom.body.contact.email, custom.body.contact.phone], ['T11上書き商会 担当者', '部長', '', '03-0000-0000']);
  assert.deepEqual([custom.body.deal.owner_id, custom.body.deal.primary_contact_id, custom.body.deal.next_step], [USER.aoki, custom.body.contact.id, '']);
  assert.equal(custom.body.lead.converted_deal_id, custom.body.deal.id);

  // omitted body and omitted fields: amount comes from the lead (0 is fine), close date is today + 30, stage is discovery
  const expectedClose = await defaultCloseDate();
  const emptyLead = await newLead(USER.aoki, { companyName: 'T11既定値商会' });
  assert.equal(emptyLead.estimated_amount, 0);
  const noBody = await call(USER.aoki, 'POST', `/leads/${emptyLead.id}/convert`);
  assert.equal(noBody.status, 201, JSON.stringify(noBody.body));
  assert.deepEqual([noBody.body.deal.name, noBody.body.deal.stage, noBody.body.deal.amount, noBody.body.deal.close_date], ['T11既定値商会 案件', 'discovery', 0, expectedClose]);
  assert.deepEqual([noBody.body.contact.name, noBody.body.contact.title, noBody.body.contact.email, noBody.body.contact.phone], ['T11既定値商会 担当者', '', '', '']);
  assert.deepEqual([noBody.body.account.name, noBody.body.account.industry, noBody.body.deal.next_step], ['T11既定値商会', '', '']);

  const maxLead = await newLead(USER.aoki, { companyName: 'T11上限金額商会' });
  const max = await call(USER.aoki, 'POST', `/leads/${maxLead.id}/convert`, { amount: 1_000_000_000_000, stage: 'won' });
  assert.equal(max.status, 201); assert.deepEqual([max.body.deal.amount, max.body.deal.stage], [1_000_000_000_000, 'won']);
  const blankName = await newLead(USER.aoki, { companyName: 'T11空白商談名商会' });
  const fallbackName = await call(USER.aoki, 'POST', `/leads/${blankName.id}/convert`, { dealName: '   ', stage: '' });
  assert.equal(fallbackName.status, 201); assert.deepEqual([fallbackName.body.deal.name, fallbackName.body.deal.stage], ['T11空白商談名商会 案件', 'discovery']);

  // invalid overrides: 422 and nothing is written, the lead stays open
  const guarded = await newLead(USER.aoki, { companyName: 'T11検証商会', estimatedAmount: 500_000 });
  const beforeBad = await counts();
  const badBodies: [string, unknown][] = [
    ['dealName too long', { dealName: 'あ'.repeat(101) }], ['dealName wrong type', { dealName: 123 }],
    ['negative amount', { amount: -1 }], ['fraction amount', { amount: 1.5 }], ['string amount', { amount: '100' }], ['too large amount', { amount: 1_000_000_000_001 }], ['boolean amount', { amount: true }],
    ['invalid date feb 30', { closeDate: '2027-02-30' }], ['invalid date shape', { closeDate: '2027-2-3' }], ['invalid date text', { closeDate: 'not-a-date' }], ['invalid date type', { closeDate: 20270315 }], ['invalid date month', { closeDate: '2027-13-01' }],
    ['bad stage', { stage: 'invalid' }], ['stage wrong type', { stage: 1 }], ['unknown key', { custom: {} }], ['unknown key tenant', { tenantId: TENANT }],
    ['body array', []], ['body string', 'x'],
  ];
  for (const [label, body] of badBodies) {
    const bad = await call(USER.aoki, 'POST', `/leads/${guarded.id}/convert`, body);
    assert.equal(bad.status, 422, `${label}: ${JSON.stringify(bad.body)}`);
  }
  assert.deepEqual(await counts(), beforeBad);
  assert.deepEqual(await get(USER.aoki, `/leads/${guarded.id}`), guarded);
  assert.deepEqual(await companyRecords('T11検証商会'), { accounts: 0, contacts: 0, deals: 0 });
  // after all those refusals the same lead still converts normally
  const ok = await call(USER.aoki, 'POST', `/leads/${guarded.id}/convert`, {});
  assert.equal(ok.status, 201); assert.equal(ok.body.deal.amount, 500_000);
});

test('コンバート: マネージャーは部下のリードを変換でき、所有者は部下のまま・操作者は記録される', async () => {
  const company = 'T12部下リード商会';
  const lead = await newLead(USER.aoki, { companyName: company, contactName: '部下 担当', estimatedAmount: 300_000 });
  const r = await call(USER.east, 'POST', `/leads/${lead.id}/convert`, { stage: 'negotiation' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual([r.body.lead.owner_id, r.body.lead.owner_name], [USER.aoki, '青木 陽']);
  assert.deepEqual([r.body.account.owner_id, r.body.contact.owner_id, r.body.deal.owner_id, r.body.deal.owner_name], [USER.aoki, USER.aoki, USER.aoki, '青木 陽']);
  assert.equal(r.body.deal.stage, 'negotiation');
  const event = (await rows('select * from rock.deal_event where deal_id = $1', [r.body.deal.id]))[0];
  assert.deepEqual([event.kind, event.actor_id], ['created', USER.east]);
  const audit = (await auditRows('lead.convert', 'success', lead.id))[0];
  assert.deepEqual([audit.actor_id, audit.detail.accountId, audit.detail.contactId, audit.detail.dealId], [USER.east, r.body.account.id, r.body.contact.id, r.body.deal.id]);
  // the owner (a rep) sees the converted lead and the new deal; a sideways rep does not see the lead
  assert.equal((await get(USER.aoki, `/leads/${lead.id}`)).converted_deal_id, r.body.deal.id);
  assert.ok((await get(USER.aoki, '/deals')).some((d: any) => d.id === r.body.deal.id));
  assert.equal((await call(USER.fujino, 'GET', `/leads/${lead.id}`)).status, 404);
  assert.equal((await call(USER.koyanagi, 'POST', `/leads/${lead.id}/convert`, {})).status, 404);

  // the division director can convert a lead owned by the west team as well
  const westLead = await newLead(USER.hayase, { companyName: 'T12西日本リード商会' });
  const byDirector = await call(USER.director, 'POST', `/leads/${westLead.id}/convert`, {});
  assert.equal(byDirector.status, 201);
  assert.deepEqual([byDirector.body.lead.owner_id, byDirector.body.account.owner_id, byDirector.body.deal.owner_id], [USER.hayase, USER.hayase, USER.hayase]);
  assert.equal((await rows('select actor_id from rock.deal_event where deal_id = $1', [byDirector.body.deal.id]))[0].actor_id, USER.director);
  assert.equal((await get(USER.west, `/leads/${westLead.id}`)).status, 'converted');
});

test('コンバート: 同時リクエストでも作成は一度だけ、片方はalreadyConvertedを返す', async () => {
  const company = 'T13同時商会';
  const lead = await newLead(USER.aoki, { companyName: company, estimatedAmount: 450_000 });
  const results = await Promise.all([
    call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, {}),
    call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, {}),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 201]);
  const created = results.find((r) => r.status === 201)!;
  const replay = results.find((r) => r.status === 200)!;
  assert.equal(created.body.converted, true); assert.equal(created.body.alreadyConverted, undefined);
  assert.equal(replay.body.converted, true); assert.equal(replay.body.alreadyConverted, true);
  assert.equal(replay.body.lead.status, 'converted');
  assert.deepEqual([replay.body.account.id, replay.body.contact.id, replay.body.deal.id], [created.body.account.id, created.body.contact.id, created.body.deal.id]);
  assert.deepEqual(replay.body.lead, created.body.lead);
  assert.deepEqual(replay.body.account, created.body.account);
  assert.deepEqual(replay.body.contact, created.body.contact);
  assert.deepEqual(replay.body.deal, created.body.deal);
  assert.deepEqual(await companyRecords(company), { accounts: 1, contacts: 1, deals: 1 });
  assert.equal((await rows('select count(*)::int as n from rock.deal_event where deal_id = $1', [created.body.deal.id]))[0].n, 1);
  assert.equal((await auditRows('lead.convert', 'success', lead.id)).length, 1);
  assert.equal((await outboxRows('lead.converted', lead.id)).length, 1);
  assert.equal((await outboxRows('deal.created', created.body.deal.id)).length, 1);
  const row = (await rows('select status, version, converted_account_id, converted_contact_id, converted_deal_id from rock.lead where id = $1', [lead.id]))[0];
  assert.deepEqual([row.status, row.version, row.converted_account_id, row.converted_contact_id, row.converted_deal_id], ['converted', lead.version + 1, created.body.account.id, created.body.contact.id, created.body.deal.id]);
});

test('コンバート: 既存の取引先・担当者を再利用でき、重複作成を防ぐ（検証失敗は無書込）', async () => {
  const acc = await call(USER.aoki, 'POST', '/accounts', { name: '既存再利用商会', industry: '製造業', phone: '03-1234-5678' });
  assert.equal(acc.status, 201, JSON.stringify(acc.body));
  const contact = await call(USER.aoki, 'POST', '/contacts', { accountId: acc.body.id, name: '既存 花子', title: '購買課長', email: 'existing.hanako@example.test' });
  assert.equal(contact.status, 201, JSON.stringify(contact.body));
  const otherAcc = await call(USER.aoki, 'POST', '/accounts', { name: '別取引先商会' });
  assert.equal(otherAcc.status, 201, JSON.stringify(otherAcc.body));
  const otherContact = await call(USER.aoki, 'POST', '/contacts', { accountId: otherAcc.body.id, name: '別取引先 担当者' });
  assert.equal(otherContact.status, 201, JSON.stringify(otherContact.body));

  // Both account and contact reused: only a deal is added.
  const before = await counts();
  const lead = await newLead(USER.aoki, { companyName: '既存再利用商会', contactName: 'リード側の別担当者', title: '部長', email: 'lead.contact@example.test', estimatedAmount: 2_000_000 });
  const out = await call(USER.aoki, 'POST', `/leads/${lead.id}/convert`, { accountId: acc.body.id, contactId: contact.body.id, stage: 'proposal' });
  assert.equal(out.status, 201, JSON.stringify(out.body));
  assert.deepEqual([out.body.account.id, out.body.account.name, out.body.account.industry], [acc.body.id, '既存再利用商会', '製造業']);
  assert.deepEqual([out.body.contact.id, out.body.contact.name, out.body.contact.email], [contact.body.id, '既存 花子', 'existing.hanako@example.test']);
  assert.deepEqual([out.body.deal.account_id, out.body.deal.account_name, out.body.deal.primary_contact_id, out.body.deal.stage], [acc.body.id, '既存再利用商会', contact.body.id, 'proposal']);
  const after = await counts();
  assert.equal(after.accounts, before.accounts, 'no account created');
  assert.equal(after.contacts, before.contacts, 'no contact created');
  assert.equal(after.deals, before.deals + 1, 'exactly one deal created');
  const audit = (await auditRows('lead.convert', 'success', lead.id))[0];
  assert.equal(audit.detail.accountId, acc.body.id);
  assert.equal(audit.detail.contactId, contact.body.id);
  assert.equal(audit.detail.reusedAccount, true);
  assert.equal(audit.detail.reusedContact, true);
  assert.equal((await get(USER.aoki, '/contacts/' + contact.body.id)).id, contact.body.id, 'original contact is untouched');

  // Existing account only: a new contact is created under that account from the lead, no new account.
  const before2 = await counts();
  const lead2 = await newLead(USER.aoki, { companyName: '既存再利用商会', contactName: '追加 担当者', title: '課長', email: 'new.contact@example.test', phone: '03-0000-0002', estimatedAmount: 900_000 });
  const out2 = await call(USER.aoki, 'POST', `/leads/${lead2.id}/convert`, { accountId: acc.body.id });
  assert.equal(out2.status, 201, JSON.stringify(out2.body));
  assert.equal(out2.body.account.id, acc.body.id);
  assert.notEqual(out2.body.contact.id, contact.body.id);
  assert.deepEqual([out2.body.contact.account_id, out2.body.contact.name, out2.body.contact.email, out2.body.contact.owner_id], [acc.body.id, '追加 担当者', 'new.contact@example.test', USER.aoki]);
  assert.equal(out2.body.deal.account_id, acc.body.id);
  assert.equal(out2.body.deal.primary_contact_id, out2.body.contact.id);
  const after2 = await counts();
  assert.equal(after2.accounts, before2.accounts);
  assert.equal(after2.contacts, before2.contacts + 1);
  assert.equal(after2.deals, before2.deals + 1);
  assert.equal((await auditRows('lead.convert', 'success', lead2.id))[0].detail.reusedContact, undefined);

  // Another rep's contact is not visible to aoki, even though accounts are tenant-shared.
  const fAcc = await call(USER.fujino, 'POST', '/accounts', { name: '藤野専用商会' });
  assert.equal(fAcc.status, 201, JSON.stringify(fAcc.body));
  const fContact = await call(USER.fujino, 'POST', '/contacts', { accountId: fAcc.body.id, name: '藤野専用 先方' });
  assert.equal(fContact.status, 201, JSON.stringify(fContact.body));

  // Validation failures create nothing and leave the lead open.
  const guarded = await newLead(USER.aoki, { companyName: '再利用検証商会', estimatedAmount: 500_000 });
  const beforeBad = await counts();
  const bads: [string, Record<string, unknown>][] = [
    ['contact without account', { contactId: contact.body.id }],
    ['missing account', { accountId: MISSING }],
    ['malformed account', { accountId: 'not-a-uuid' }],
    ['malformed contact', { accountId: acc.body.id, contactId: 'bad' }],
    ['contact belongs to another account', { accountId: acc.body.id, contactId: otherContact.body.id }],
    ['peer private contact', { accountId: fAcc.body.id, contactId: fContact.body.id }],
  ];
  for (const [label, body] of bads) {
    const bad = await call(USER.aoki, 'POST', `/leads/${guarded.id}/convert`, body);
    assert.equal(bad.status, 422, label + ': ' + JSON.stringify(bad.body));
  }
  assert.deepEqual(await counts(), beforeBad, 'failed reuse validation writes nothing');
  assert.equal((await get(USER.aoki, '/leads/' + guarded.id)).status, 'new');
  // The manager can see fujino's contact (layer 2) and convert the guarded lead using it.
  const byManager = await call(USER.east, 'POST', `/leads/${guarded.id}/convert`, { accountId: fAcc.body.id, contactId: fContact.body.id });
  assert.equal(byManager.status, 201, JSON.stringify(byManager.body));
  assert.deepEqual([byManager.body.account.id, byManager.body.contact.id], [fAcc.body.id, fContact.body.id]);
});
