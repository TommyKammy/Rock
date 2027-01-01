import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_prb_contact_roles_token';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  await db.close();
});

async function call(user: string, method: string, path: string, body?: unknown, rawBody?: string) {
  const headers: Record<string, string> = { 'x-rock-user': user };
  let payload: string | undefined;
  if (rawBody !== undefined) {
    headers['content-type'] = 'application/json';
    payload = rawBody;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await app.request(`/api${path}`, { method, headers, body: payload });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text };
}

const one = async (sql: string, p: unknown[] = []) => (await db.read((q) => q(sql, p))).rows[0];
const rows = async (sql: string, p: unknown[] = []) => (await db.read((q) => q(sql, p))).rows;

async function newAccount(name: string, ownerId = USER.aoki): Promise<string> {
  const r = await call(USER.director, 'POST', '/accounts', { name, ownerId });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

async function newContact(accountId: string, name: string, ownerId = USER.aoki): Promise<string> {
  const r = await call(USER.director, 'POST', '/contacts', { accountId, name, email: `${randomUUID()}@example.test`, ownerId });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

async function newDeal(accountId: string, name: string, ownerId = USER.aoki, primaryContactId?: string): Promise<string> {
  const r = await call(USER.director, 'POST', '/deals', {
    accountId,
    name,
    ownerId,
    stage: 'discovery',
    amount: 100000,
    closeDate: '2027-06-30',
    ...(primaryContactId ? { primaryContactId } : {}),
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

async function dealMeta(dealId: string) {
  return one(
    'select version, updated_at, touched_at, contact_roles_token from rock.deal where id = $1',
    [dealId],
  );
}

test('contactRolesToken guards POST/PATCH/DELETE, accepts uppercase UUID, and validates empty/malformed DELETE', async () => {
  const acc = await newAccount('PRB基本商社');
  const c1 = await newContact(acc, 'PRB担当1');
  const c2 = await newContact(acc, 'PRB担当2');
  const deal = await newDeal(acc, 'PRB基本商談');

  const g0 = await call(USER.aoki, 'GET', `/deals/${deal}/contacts`);
  assert.equal(g0.status, 200);
  const t0 = g0.body.contactRolesToken as string;
  assert.match(t0, /^[0-9a-f-]{36}$/);

  // Missing and malformed token -> 422 on POST, PATCH, DELETE (incl. bodyless DELETE and whitespace DELETE)
  for (const badToken of [undefined, null, '', 'not-a-uuid']) {
    const tokenField = badToken === undefined ? {} : { contactRolesToken: badToken };
    const p = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: c1, role: 'champion', ...tokenField });
    assert.equal(p.status, 422, `POST badToken=${String(badToken)}`);
    const pa = await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c1}`, { role: 'evaluator', ...tokenField });
    assert.equal(pa.status, 422, `PATCH badToken=${String(badToken)}`);
    const d = await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c1}`, badToken === undefined ? undefined : { contactRolesToken: badToken });
    assert.equal(d.status, 422, `DELETE badToken=${String(badToken)}`);
  }
  assert.equal((await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c1}`, undefined, '   ')).status, 422);
  // Malformed JSON -> 400
  assert.equal((await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c1}`, undefined, '{bad')).status, 400);

  // Uppercase token succeeds on POST and rotates token without advancing deal version/updated_at/touched_at
  const m0 = await dealMeta(deal);
  const added = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, {
    contactId: c1, role: 'decision_maker', isPrimary: true, note: '初期メモ', contactRolesToken: t0.toUpperCase(),
  });
  assert.equal(added.status, 201, JSON.stringify(added.body));
  const t1 = added.body.contactRolesToken as string;
  assert.notEqual(t1, t0);
  const m1 = await dealMeta(deal);
  assert.equal(m1.version, m0.version);
  assert.equal(new Date(m1.updated_at).getTime(), new Date(m0.updated_at).getTime());
  assert.equal(new Date(m1.touched_at).getTime(), new Date(m0.touched_at).getTime());

  // Stale token t0 rejected on POST, PATCH, DELETE with 409 STALE_CONTACT_ROLES, preserving c1
  for (const r of [
    await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: c2, role: 'influencer', contactRolesToken: t0 }),
    await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c1}`, { role: 'other', contactRolesToken: t0 }),
    await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c1}`, { contactRolesToken: t0 }),
  ]) {
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'STALE_CONTACT_ROLES');
  }
  const afterStale = (await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body;
  assert.equal(afterStale.items.length, 1);
  assert.equal(afterStale.items[0].role, 'decision_maker');
  assert.equal(afterStale.items[0].note, '初期メモ');
  assert.equal(afterStale.items[0].isPrimary, true);
  assert.equal(afterStale.contactRolesToken, t1);

  // Real HTTP server forwarding JSON body on DELETE
  const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const metaBeforeDel = await dealMeta(deal);
    const httpDel = await fetch(`http://127.0.0.1:${addr.port}/api/deals/${deal}/contacts/${c1}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
      body: JSON.stringify({ contactRolesToken: t1.toUpperCase() }),
    });
    assert.equal(httpDel.status, 200);
    const delJson = await httpDel.json() as any;
    assert.equal(delJson.ok, true);
    assert.notEqual(delJson.contactRolesToken, t1);
    const metaAfterDel = await dealMeta(deal);
    assert.equal(metaAfterDel.version, metaBeforeDel.version);
    assert.equal(new Date(metaAfterDel.updated_at).getTime(), new Date(metaBeforeDel.updated_at).getTime());
    assert.equal(new Date(metaAfterDel.touched_at).getTime(), new Date(metaBeforeDel.touched_at).getTime());
    // Stale error response must not leak the actual current token
    const staleAfterDel = await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c1}`, { contactRolesToken: t1 });
    assert.equal(staleAfterDel.status, 409);
    assert.equal(staleAfterDel.text.includes(delJson.contactRolesToken), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PATCH preserves omitted fields and rotates token even on identical values; POST rejects duplicates without side effects', async () => {
  const acc = await newAccount('PRB部分更新商社');
  const c1 = await newContact(acc, 'PRB部分1');
  const c2 = await newContact(acc, 'PRB部分2');
  const deal = await newDeal(acc, 'PRB部分商談');
  let token = (await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body.contactRolesToken as string;

  const r1 = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, {
    contactId: c1, role: 'champion', isPrimary: true, note: '保持メモ', contactRolesToken: token,
  });
  assert.equal(r1.status, 201);
  token = r1.body.contactRolesToken;

  // Duplicate POST rejected with 409 CONTACT_ROLE_EXISTS; nothing changed (incl. token, events, audits)
  const evBefore = (await one("select count(*)::int as n from rock.deal_event where deal_id = $1 and kind = 'contact'", [deal])).n;
  const audBefore = (await one("select count(*)::int as n from rock.audit_event where object_id = $1 and action = 'deal_contact_role.upsert'", [deal])).n;
  const outBefore = (await one("select count(*)::int as n from rock.outbox_event where aggregate_id = $1 and event_type = 'deal.updated'", [deal])).n;
  const dup = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, {
    contactId: c1, role: 'procurement', isPrimary: false, note: '上書き試行', contactRolesToken: token,
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, 'CONTACT_ROLE_EXISTS');
  const cur = (await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body;
  assert.equal(cur.contactRolesToken, token);
  assert.equal(cur.items[0].role, 'champion');
  assert.equal(cur.items[0].note, '保持メモ');
  assert.equal(cur.items[0].isPrimary, true);
  assert.equal((await one("select count(*)::int as n from rock.deal_event where deal_id = $1 and kind = 'contact'", [deal])).n, evBefore);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where object_id = $1 and action = 'deal_contact_role.upsert'", [deal])).n, audBefore);
  assert.equal((await one("select count(*)::int as n from rock.outbox_event where aggregate_id = $1 and event_type = 'deal.updated'", [deal])).n, outBefore);

  // PATCH omitting each field preserves the others
  const pRole = await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c1}`, { role: 'evaluator', contactRolesToken: token });
  assert.equal(pRole.status, 200);
  assert.deepEqual([pRole.body.role, pRole.body.isPrimary, pRole.body.note], ['evaluator', true, '保持メモ']);
  assert.notEqual(pRole.body.contactRolesToken, token);
  token = pRole.body.contactRolesToken;

  const pNote = await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c1}`, { note: '新メモ', contactRolesToken: token });
  assert.equal(pNote.status, 200);
  assert.deepEqual([pNote.body.role, pNote.body.isPrimary, pNote.body.note], ['evaluator', true, '新メモ']);
  token = pNote.body.contactRolesToken;

  const pPrimary = await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c1}`, { isPrimary: false, contactRolesToken: token });
  assert.equal(pPrimary.status, 200);
  assert.deepEqual([pPrimary.body.role, pPrimary.body.isPrimary, pPrimary.body.note], ['evaluator', false, '新メモ']);
  token = pPrimary.body.contactRolesToken;

  // PATCH with identical values still rotates token without touching deal version/updated_at/touched_at or adding deal_event
  const metaBefore = await dealMeta(deal);
  const pSame = await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c1}`, { role: 'evaluator', isPrimary: false, note: '新メモ', contactRolesToken: token });
  assert.equal(pSame.status, 200);
  assert.notEqual(pSame.body.contactRolesToken, token);
  const metaAfter = await dealMeta(deal);
  assert.equal(metaAfter.version, metaBefore.version);
  assert.equal(new Date(metaAfter.updated_at).getTime(), new Date(metaBefore.updated_at).getTime());
  assert.equal(new Date(metaAfter.touched_at).getTime(), new Date(metaBefore.touched_at).getTime());
  assert.equal((await one("select count(*)::int as n from rock.deal_event where deal_id = $1 and kind = 'contact'", [deal])).n, evBefore);

  // Delete then re-register: pre-delete token cannot modify or delete the new row
  const preDeleteToken = pSame.body.contactRolesToken as string;
  const del = await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c1}`, { contactRolesToken: preDeleteToken });
  assert.equal(del.status, 200);
  const reAdded = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, {
    contactId: c1, role: 'other', isPrimary: true, note: '再登録', contactRolesToken: del.body.contactRolesToken,
  });
  assert.equal(reAdded.status, 201);
  assert.equal((await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c1}`, { note: '旧画面更新', contactRolesToken: preDeleteToken })).status, 409);
  assert.equal((await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c1}`, { contactRolesToken: preDeleteToken })).status, 409);
  const afterRetry = (await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body;
  assert.equal(afterRetry.items.length, 1);
  assert.equal(afterRetry.items[0].note, '再登録');

  // Concurrent primary promotion: only one succeeds
  const latestToken = afterRetry.contactRolesToken as string;
  const [race1, race2] = await Promise.all([
    call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c1}`, { isPrimary: true, note: '勝者A', contactRolesToken: latestToken }),
    call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: c2, role: 'champion', isPrimary: true, note: '勝者B', contactRolesToken: latestToken }),
  ]);
  const statuses = [race1.status, race2.status].sort((a, b) => a - b);
  assert.equal(statuses[0] === 200 || statuses[0] === 201, true, JSON.stringify([race1, race2]));
  assert.equal(statuses[1], 409, JSON.stringify([race1, race2]));
  const loser = race1.status === 409 ? race1 : race2;
  assert.equal(loser.body.code, 'STALE_CONTACT_ROLES');
  const primaries = await rows('select contact_id from rock.deal_contact_role where deal_id = $1 and is_primary = true', [deal]);
  assert.equal(primaries.length, 1);
});

test('contact role endpoints follow strict judgment order (1 -> 2 -> 3 -> 4 -> 6/7)', async () => {
  const acc = await newAccount('PRB順序商社');
  const c1 = await newContact(acc, 'PRB順序可視');
  const cHidden = await newContact(acc, 'PRB順序不可視', USER.koyanagi);
  const deal = await newDeal(acc, 'PRB順序商談', USER.aoki);
  const staleToken = (await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body.contactRolesToken as string;

  // Add c1 so token advances
  const added = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: c1, role: 'champion', contactRolesToken: staleToken });
  assert.equal(added.status, 201);
  const freshToken = added.body.contactRolesToken as string;

  // 1 before 2: invisible deal + missing token / unknown key / array / null -> 404
  assert.equal((await call(USER.west, 'POST', `/deals/${deal}/contacts`, { contactId: c1, role: 'other' })).status, 404);
  assert.equal((await call(USER.west, 'POST', `/deals/${deal}/contacts`, { unknownKey: true })).status, 404);
  assert.equal((await call(USER.west, 'POST', `/deals/${deal}/contacts`, undefined, '[]')).status, 404);
  assert.equal((await call(USER.west, 'POST', `/deals/${deal}/contacts`, undefined, 'null')).status, 404);
  assert.equal((await call(USER.west, 'PATCH', `/deals/${deal}/contacts/${c1}`, { role: 'invalid' })).status, 404);
  assert.equal((await call(USER.west, 'PATCH', `/deals/${deal}/contacts/${c1}`, { unknownKey: true })).status, 404);
  assert.equal((await call(USER.west, 'DELETE', `/deals/${deal}/contacts/${c1}`)).status, 404);
  assert.equal((await call(USER.west, 'DELETE', `/deals/${deal}/contacts/${c1}`, { unknownKey: true })).status, 404);
  assert.equal((await call(USER.west, 'DELETE', `/deals/${deal}/contacts/${c1}`, undefined, '[]')).status, 404);

  // 2 before 3: invisible contact + invalid field/missing token -> 422
  assert.equal((await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: cHidden, role: 'invalid', contactRolesToken: freshToken })).status, 422);
  assert.equal((await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${cHidden}`, { role: 'invalid', contactRolesToken: freshToken })).status, 422);
  assert.equal((await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${cHidden}`)).status, 422);

  // 3 before 4: invisible contact + stale token -> 404
  assert.equal((await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: cHidden, role: 'other', contactRolesToken: staleToken })).status, 404);
  assert.equal((await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${cHidden}`, { role: 'other', contactRolesToken: staleToken })).status, 404);
  assert.equal((await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${cHidden}`, { contactRolesToken: staleToken })).status, 404);

  // 4 before 6 (duplicate POST) and 7 (missing PATCH/DELETE)
  const dupStale = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: c1, role: 'other', contactRolesToken: staleToken });
  assert.equal(dupStale.status, 409);
  assert.equal(dupStale.body.code, 'STALE_CONTACT_ROLES');

  const c2 = await newContact(acc, 'PRB順序未登録');
  const patchMissingStale = await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c2}`, { role: 'other', contactRolesToken: staleToken });
  assert.equal(patchMissingStale.status, 409);
  assert.equal(patchMissingStale.body.code, 'STALE_CONTACT_ROLES');
  const delMissingStale = await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c2}`, { contactRolesToken: staleToken });
  assert.equal(delMissingStale.status, 409);
  assert.equal(delMissingStale.body.code, 'STALE_CONTACT_ROLES');

  // With fresh token, missing row returns 404
  assert.equal((await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${c2}`, { role: 'other', contactRolesToken: freshToken })).status, 404);
  assert.equal((await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${c2}`, { contactRolesToken: freshToken })).status, 404);
});

test('merge updates contact_roles_token per table 5.3 without leaking deal IDs or touching unrelated deals/versions', async () => {
  const acc1 = await newAccount('PRB統合商社1');
  const acc2 = await newAccount('PRB統合商社2');
  const p = await newContact(acc1, 'PRB統合主');
  const dMoved = await newContact(acc1, 'PRB統合移動元');
  const dFolded = await newContact(acc1, 'PRB統合畳込元');
  const dPrimaryOnly = await newContact(acc1, 'PRB主担当のみ元');

  const dealMoved = await newDeal(acc1, 'PRB移動商談');
  const dealFolded = await newDeal(acc1, 'PRB畳込商談');
  const dealPrimaryOnly = await newDeal(acc1, 'PRB主担当商談', USER.aoki, dPrimaryOnly);
  const dealAccMove = await newDeal(acc2, 'PRB取引先移動商談');

  // dealMoved: only duplicate has role (moved=1, folded=0)
  const tokMoved0 = (await call(USER.east, 'GET', `/deals/${dealMoved}/contacts`)).body.contactRolesToken as string;
  assert.equal((await call(USER.east, 'POST', `/deals/${dealMoved}/contacts`, { contactId: dMoved, role: 'champion', contactRolesToken: tokMoved0 })).status, 201);

  // dealFolded: primary already owns kept role AND duplicate has role (moved=0, folded=1!)
  let tokFolded0 = (await call(USER.east, 'GET', `/deals/${dealFolded}/contacts`)).body.contactRolesToken as string;
  const rP = await call(USER.east, 'POST', `/deals/${dealFolded}/contacts`, { contactId: p, role: 'decision_maker', note: '', contactRolesToken: tokFolded0 });
  assert.equal(rP.status, 201);
  tokFolded0 = rP.body.contactRolesToken;
  const rD = await call(USER.east, 'POST', `/deals/${dealFolded}/contacts`, { contactId: dFolded, role: 'evaluator', note: '畳込メモ', contactRolesToken: tokFolded0 });
  assert.equal(rD.status, 201);

  const beforeMoved = await dealMeta(dealMoved);
  const beforeFolded = await dealMeta(dealFolded);
  const beforePrimaryOnly = await dealMeta(dealPrimaryOnly);
  const beforeAccMove = await dealMeta(dealAccMove);
  const evBefore = (await one("select count(*)::int as n from rock.deal_event where deal_id = any($1::uuid[]) and kind = 'contact'", [[dealMoved, dealFolded, dealPrimaryOnly]])).n;

  // 1. Account merge must NOT rotate contact_roles_token
  const accMerge = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'account', primaryId: acc1, duplicateIds: [acc2] });
  assert.equal(accMerge.status, 200);
  const afterAccMove = await dealMeta(dealAccMove);
  assert.equal(afterAccMove.contact_roles_token, beforeAccMove.contact_roles_token);
  assert.equal(afterAccMove.version, beforeAccMove.version + 1);

  // 2. Contact merge: moved, folded-only, and primary-only
  const cMerge = await call(USER.director, 'POST', '/duplicates/merge', {
    entity: 'contact', primaryId: p, duplicateIds: [dMoved, dFolded, dPrimaryOnly],
  });
  assert.equal(cMerge.status, 200, JSON.stringify(cMerge.body));
  assert.equal(cMerge.body.counts.contactRoles, 1);
  assert.equal(cMerge.body.counts.contactRolesFolded, 1);
  assert.equal('affectedDealIds' in cMerge.body, false);
  assert.equal('affectedDealIds' in cMerge.body.counts, false);

  const afterMoved = await dealMeta(dealMoved);
  assert.notEqual(afterMoved.contact_roles_token, beforeMoved.contact_roles_token);
  assert.equal(afterMoved.version, beforeMoved.version);
  assert.equal(new Date(afterMoved.updated_at).getTime(), new Date(beforeMoved.updated_at).getTime());
  assert.equal(new Date(afterMoved.touched_at).getTime(), new Date(beforeMoved.touched_at).getTime());

  const afterFolded = await dealMeta(dealFolded);
  assert.notEqual(afterFolded.contact_roles_token, beforeFolded.contact_roles_token, 'folded-only deal must rotate token');
  assert.equal(afterFolded.version, beforeFolded.version);
  assert.equal(new Date(afterFolded.updated_at).getTime(), new Date(beforeFolded.updated_at).getTime());
  assert.equal(new Date(afterFolded.touched_at).getTime(), new Date(beforeFolded.touched_at).getTime());

  const afterPrimaryOnly = await dealMeta(dealPrimaryOnly);
  assert.equal(afterPrimaryOnly.contact_roles_token, beforePrimaryOnly.contact_roles_token, 'primary-only change must NOT rotate token');
  assert.equal(afterPrimaryOnly.version, beforePrimaryOnly.version + 1);

  // No new deal_event created by merge; no token or affectedDealIds in audit/outbox
  assert.equal((await one("select count(*)::int as n from rock.deal_event where deal_id = any($1::uuid[]) and kind = 'contact'", [[dealMoved, dealFolded, dealPrimaryOnly]])).n, evBefore);
  const mergeAudit = await one("select detail from rock.audit_event where action = 'contact.merge' and object_id = $1 order by id desc limit 1", [p]);
  assert.equal(JSON.stringify(mergeAudit.detail).includes('affectedDealIds'), false);
  assert.equal(JSON.stringify(mergeAudit.detail).includes('contactRolesToken'), false);
  assert.equal(JSON.stringify(mergeAudit.detail).includes('contact_roles_token'), false);
  const mergeEvent = await one("select payload from rock.outbox_event where event_type = 'contact.merged' and aggregate_id = $1 order by id desc limit 1", [p]);
  assert.equal(JSON.stringify(mergeEvent.payload).includes('affectedDealIds'), false);

  // 3. Dedicated folded-only contact merge (entire merge has moved=0 && folded>0)
  const pFold = await newContact(acc1, 'PRB畳込専用主');
  const dFold = await newContact(acc1, 'PRB畳込専用元');
  const dealFoldOnly = await newDeal(acc1, 'PRB畳込専用商談');
  let tokFoldOnly = (await call(USER.east, 'GET', `/deals/${dealFoldOnly}/contacts`)).body.contactRolesToken as string;
  tokFoldOnly = (await call(USER.east, 'POST', `/deals/${dealFoldOnly}/contacts`, { contactId: pFold, role: 'decision_maker', note: '', contactRolesToken: tokFoldOnly })).body.contactRolesToken;
  assert.equal((await call(USER.east, 'POST', `/deals/${dealFoldOnly}/contacts`, { contactId: dFold, role: 'evaluator', note: '畳込専用メモ', contactRolesToken: tokFoldOnly })).status, 201);
  const beforeFoldOnly = await dealMeta(dealFoldOnly);
  const foldOnlyMerge = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: pFold, duplicateIds: [dFold] });
  assert.equal(foldOnlyMerge.status, 200, JSON.stringify(foldOnlyMerge.body));
  assert.deepEqual([foldOnlyMerge.body.counts.contactRoles, foldOnlyMerge.body.counts.contactRolesFolded], [0, 1]);
  const afterFoldOnly = await dealMeta(dealFoldOnly);
  assert.notEqual(afterFoldOnly.contact_roles_token, beforeFoldOnly.contact_roles_token);
  assert.equal(afterFoldOnly.version, beforeFoldOnly.version);
  assert.equal(new Date(afterFoldOnly.updated_at).getTime(), new Date(beforeFoldOnly.updated_at).getTime());
  assert.equal(new Date(afterFoldOnly.touched_at).getTime(), new Date(beforeFoldOnly.touched_at).getTime());

  // 4. Failed contact merge rolls back token even when failure occurs AFTER token rotation
  const p2 = await newContact(acc1, 'PRB失敗主');
  const dFail = await newContact(acc1, 'PRB失敗元');
  const dealFail = await newDeal(acc1, 'PRB失敗商談');
  const tokFail = (await call(USER.east, 'GET', `/deals/${dealFail}/contacts`)).body.contactRolesToken as string;
  assert.equal((await call(USER.east, 'POST', `/deals/${dealFail}/contacts`, { contactId: dFail, role: 'champion', contactRolesToken: tokFail })).status, 201);
  const beforeFail = await dealMeta(dealFail);
  await db.write(async (q) => {
    await q(`create or replace function rock.test_fail_archive_contact() returns trigger language plpgsql as $$
      begin if new.id = '${dFail}'::uuid and new.archived_at is not null then raise exception 'test_rollback_after_token'; end if; return new; end $$`);
    await q('create trigger trg_test_fail_archive_contact before update on rock.contact for each row execute function rock.test_fail_archive_contact()');
  });
  try {
    const failedMerge = await call(USER.director, 'POST', '/duplicates/merge', { entity: 'contact', primaryId: p2, duplicateIds: [dFail] });
    assert.equal(failedMerge.status, 500);
    assert.equal((await dealMeta(dealFail)).contact_roles_token, beforeFail.contact_roles_token, 'token must roll back when merge fails after token update');
  } finally {
    await db.write(async (q) => {
      await q('drop trigger if exists trg_test_fail_archive_contact on rock.contact');
      await q('drop function if exists rock.test_fail_archive_contact()');
    });
  }
});

test('token visibility, read-only isolation, dynamic policy deny, and disclosure scope 4', async () => {
  const acc = await newAccount('PRB開示商社', USER.aoki);
  const hiddenCt = await newContact(acc, 'PRB不可視担当', USER.koyanagi);
  const deal = await newDeal(acc, 'PRB開示商談', USER.director);
  assert.equal((await call(USER.director, 'POST', `/deals/${deal}/team`, { userId: USER.aoki, role: 'support', accessLevel: 'read' })).status, 201);
  assert.equal((await call(USER.director, 'POST', `/deals/${deal}/team`, { userId: USER.fujino, role: 'support', accessLevel: 'write' })).status, 201);

  // Owner (director), manager (east), write-shared (fujino) receive token; read-shared (aoki) does NOT.
  const dirGet = await call(USER.director, 'GET', `/deals/${deal}/contacts`);
  assert.ok(typeof dirGet.body.contactRolesToken === 'string');
  const fujinoGet = await call(USER.fujino, 'GET', `/deals/${deal}/contacts`);
  assert.ok(typeof fujinoGet.body.contactRolesToken === 'string');
  const aokiBefore = await call(USER.aoki, 'GET', `/deals/${deal}/contacts`);
  assert.equal(aokiBefore.status, 200);
  assert.equal('contactRolesToken' in aokiBefore.body, false);

  // Invisible contact role changes do NOT change read-only user's GET /deals/:id/contacts response at all.
  const addHidden = await call(USER.director, 'POST', `/deals/${deal}/contacts`, {
    contactId: hiddenCt, role: 'decision_maker', isPrimary: true, note: '不可視メモ', contactRolesToken: dirGet.body.contactRolesToken,
  });
  assert.equal(addHidden.status, 201);
  const aokiAfter = await call(USER.aoki, 'GET', `/deals/${deal}/contacts`);
  assert.deepEqual(aokiAfter.body, aokiBefore.body);

  // Deal read/list DTOs must never expose contactRolesToken or contact_roles_token
  const dealDetail = await call(USER.director, 'GET', `/deals/${deal}`);
  assert.equal(dealDetail.text.includes('contactRolesToken'), false);
  assert.equal(dealDetail.text.includes('contact_roles_token'), false);
  assert.equal(dealDetail.text.includes(addHidden.body.contactRolesToken), false);

  // Dynamic policy denying Deal.update hides token & returns 403 even with malformed token; denying primary_contact_id hides contact events
  const curPol = await call(USER.director, 'GET', '/admin/access-policy');
  const rev = curPol.body.policyRevision as number;
  try {
    const putDeny = await call(USER.director, 'PUT', '/admin/access-policy', {
      expectedRevision: rev,
      overrides: {
        rep: {
          denyActions: { Deal: ['update'] },
          denyFields: { Deal: ['primary_contact_id'] },
        },
      },
    });
    assert.equal(putDeny.status, 200, JSON.stringify(putDeny.body));

    const fujinoDeniedGet = await call(USER.fujino, 'GET', `/deals/${deal}/contacts`);
    assert.equal(fujinoDeniedGet.status, 200);
    assert.equal('contactRolesToken' in fujinoDeniedGet.body, false);
    const fujinoDeniedPost = await call(USER.fujino, 'POST', `/deals/${deal}/contacts`, { contactId: hiddenCt, role: 'invalid' });
    assert.equal(fujinoDeniedPost.status, 403);
    const fujinoDeniedUnknown = await call(USER.fujino, 'POST', `/deals/${deal}/contacts`, { unknownKey: true });
    assert.equal(fujinoDeniedUnknown.status, 403);
    const fujinoDeniedDel = await call(USER.fujino, 'DELETE', `/deals/${deal}/contacts/${hiddenCt}`, { unknownKey: true });
    assert.equal(fujinoDeniedDel.status, 403);

    // User denied Deal.primary_contact_id read must not see contact events in GET /deals/:id
    const aokiDealDetail = await call(USER.aoki, 'GET', `/deals/${deal}`);
    assert.equal(aokiDealDetail.status, 200);
    assert.equal(aokiDealDetail.body.events.some((e: any) => e.kind === 'contact'), false);
  } finally {
    const latest = await call(USER.director, 'GET', '/admin/access-policy');
    await call(USER.director, 'POST', '/admin/access-policy/reset', { expectedRevision: latest.body.policyRevision });
  }
});
