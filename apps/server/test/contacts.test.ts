import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { openDb } from '@rock/db';

const DB = 'rock_mvp_test_contacts';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(() => db.close());

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

const gid = (kind: number, n: number) => `00000000-0000-4000-8000-${String(kind).padStart(4, '0')}${String(n).padStart(8, '0')}`;
const ACCOUNT = (n: number) => gid(4, n);
const CONTACT = (n: number) => gid(6, n);
const MISSING = '11111111-1111-4111-8111-111111111111';
const DTO_KEYS = ['account_id', 'account_name', 'anonymized', 'custom', 'department', 'email', 'id', 'is_primary', 'mobile', 'name', 'owner_id', 'owner_name', 'phone', 'title', 'version'];
const ACCOUNT_DETAIL_KEYS = ['id', 'name', 'industry', 'website', 'phone', 'address', 'description', 'account_code', 'corporate_number', 'customer_type', 'account_status', 'billing_address', 'payment_terms', 'parent_account_id', 'custom', 'owner_id', 'owner_name', 'version', 'can_edit', 'created_at', 'updated_at', 'contacts', 'open_count', 'open_amount', 'stalled_count'];

const dbContact = async (id: string) => (await db.read((q) => q('select * from rock.contact where id = $1', [id]))).rows[0];
const dbAccount = async (id: string) => (await db.read((q) => q('select * from rock.account where id = $1', [id]))).rows[0];
const countRows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows[0].n as number;
const contactCount = () => countRows('select count(*)::int as n from rock.contact where tenant_id = $1', [TENANT]);
const successAudits = async (action: string, objectId: string) => (await db.read((q) => q(
  "select actor_id, actor_label, action, object_type, object_id, outcome, detail from rock.audit_event where tenant_id = $1 and action = $2 and outcome = 'success' and object_id = $3 order by id", [TENANT, action, objectId]))).rows;
const outboxEvents = async (type: string, aggregateId: string) => (await db.read((q) => q(
  'select event_type, aggregate_type, aggregate_id, payload from rock.outbox_event where tenant_id = $1 and event_type = $2 and aggregate_id = $3 order by id', [TENANT, type, aggregateId]))).rows;
const latestDenied = async (action: string) => (await db.read((q) => q(
  "select actor_id, action, object_type, object_id, outcome, detail from rock.audit_event where tenant_id = $1 and action = $2 and outcome = 'denied' order by id desc limit 1", [TENANT, action]))).rows[0];
const countSuccessAudits = (action: string, objectId?: string) => objectId
  ? countRows("select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = $2 and outcome = 'success' and object_id = $3", [TENANT, action, objectId])
  : countRows("select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = $2 and outcome = 'success'", [TENANT, action]);
const countOutbox = (type: string, aggregateId?: string) => aggregateId
  ? countRows('select count(*)::int as n from rock.outbox_event where tenant_id = $1 and event_type = $2 and aggregate_id = $3', [TENANT, type, aggregateId])
  : countRows('select count(*)::int as n from rock.outbox_event where tenant_id = $1 and event_type = $2', [TENANT, type]);

// ---- 1. layer-2 visibility and DTO shape
test('who sees which contacts: own team only, with the expected DTO shape', async () => {
  const aoki = await get(USER.aoki, '/contacts');
  assert.equal(aoki.length, 6);
  assert.ok(aoki.every((c: any) => c.owner_id === USER.aoki));
  assert.deepEqual(new Set(aoki.map((c: any) => c.account_id)), new Set([ACCOUNT(1), ACCOUNT(7), ACCOUNT(13)]));
  assert.equal(aoki.filter((c: any) => c.is_primary).length, 3);
  const fujino = await get(USER.fujino, '/contacts');
  assert.equal(fujino.length, 6);
  assert.ok(fujino.every((c: any) => c.owner_id === USER.fujino));
  assert.equal(fujino.some((c: any) => aoki.some((x: any) => x.id === c.id)), false);
  const east = await get(USER.east, '/contacts');
  assert.equal(east.length, 18);
  assert.deepEqual(new Set(east.map((c: any) => c.owner_id)), new Set([USER.aoki, USER.fujino, USER.manabe]));
  const west = await get(USER.west, '/contacts');
  assert.equal(west.length, 18);
  assert.deepEqual(new Set(west.map((c: any) => c.owner_id)), new Set([USER.koyanagi, USER.hayase, USER.saegusa]));
  const director = await get(USER.director, '/contacts');
  assert.equal(director.length, 36);
  assert.equal(new Set(director.map((c: any) => c.owner_id)).size, 6);
  assert.equal(new Set(director.map((c: any) => c.account_id)).size, 18);

  const first = east.find((c: any) => c.id === CONTACT(1));
  assert.ok(first);
  assert.deepEqual(Object.keys(first).sort(), DTO_KEYS);
  assert.deepEqual([first.account_id, first.account_name, first.owner_id, first.owner_name], [ACCOUNT(1), 'ひばり精機', USER.aoki, '青木 陽']);
  assert.deepEqual([first.name, first.title, first.department, first.email, first.phone, first.mobile, first.is_primary, first.custom, first.version],
    ['佐藤 健', '部長', '情報システム部', 'contact1@example.test', '03-5550-3001', '', true, {}, 1]);
  const single = await get(USER.east, `/contacts/${first.id}`);
  assert.deepEqual(single, first);
  const own = await get(USER.aoki, `/contacts/${first.id}`);
  assert.deepEqual(own, first);
  assert.equal((await call(null, 'GET', '/contacts')).status, 401);
});

// ---- 2. filtering and search
test('accountId filter and q search cover name, email, department, account name, and escape ILIKE wildcards', async () => {
  assert.equal((await get(USER.aoki, `/contacts?accountId=${ACCOUNT(2)}`)).length, 0);
  const mine = await get(USER.aoki, `/contacts?accountId=${ACCOUNT(1)}`);
  assert.deepEqual(mine.map((c: any) => c.id).sort(), [CONTACT(1), CONTACT(2)].sort());
  assert.equal((await get(USER.fujino, `/contacts?accountId=${ACCOUNT(2)}`)).length, 2);
  assert.equal((await get(USER.east, `/contacts?accountId=${ACCOUNT(2)}`)).length, 2);
  assert.equal((await get(USER.director, `/contacts?accountId=${ACCOUNT(2)}`)).length, 2);
  assert.deepEqual((await get(USER.aoki, '/contacts?accountId=')).length, 6);
  assert.equal((await call(USER.aoki, 'GET', '/contacts?accountId=not-a-uuid')).status, 422);

  const byName = await get(USER.aoki, `/contacts?q=${encodeURIComponent('佐藤')}`);
  assert.deepEqual(byName.map((c: any) => c.id), [CONTACT(1)]);
  assert.equal((await get(USER.fujino, `/contacts?q=${encodeURIComponent('佐藤')}`)).length, 0, 'search must not leak other teams');
  const byEmail = await get(USER.aoki, `/contacts?q=${encodeURIComponent('CONTACT2@EXAMPLE')}`);
  assert.deepEqual(byEmail.map((c: any) => c.id), [CONTACT(2)]);
  const fuzzy = await get(USER.aoki, `/contacts?q=${encodeURIComponent('contact2@')}`);
  assert.deepEqual(fuzzy.map((c: any) => c.id), [CONTACT(2)]);
  assert.equal((await get(USER.director, '/contacts?q=contact1')).length, 11, 'contact1 and contact10..19');
  assert.deepEqual((await get(USER.aoki, `/contacts?accountId=${ACCOUNT(1)}&q=${encodeURIComponent('contact2@')}`)).map((c: any) => c.id), [CONTACT(2)]);
  assert.equal((await get(USER.aoki, `/contacts?accountId=${ACCOUNT(7)}&q=${encodeURIComponent('contact2@')}`)).length, 0);

  const allEast = await get(USER.east, '/contacts');
  const dept = await get(USER.east, `/contacts?q=${encodeURIComponent('情報システム部')}`);
  assert.ok(dept.length > 0);
  assert.ok(dept.every((c: any) => c.department === '情報システム部'));
  assert.deepEqual(dept.map((c: any) => c.id).sort(), allEast.filter((c: any) => c.department === '情報システム部').map((c: any) => c.id).sort());
  const byAccount = await get(USER.director, `/contacts?q=${encodeURIComponent('ひばり精機')}`);
  assert.deepEqual(byAccount.map((c: any) => c.id).sort(), [CONTACT(1), CONTACT(2)].sort());
  assert.equal((await get(USER.fujino, `/contacts?q=${encodeURIComponent('ひばり精機')}`)).length, 0);
  assert.equal((await get(USER.aoki, '/contacts?q=%20%20')).length, 6);

  // Wildcards in q are literal characters, not patterns.
  assert.equal((await get(USER.director, '/contacts?q=%25')).length, 0);
  assert.equal((await get(USER.director, '/contacts?q=_')).length, 0);
  assert.equal((await get(USER.director, `/contacts?q=${encodeURIComponent('\\')}`)).length, 0);
  // A literal % and _ in the data can still be found once escaped.
  const wild = await call(USER.aoki, 'POST', '/contacts', { name: 'アンダー_バー 100%', accountId: ACCOUNT(1) });
  assert.equal(wild.status, 201);
  assert.deepEqual((await get(USER.aoki, '/contacts?q=%25')).map((c: any) => c.id), [wild.body.id]);
  assert.deepEqual((await get(USER.aoki, '/contacts?q=_')).map((c: any) => c.id), [wild.body.id]);
  assert.deepEqual((await get(USER.aoki, `/contacts?q=${encodeURIComponent('ー_バ')}`)).map((c: any) => c.id), [wild.body.id]);
  assert.deepEqual((await get(USER.aoki, '/contacts?q=100%25')).map((c: any) => c.id), [wild.body.id]);
  assert.deepEqual((await get(USER.fujino, '/contacts?q=%25')).length, 0);
  const cleaned = await call(USER.aoki, 'POST', `/contacts/${wild.body.id}/archive`, { version: wild.body.version });
  assert.equal(cleaned.status, 200);
  assert.equal((await call(USER.aoki, 'GET', `/contacts/${wild.body.id}`)).status, 404);
});

// ---- 3. invisible == missing
test('another team\'s contact is indistinguishable from a missing one for GET, PATCH and archive', async () => {
  const theirs = (await get(USER.fujino, '/contacts')).find((c: any) => c.id === CONTACT(3));
  assert.ok(theirs);
  const original = await dbContact(theirs.id);
  const auditsBefore = await countSuccessAudits('contact.update');
  const outboxBefore = await countOutbox('contact.updated');

  const same404 = (a: { status: number; body: any }, b: { status: number; body: any }) => {
    assert.deepEqual({ status: a.status, error: a.body.error, code: a.body.code }, { status: b.status, error: b.body.error, code: b.body.code });
    assert.match(String(a.body.errorId), /^err_[0-9a-f]{16}$/);
    assert.match(String(b.body.errorId), /^err_[0-9a-f]{16}$/);
  };
  const getTheirs = await call(USER.aoki, 'GET', `/contacts/${theirs.id}`);
  const getMissing = await call(USER.aoki, 'GET', `/contacts/${MISSING}`);
  assert.equal(getTheirs.status, 404);
  same404(getTheirs, getMissing);
  const getMalformed = await call(USER.aoki, 'GET', '/contacts/not-a-uuid');
  assert.equal(getMalformed.status, 404);
  same404(getMalformed, getMissing);

  const patchBody = { version: theirs.version, name: '乗っ取り 太郎', email: 'evil@example.test' };
  const patchTheirs = await call(USER.aoki, 'PATCH', `/contacts/${theirs.id}`, patchBody);
  const patchMissing = await call(USER.aoki, 'PATCH', `/contacts/${MISSING}`, patchBody);
  assert.equal(patchTheirs.status, 404);
  same404(patchTheirs, patchMissing);
  const patchMalformed = await call(USER.aoki, 'PATCH', '/contacts/not-a-uuid', patchBody);
  assert.equal(patchMalformed.status, 404);
  same404(patchMalformed, patchMissing);
  // Even asking for ownership of a visible person does not reveal that the row exists.
  const ownerTheirs = await call(USER.aoki, 'PATCH', `/contacts/${theirs.id}`, { version: theirs.version, ownerId: USER.aoki });
  const ownerMissing = await call(USER.aoki, 'PATCH', `/contacts/${MISSING}`, { version: theirs.version, ownerId: USER.aoki });
  assert.equal(ownerTheirs.status, 404);
  same404(ownerTheirs, ownerMissing);

  const archiveTheirs = await call(USER.aoki, 'POST', `/contacts/${theirs.id}/archive`, { version: theirs.version });
  const archiveMissing = await call(USER.aoki, 'POST', `/contacts/${MISSING}/archive`, { version: theirs.version });
  assert.equal(archiveTheirs.status, 404);
  same404(archiveTheirs, archiveMissing);
  const archiveMalformed = await call(USER.aoki, 'POST', '/contacts/not-a-uuid/archive', { version: theirs.version });
  assert.equal(archiveMalformed.status, 404);
  same404(archiveMalformed, archiveMissing);

  // Sideways managers cannot see the other team's contact either.
  const westGet = await call(USER.west, 'GET', `/contacts/${CONTACT(1)}`);
  const westMissing = await call(USER.west, 'GET', `/contacts/${MISSING}`);
  assert.equal(westGet.status, 404);
  same404(westGet, westMissing);
  const westPatch = await call(USER.west, 'PATCH', `/contacts/${CONTACT(1)}`, { version: 1, title: '横取り' });
  assert.equal(westPatch.status, 404);

  const after = await dbContact(theirs.id);
  assert.deepEqual([after.name, after.email, after.owner_id, after.version, after.archived_at], [original.name, original.email, original.owner_id, original.version, null]);
  const still = await get(USER.fujino, `/contacts/${theirs.id}`);
  assert.deepEqual(still, theirs);
  assert.ok((await get(USER.fujino, '/contacts')).some((c: any) => c.id === theirs.id));
  assert.equal((await get(USER.fujino, '/contacts')).length, 6);
  assert.equal(await countSuccessAudits('contact.update'), auditsBefore);
  assert.equal(await countOutbox('contact.updated'), outboxBefore);
  assert.equal((await successAudits('contact.update', theirs.id)).length, 0);
  assert.equal((await successAudits('contact.archive', theirs.id)).length, 0);
  assert.equal((await outboxEvents('contact.archived', theirs.id)).length, 0);
});

// ---- 4. create
test('create: defaults, optional fields, assignment, audit and outbox', async () => {
  const fujinoBefore = await get(USER.fujino, '/contacts');
  const created = await call(USER.fujino, 'POST', '/contacts', {
    name: ' 新規 太郎 ', accountId: ACCOUNT(2), title: ' 課長 ', department: '購買部',
    email: ' TARO.New@Example.Test ', phone: '03-0000-0001', mobile: '090-0000-0001', isPrimary: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const c = created.body;
  assert.deepEqual(Object.keys(c).sort(), DTO_KEYS);
  assert.match(c.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(c, {
    id: c.id, account_id: ACCOUNT(2), account_name: 'みなと物流', owner_id: USER.fujino, owner_name: '藤野 澪',
    name: '新規 太郎', title: '課長', department: '購買部', email: 'taro.new@example.test',
    phone: '03-0000-0001', mobile: '090-0000-0001', is_primary: true, custom: {}, version: 1, anonymized: false,
  });
  const row = await dbContact(c.id);
  assert.deepEqual([row.tenant_id, row.account_id, row.owner_id, row.archived_at, row.is_primary, row.custom], [TENANT, ACCOUNT(2), USER.fujino, null, true, {}]);
  const audits = await successAudits('contact.create', c.id);
  assert.equal(audits.length, 1);
  assert.deepEqual([audits[0].actor_id, audits[0].object_type, audits[0].outcome], [USER.fujino, 'contact', 'success']);
  const evs = await outboxEvents('contact.created', c.id);
  assert.equal(evs.length, 1);
  assert.deepEqual([evs[0].aggregate_type, evs[0].aggregate_id, evs[0].payload.accountId, evs[0].payload.ownerId], ['contact', c.id, ACCOUNT(2), USER.fujino]);
  const fujinoAfter = await get(USER.fujino, '/contacts');
  assert.equal(fujinoAfter.length, fujinoBefore.length + 1);
  assert.ok(fujinoAfter.some((x: any) => x.id === c.id));
  assert.deepEqual(await get(USER.fujino, `/contacts/${c.id}`), c);
  assert.equal((await get(USER.aoki, '/contacts')).some((x: any) => x.id === c.id), false);
  assert.equal((await call(USER.aoki, 'GET', `/contacts/${c.id}`)).status, 404);

  // Minimal body: only name and accountId; owner defaults to the caller.
  const minimal = await call(USER.aoki, 'POST', '/contacts', { name: '最小 担当', accountId: ACCOUNT(1) });
  assert.equal(minimal.status, 201, JSON.stringify(minimal.body));
  assert.deepEqual([minimal.body.owner_id, minimal.body.owner_name, minimal.body.account_name, minimal.body.title, minimal.body.department,
    minimal.body.email, minimal.body.phone, minimal.body.mobile, minimal.body.is_primary, minimal.body.version],
    [USER.aoki, '青木 陽', 'ひばり精機', '', '', '', '', '', false, 1]);
  assert.equal((await successAudits('contact.create', minimal.body.id)).length, 1);
  assert.equal((await outboxEvents('contact.created', minimal.body.id)).length, 1);

  // A manager may create on behalf of a visible, active subordinate.
  const assigned = await call(USER.east, 'POST', '/contacts', { name: '引き継ぎ 担当', accountId: ACCOUNT(3), ownerId: USER.aoki, title: '主任' });
  assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
  assert.deepEqual([assigned.body.owner_id, assigned.body.owner_name, assigned.body.account_id], [USER.aoki, '青木 陽', ACCOUNT(3)]);
  assert.equal((await get(USER.aoki, `/contacts/${assigned.body.id}`)).owner_id, USER.aoki);
  assert.equal((await successAudits('contact.create', assigned.body.id)).length, 1);
  assert.equal((await outboxEvents('contact.created', assigned.body.id)).length, 1);
  assert.equal((await get(USER.director, `/contacts/${assigned.body.id}`)).id, assigned.body.id);

  // A contact owned by a manager is above a rep: the rep must not see it.
  const ownByManager = await call(USER.east, 'POST', '/contacts', { name: '上長自身の担当', accountId: ACCOUNT(3), ownerId: USER.east });
  assert.equal(ownByManager.status, 201, JSON.stringify(ownByManager.body));
  assert.deepEqual([ownByManager.body.owner_id, ownByManager.body.owner_name], [USER.east, '白石 悠']);
  const repGet = await call(USER.aoki, 'GET', `/contacts/${ownByManager.body.id}`);
  const repMissing = await call(USER.aoki, 'GET', `/contacts/${MISSING}`);
  assert.equal(repGet.status, 404);
  assert.deepEqual({ error: repGet.body.error, code: repGet.body.code }, { error: repMissing.body.error, code: repMissing.body.code });
  assert.equal((await get(USER.aoki, '/contacts')).some((x: any) => x.id === ownByManager.body.id), false);
  assert.equal((await get(USER.west, '/contacts')).some((x: any) => x.id === ownByManager.body.id), false);
  assert.equal((await get(USER.director, `/contacts/${ownByManager.body.id}`)).owner_id, USER.east);

  // A manager cannot assign to another team or an unknown person.
  const totalBefore = await contactCount();
  const outboxBefore = await countOutbox('contact.created');
  for (const ownerId of [USER.hayase, USER.director, MISSING, null]) {
    const bad = await call(USER.east, 'POST', '/contacts', { name: '割当不可', accountId: ACCOUNT(3), ownerId });
    assert.equal(bad.status, 422, JSON.stringify(ownerId));
  }
  assert.equal(await contactCount(), totalBefore);
  assert.equal(await countOutbox('contact.created'), outboxBefore);

  // A rep may not pass ownerId at all: 422 FIELD_NOT_ALLOWED and a denied audit entry in its own transaction.
  const deniedBefore = await countSuccessAudits('contact.create');
  for (const ownerId of [USER.aoki, USER.manabe, USER.fujino]) {
    const denied = await call(USER.aoki, 'POST', '/contacts', { name: '権限外の割当', accountId: ACCOUNT(1), ownerId });
    assert.equal(denied.status, 422);
    assert.equal(denied.body.error, 'この項目を指定する権限がありません。');
  }
  assert.equal(await contactCount(), totalBefore);
  assert.equal(await countSuccessAudits('contact.create'), deniedBefore);
  assert.equal(await countOutbox('contact.created'), outboxBefore);
  const deniedAudit = await latestDenied('contact.create');
  assert.deepEqual([deniedAudit.actor_id, deniedAudit.object_type, deniedAudit.object_id, deniedAudit.detail.reason], [USER.aoki, 'contact', '', 'FIELD_NOT_ALLOWED']);
});

// ---- 5. edit
test('edit: fields, trimming, email normalization, isPrimary toggle, empty patch, manager edit, audit and outbox', async () => {
  const before = await get(USER.aoki, `/contacts/${CONTACT(1)}`);
  const dbBefore = await dbContact(CONTACT(1));
  const updated = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, {
    version: before.version, name: ' 佐藤 健一 ', title: '本部長', department: '営業企画部', email: ' Kenichi.Sato@Example.Test ',
    phone: '03-1111-2222', mobile: '090-1111-2222', isPrimary: false,
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const u = updated.body;
  assert.deepEqual(Object.keys(u).sort(), DTO_KEYS);
  assert.deepEqual([u.id, u.account_id, u.account_name, u.owner_id, u.owner_name, u.name, u.title, u.department, u.email, u.phone, u.mobile, u.is_primary],
    [CONTACT(1), ACCOUNT(1), 'ひばり精機', USER.aoki, '青木 陽', '佐藤 健一', '本部長', '営業企画部', 'kenichi.sato@example.test', '03-1111-2222', '090-1111-2222', false]);
  assert.equal(u.version, before.version + 1);
  assert.deepEqual(u.custom, {});
  const dbAfter = await dbContact(CONTACT(1));
  assert.ok(new Date(dbAfter.updated_at).getTime() > new Date(dbBefore.updated_at).getTime(), 'updated_at advances');
  assert.equal(dbAfter.version, before.version + 1);
  let audits = await successAudits('contact.update', CONTACT(1));
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor_id, USER.aoki);
  assert.deepEqual([...audits[0].detail.fields].sort(), ['department', 'email', 'is_primary', 'mobile', 'name', 'phone', 'title']);
  let evs = await outboxEvents('contact.updated', CONTACT(1));
  assert.equal(evs.length, 1);
  assert.deepEqual([...evs[0].payload.fields].sort(), ['department', 'email', 'is_primary', 'mobile', 'name', 'phone', 'title']);
  assert.equal(evs[0].payload.accountId, ACCOUNT(1));
  assert.deepEqual(await get(USER.aoki, `/contacts/${CONTACT(1)}`), u);

  // isPrimary toggles independently and leaves other fields alone.
  const primary = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, { version: u.version, isPrimary: true });
  assert.equal(primary.status, 200);
  assert.deepEqual([primary.body.is_primary, primary.body.version, primary.body.name, primary.body.title], [true, u.version + 1, '佐藤 健一', '本部長']);
  audits = await successAudits('contact.update', CONTACT(1));
  assert.deepEqual(audits.at(-1).detail.fields, ['is_primary']);
  evs = await outboxEvents('contact.updated', CONTACT(1));
  assert.deepEqual(evs.at(-1).payload.fields, ['is_primary']);
  const unprimary = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, { version: primary.body.version, isPrimary: false });
  assert.equal(unprimary.status, 200);
  assert.equal(unprimary.body.is_primary, false);
  const reprimary = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, { version: unprimary.body.version, isPrimary: true });
  assert.equal(reprimary.status, 200);
  assert.equal(reprimary.body.is_primary, true);

  // A patch with no AccessKit-managed fields passes the action check via assertAllowed and still bumps the version.
  const v0 = reprimary.body.version;
  const auditCount0 = await countSuccessAudits('contact.update', CONTACT(1));
  const outboxCount0 = await countOutbox('contact.updated', CONTACT(1));
  const noop = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, { version: v0 });
  assert.equal(noop.status, 200, JSON.stringify(noop.body));
  assert.equal(noop.body.version, v0 + 1);
  assert.deepEqual([noop.body.name, noop.body.title, noop.body.is_primary], [reprimary.body.name, reprimary.body.title, reprimary.body.is_primary]);
  assert.equal(await countSuccessAudits('contact.update', CONTACT(1)), auditCount0 + 1);
  assert.equal(await countOutbox('contact.updated', CONTACT(1)), outboxCount0 + 1);
  audits = await successAudits('contact.update', CONTACT(1));
  assert.deepEqual(audits.at(-1).detail.fields, []);
  evs = await outboxEvents('contact.updated', CONTACT(1));
  assert.deepEqual(evs.at(-1).payload.fields, []);

  // Empty email and other optional fields may be cleared.
  const cleared = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, { version: noop.body.version, email: '', title: '', department: '', phone: '', mobile: '' });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual([cleared.body.email, cleared.body.title, cleared.body.department, cleared.body.phone, cleared.body.mobile], ['', '', '', '', '']);
  assert.deepEqual([cleared.body.name, cleared.body.is_primary, cleared.body.version], ['佐藤 健一', true, noop.body.version + 1]);

  // A manager edits a subordinate's contact.
  const aokiContact2 = await get(USER.aoki, `/contacts/${CONTACT(2)}`);
  const byManager = await call(USER.east, 'PATCH', `/contacts/${CONTACT(2)}`, { version: aokiContact2.version, title: '次長', department: '購買部' });
  assert.equal(byManager.status, 200, JSON.stringify(byManager.body));
  assert.deepEqual([byManager.body.title, byManager.body.department, byManager.body.version, byManager.body.owner_id], ['次長', '購買部', aokiContact2.version + 1, USER.aoki]);
  const mgrAudit = (await successAudits('contact.update', CONTACT(2))).at(-1);
  assert.equal(mgrAudit.actor_id, USER.east);
  assert.deepEqual([...mgrAudit.detail.fields].sort(), ['department', 'title']);
  assert.deepEqual((await get(USER.aoki, `/contacts/${CONTACT(2)}`)).title, '次長');

  // A manager also edits the other subordinate's contact in the same team.
  const fujinoContact = await get(USER.fujino, `/contacts/${CONTACT(3)}`);
  const other = await call(USER.east, 'PATCH', `/contacts/${CONTACT(3)}`, { version: fujinoContact.version, title: '参与' });
  assert.equal(other.status, 200);
  assert.equal(other.body.title, '参与');
});

// ---- 6. ownership transfer and FIELD_NOT_ALLOWED
test('owner changes: managers move contacts inside their team; reps get FIELD_NOT_ALLOWED and a denied audit', async () => {
  const before = await get(USER.aoki, `/contacts/${CONTACT(2)}`);
  // Manager moves Aoki's contact to Manabe in the same transaction as another edit.
  const moved = await call(USER.east, 'PATCH', `/contacts/${CONTACT(2)}`, { version: before.version, ownerId: USER.manabe, title: '課長' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.owner_id, moved.body.owner_name, moved.body.title, moved.body.version], [USER.manabe, '真鍋 樹', '課長', before.version + 1]);
  const audits = await successAudits('contact.update', CONTACT(2));
  assert.deepEqual([...audits.at(-1).detail.fields].sort(), ['owner_id', 'title']);
  assert.equal(audits.at(-1).actor_id, USER.east);
  const evs = await outboxEvents('contact.updated', CONTACT(2));
  assert.deepEqual([...evs.at(-1).payload.fields].sort(), ['owner_id', 'title']);
  assert.equal(evs.at(-1).payload.accountId, ACCOUNT(1));
  const dbRow = await dbContact(CONTACT(2));
  assert.deepEqual([dbRow.owner_id, dbRow.title], [USER.manabe, '課長']);

  // The old owner loses read access, identical to a missing contact; the new owner gains it.
  const oldGet = await call(USER.aoki, 'GET', `/contacts/${CONTACT(2)}`);
  assert.equal(oldGet.status, 404);
  const oldMissing = await call(USER.aoki, 'GET', `/contacts/${MISSING}`);
  assert.deepEqual({ status: oldGet.status, error: oldGet.body.error, code: oldGet.body.code }, { status: oldMissing.status, error: oldMissing.body.error, code: oldMissing.body.code });
  assert.equal((await get(USER.aoki, '/contacts')).some((x: any) => x.id === CONTACT(2)), false);
  assert.equal((await get(USER.aoki, `/accounts/${ACCOUNT(1)}`)).contacts.some((x: any) => x.id === CONTACT(2)), false);
  const newGet = await get(USER.manabe, `/contacts/${CONTACT(2)}`);
  assert.equal(newGet.owner_name, '真鍋 樹');
  assert.ok((await get(USER.manabe, '/contacts')).some((x: any) => x.id === CONTACT(2)));
  assert.equal((await get(USER.east, `/contacts/${CONTACT(2)}`)).owner_id, USER.manabe);

  // Still inside the manager's visible team, but not assignable: another team or above.
  const auditBefore = await countSuccessAudits('contact.update', CONTACT(2));
  const outboxBefore = await countOutbox('contact.updated', CONTACT(2));
  for (const ownerId of [USER.hayase, USER.director, MISSING]) {
    const bad = await call(USER.east, 'PATCH', `/contacts/${CONTACT(2)}`, { version: newGet.version, ownerId });
    assert.equal(bad.status, 422, JSON.stringify(ownerId));
  }
  assert.equal((await get(USER.east, `/contacts/${CONTACT(2)}`)).owner_id, USER.manabe);
  assert.equal((await get(USER.east, `/contacts/${CONTACT(2)}`)).version, newGet.version);
  assert.equal(await countSuccessAudits('contact.update', CONTACT(2)), auditBefore);
  assert.equal(await countOutbox('contact.updated', CONTACT(2)), outboxBefore);

  // A manager can hand it back to Aoki.
  const back = await call(USER.east, 'PATCH', `/contacts/${CONTACT(2)}`, { version: newGet.version, ownerId: USER.aoki });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.deepEqual([back.body.owner_id, back.body.owner_name, back.body.version], [USER.aoki, '青木 陽', newGet.version + 1]);
  assert.equal((await call(USER.manabe, 'GET', `/contacts/${CONTACT(2)}`)).status, 404);
  assert.equal((await get(USER.aoki, `/contacts/${CONTACT(2)}`)).owner_id, USER.aoki);

  // A rep naming ownerId (even themselves) is refused by AccessKit and audited as a denial.
  const aokiView = await get(USER.aoki, `/contacts/${CONTACT(1)}`);
  const aokiAuditsBefore = await countSuccessAudits('contact.update', CONTACT(1));
  const aokiOutboxBefore = await countOutbox('contact.updated', CONTACT(1));
  const deniedBefore = await countRows("select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'contact.update' and outcome = 'denied'", [TENANT]);
  for (const ownerId of [USER.aoki, USER.manabe]) {
    const denied = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, { version: aokiView.version, ownerId, title: '乗っ取り役職' });
    assert.equal(denied.status, 422);
    assert.equal(denied.body.error, 'この項目を変更する権限がありません。');
  }
  const deniedAfter = await countRows("select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'contact.update' and outcome = 'denied'", [TENANT]);
  assert.equal(deniedAfter, deniedBefore + 2);
  const deniedAudit = await latestDenied('contact.update');
  assert.deepEqual([deniedAudit.actor_id, deniedAudit.object_type, deniedAudit.object_id, deniedAudit.detail.reason], [USER.aoki, 'contact', CONTACT(1), 'FIELD_NOT_ALLOWED']);
  const deniedAudits = (await db.read((q) => q("select object_id, detail from rock.audit_event where tenant_id = $1 and action = 'contact.update' and outcome = 'denied' order by id desc limit 2", [TENANT]))).rows;
  assert.ok(deniedAudits.every((a: any) => a.object_id === CONTACT(1) && a.detail.reason === 'FIELD_NOT_ALLOWED'));
  const still = await get(USER.aoki, `/contacts/${CONTACT(1)}`);
  assert.deepEqual([still.version, still.owner_id, still.title], [aokiView.version, USER.aoki, aokiView.title]);
  assert.equal(await countSuccessAudits('contact.update', CONTACT(1)), aokiAuditsBefore);
  assert.equal(await countOutbox('contact.updated', CONTACT(1)), aokiOutboxBefore);
});

// ---- 7. optimistic locking
test('version conflicts: a stale screen gets 409 and changes nothing; concurrent edits allow exactly one winner', async () => {
  const target = CONTACT(5); // owned by Manabe, visible to East as well
  const base = await get(USER.manabe, `/contacts/${target}`);
  const [a, b] = await Promise.all([
    call(USER.manabe, 'PATCH', `/contacts/${target}`, { version: base.version, title: '同時更新A' }),
    call(USER.east, 'PATCH', `/contacts/${target}`, { version: base.version, department: '同時更新B' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const winner = a.status === 200 ? a : b;
  assert.equal(winner.body.version, base.version + 1);
  const after = await get(USER.manabe, `/contacts/${target}`);
  assert.equal(after.version, base.version + 1);
  if (a.status === 200) assert.deepEqual([after.title, after.department], ['同時更新A', base.department]);
  else assert.deepEqual([after.title, after.department], [base.title, '同時更新B']);
  const audits = await successAudits('contact.update', target);
  assert.equal(audits.length, 1);
  const evs = await outboxEvents('contact.updated', target);
  assert.equal(evs.length, 1);

  // Replaying the old screen's version loses and writes nothing.
  const stale = await call(USER.manabe, 'PATCH', `/contacts/${target}`, { version: base.version, title: '古い画面' });
  assert.equal(stale.status, 409);
  const again = await call(USER.manabe, 'GET', `/contacts/${target}`);
  assert.deepEqual(again.body, after);
  assert.equal((await successAudits('contact.update', target)).length, 1);
  assert.equal((await outboxEvents('contact.updated', target)).length, 1);

  // archive also checks the version under the row lock.
  const staleArchive = await call(USER.manabe, 'POST', `/contacts/${target}/archive`, { version: base.version });
  assert.equal(staleArchive.status, 409);
  assert.equal((await dbContact(target)).archived_at, null);
  assert.equal((await successAudits('contact.archive', target)).length, 0);
  assert.equal((await outboxEvents('contact.archived', target)).length, 0);
});

// ---- 8. validation and tenant boundary
test('validation: bad email, lengths, types, unknown keys, missing/other-tenant accounts are 422 and write nothing', async () => {
  const OTHER = { tenant: '22222222-2222-4222-8222-222222222222', role: '22222222-2222-4222-8222-000000000001', user: '22222222-2222-4222-8222-000000000002', account: '22222222-2222-4222-8222-000000000003' };
  await db.write(async (q) => {
    await q('insert into rock.tenant (id, name) values ($1, $2)', [OTHER.tenant, '他社']);
    await q('insert into rock.sales_role (id, tenant_id, name, is_admin, sort) values ($1, $2, $3, false, 0)', [OTHER.role, OTHER.tenant, '他社担当']);
    await q('insert into rock.app_user (id, tenant_id, role_id, name, sort, email) values ($1, $2, $3, $4, 0, $5)', [OTHER.user, OTHER.tenant, OTHER.role, '他社 太郎', 'other@example.test']);
    await q('insert into rock.account (id, tenant_id, name, owner_id) values ($1, $2, $3, $4)', [OTHER.account, OTHER.tenant, '他社商会', OTHER.user]);
  });
  const email254 = `${'a'.repeat(247)}@x.test`;
  const email255 = `${'a'.repeat(248)}@x.test`;
  assert.equal(email254.length, 254);
  assert.equal(email255.length, 255);
  const beforeCount = await contactCount();
  const beforeCreateAudits = await countSuccessAudits('contact.create');
  const beforeCreateOutbox = await countOutbox('contact.created');
  const good = { name: '検証 太郎', accountId: ACCOUNT(1) };
  const invalidCreates: [string, any][] = [
    ['missing name', { accountId: ACCOUNT(1) }], ['blank name', { ...good, name: '   ' }], ['non-string name', { ...good, name: 123 }],
    ['name 101 chars', { ...good, name: '名'.repeat(101) }], ['title 61 chars', { ...good, title: '役'.repeat(61) }],
    ['department 61 chars', { ...good, department: '部'.repeat(61) }], ['phone 41 chars', { ...good, phone: '1'.repeat(41) }],
    ['mobile 41 chars', { ...good, mobile: '1'.repeat(41) }], ['email 255 chars', { ...good, email: email255 }],
    ['email without @', { ...good, email: 'not-an-email' }], ['email without dot', { ...good, email: 'a@b' }],
    ['email with space', { ...good, email: 'a b@example.test' }], ['email not string', { ...good, email: 12 }],
    ['isPrimary not boolean', { ...good, isPrimary: 'yes' }], ['title not string', { ...good, title: 12 }],
    ['missing accountId', { name: '検証 太郎' }], ['malformed accountId', { ...good, accountId: 'not-a-uuid' }],
    ['unknown accountId', { ...good, accountId: MISSING }], ['other tenant accountId', { ...good, accountId: OTHER.account }],
    ['unknown key foo', { ...good, foo: 'x' }], ['unknown key tenant_id', { ...good, tenant_id: TENANT }],
    ['unknown key archived_at', { ...good, archived_at: null }], ['unknown key version', { ...good, version: 1 }],
    ['unknown key emailAddress', { ...good, emailAddress: 'a@example.test' }],
  ];
  for (const [label, body] of invalidCreates) {
    const r = await call(USER.aoki, 'POST', '/contacts', body);
    assert.equal(r.status, 422, `${label}: ${JSON.stringify(r.body)}`);
    assert.equal(typeof r.body.error, 'string');
  }
  for (const body of [null, [], 'text']) {
    const r = await call(USER.aoki, 'POST', '/contacts', body);
    assert.equal(r.status, 422, JSON.stringify(body));
  }
  const malformedJson = await app.request('/api/contacts', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki }, body: '{' });
  assert.equal(malformedJson.status, 400);
  assert.equal(await contactCount(), beforeCount);
  assert.equal(await countSuccessAudits('contact.create'), beforeCreateAudits);
  assert.equal(await countOutbox('contact.created'), beforeCreateOutbox);

  // Invalid edits leave the row and audit trail untouched.
  const cur = await get(USER.aoki, `/contacts/${CONTACT(1)}`);
  const dbBefore = await dbContact(CONTACT(1));
  const auditsBefore = await countSuccessAudits('contact.update');
  const outboxBefore = await countOutbox('contact.updated');
  const invalidPatches: [string, any][] = [
    ['unknown key', { version: cur.version, foo: 1 }], ['accountId is immutable', { version: cur.version, accountId: ACCOUNT(7) }],
    ['custom is not writable here', { version: cur.version, custom: { a: 1 } }], ['archivedAt unknown', { version: cur.version, archivedAt: null }],
    ['blank name', { version: cur.version, name: '  ' }], ['null name', { version: cur.version, name: null }],
    ['name 101', { version: cur.version, name: '名'.repeat(101) }], ['title 61', { version: cur.version, title: '役'.repeat(61) }],
    ['department 61', { version: cur.version, department: '部'.repeat(61) }], ['phone 41', { version: cur.version, phone: '1'.repeat(41) }],
    ['mobile 41', { version: cur.version, mobile: '1'.repeat(41) }], ['bad email', { version: cur.version, email: 'bad' }],
    ['long email', { version: cur.version, email: email255 }], ['isPrimary string', { version: cur.version, isPrimary: 'true' }],
    ['title number', { version: cur.version, title: 5 }], ['ownerId bad uuid', { version: cur.version, ownerId: 'nope' }],
  ];
  for (const [label, body] of invalidPatches) {
    const r = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, body);
    assert.equal(r.status, 422, `${label}: ${JSON.stringify(r.body)}`);
  }
  const still = await get(USER.aoki, `/contacts/${CONTACT(1)}`);
  assert.deepEqual(still, cur);
  assert.deepEqual((await dbContact(CONTACT(1))).updated_at, dbBefore.updated_at);
  assert.equal(await countSuccessAudits('contact.update'), auditsBefore);
  assert.equal(await countOutbox('contact.updated'), outboxBefore);

  // Unknown keys are refused with 409-free 422 on archive too.
  const badArchive = await call(USER.aoki, 'POST', `/contacts/${CONTACT(1)}/archive`, { version: cur.version, force: true });
  assert.equal(badArchive.status, 422);
  assert.equal((await dbContact(CONTACT(1))).archived_at, null);

  // Exact max lengths are accepted, trimming happens before the length check.
  const maxed = await call(USER.aoki, 'PATCH', `/contacts/${CONTACT(1)}`, { version: cur.version, name: ` ${'名'.repeat(100)} `, title: '役'.repeat(60), department: '部'.repeat(60), email: email254, phone: '0'.repeat(40), mobile: '9'.repeat(40) });
  assert.equal(maxed.status, 200, JSON.stringify(maxed.body));
  assert.deepEqual([maxed.body.name, maxed.body.title, maxed.body.department, maxed.body.email, maxed.body.phone, maxed.body.mobile, maxed.body.version],
    ['名'.repeat(100), '役'.repeat(60), '部'.repeat(60), email254, '0'.repeat(40), '9'.repeat(40), cur.version + 1]);

  // A 100-char name and exactly 254-char email are also accepted on create; clean the probe row up afterwards.
  const boundary = await call(USER.aoki, 'POST', '/contacts', { name: '名'.repeat(100), accountId: ACCOUNT(1), email: ` ${email254} ` });
  assert.equal(boundary.status, 201, JSON.stringify(boundary.body));
  assert.equal(boundary.body.name, '名'.repeat(100));
  assert.equal(boundary.body.email, email254);
  const archivedBoundary = await call(USER.aoki, 'POST', `/contacts/${boundary.body.id}/archive`, { version: boundary.body.version });
  assert.equal(archivedBoundary.status, 200);
});

// ---- 9. archive a contact
test('archive a contact: own rep or a manager can archive; it disappears everywhere and emits audit/outbox', async () => {
  const made = await call(USER.aoki, 'POST', '/contacts', { name: 'アーカイブ 対象', accountId: ACCOUNT(1), title: '担当', email: 'archive.target@example.test' });
  assert.equal(made.status, 201);
  const id = made.body.id;
  const listBefore = await get(USER.aoki, '/contacts');
  assert.ok(listBefore.some((c: any) => c.id === id));
  assert.ok((await get(USER.aoki, `/accounts/${ACCOUNT(1)}`)).contacts.some((c: any) => c.id === id));
  assert.ok((await get(USER.east, `/accounts/${ACCOUNT(1)}`)).contacts.some((c: any) => c.id === id));
  const dbBefore = await dbContact(id);

  const stale = await call(USER.aoki, 'POST', `/contacts/${id}/archive`, { version: 99 });
  assert.equal(stale.status, 409);
  assert.equal((await get(USER.aoki, `/contacts/${id}`)).version, 1);
  assert.equal((await successAudits('contact.archive', id)).length, 0);
  assert.equal((await outboxEvents('contact.archived', id)).length, 0);
  const otherAttempt = await call(USER.fujino, 'POST', `/contacts/${id}/archive`, { version: 1 });
  assert.equal(otherAttempt.status, 404);
  assert.equal((await dbContact(id)).archived_at, null);

  const archived = await call(USER.aoki, 'POST', `/contacts/${id}/archive`, { version: 1 });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.deepEqual(archived.body, { id, archived: true });
  const dbAfter = await dbContact(id);
  assert.ok(dbAfter.archived_at !== null);
  assert.equal(dbAfter.version, 2);
  assert.ok(new Date(dbAfter.updated_at).getTime() >= new Date(dbBefore.updated_at).getTime());
  const auditRows = await successAudits('contact.archive', id);
  assert.equal(auditRows.length, 1);
  assert.deepEqual([auditRows[0].actor_id, auditRows[0].actor_label, auditRows[0].object_type, auditRows[0].outcome, auditRows[0].detail.accountId], [USER.aoki, '', 'contact', 'success', ACCOUNT(1)]);
  const evs = await outboxEvents('contact.archived', id);
  assert.equal(evs.length, 1);
  assert.deepEqual([evs[0].aggregate_type, evs[0].aggregate_id, evs[0].payload.accountId], ['contact', id, ACCOUNT(1)]);

  const missing = await call(USER.aoki, 'GET', `/contacts/${MISSING}`);
  for (const user of [USER.aoki, USER.east, USER.director]) {
    const gone = await call(user, 'GET', `/contacts/${id}`);
    assert.equal(gone.status, 404);
    assert.deepEqual({ error: gone.body.error, code: gone.body.code }, { error: missing.body.error, code: missing.body.code });
    assert.equal((await get(user, '/contacts')).some((c: any) => c.id === id), false);
    assert.equal((await get(user, `/accounts/${ACCOUNT(1)}`)).contacts.some((c: any) => c.id === id), false);
  }
  const listAfter = await get(USER.aoki, '/contacts');
  assert.equal(listAfter.length, listBefore.length - 1);
  const patchGone = await call(USER.aoki, 'PATCH', `/contacts/${id}`, { version: 2, name: '復活' });
  assert.equal(patchGone.status, 404);
  const patchMissing2 = await call(USER.aoki, 'PATCH', `/contacts/${MISSING}`, { version: 2, name: '復活' });
  assert.deepEqual({ error: patchGone.body.error, code: patchGone.body.code }, { error: patchMissing2.body.error, code: patchMissing2.body.code });
  const archiveGone = await call(USER.aoki, 'POST', `/contacts/${id}/archive`, { version: 2 });
  assert.equal(archiveGone.status, 404);
  const archiveMissing2 = await call(USER.aoki, 'POST', `/contacts/${MISSING}/archive`, { version: 2 });
  assert.deepEqual({ error: archiveGone.body.error, code: archiveGone.body.code }, { error: archiveMissing2.body.error, code: archiveMissing2.body.code });
  assert.equal((await dbContact(id)).archived_at !== null, true);
  assert.equal((await dbContact(id)).name, 'アーカイブ 対象');

  // A manager may archive a subordinate's contact.
  const sub = await call(USER.fujino, 'POST', '/contacts', { name: '上長がアーカイブ', accountId: ACCOUNT(2) });
  assert.equal(sub.status, 201);
  const byManager = await call(USER.east, 'POST', `/contacts/${sub.body.id}/archive`, { version: 1 });
  assert.equal(byManager.status, 200);
  assert.deepEqual(byManager.body, { id: sub.body.id, archived: true });
  assert.equal((await dbContact(sub.body.id)).version, 2);
  assert.ok((await dbContact(sub.body.id)).archived_at !== null);
  const mgrArchiveAudit = await successAudits('contact.archive', sub.body.id);
  assert.deepEqual([mgrArchiveAudit.length, mgrArchiveAudit[0].actor_id, mgrArchiveAudit[0].object_type], [1, USER.east, 'contact']);
  assert.equal((await outboxEvents('contact.archived', sub.body.id)).length, 1);
  assert.equal((await call(USER.fujino, 'GET', `/contacts/${sub.body.id}`)).status, 404);
  assert.equal((await get(USER.fujino, `/accounts/${ACCOUNT(2)}`)).contacts.some((c: any) => c.id === sub.body.id), false);

  // Archived contacts never match searches.
  assert.equal((await get(USER.director, `/contacts?q=${encodeURIComponent('アーカイブ')}`)).length, 0);
});

// ---- 10. account detail
test('account detail: shared profile with figures matching the list, PII only for visible contacts, 404 for missing', async () => {
  const users = [USER.aoki, USER.fujino, USER.koyanagi, USER.east, USER.west, USER.director];
  for (const user of users) {
    const contacts = await get(user, '/contacts');
    const accounts = await get(user, '/accounts');
    const byId = new Map(accounts.map((a: any) => [a.id, a]));
    for (let n = 1; n <= 18; n++) {
      const aid = ACCOUNT(n);
      const detail = await get(user, `/accounts/${aid}`);
      assert.deepEqual(Object.keys(detail).sort(), [...ACCOUNT_DETAIL_KEYS].sort(), `keys for account ${n}`);
      const listed = byId.get(aid) as any;
      assert.ok(listed, `account ${n} missing from list`);
      for (const key of ['id', 'name', 'industry', 'website', 'phone', 'address', 'description', 'owner_id', 'owner_name', 'version', 'can_edit', 'open_count', 'open_amount', 'stalled_count']) {
        assert.deepEqual(detail[key], listed[key], `${key} on account ${n}`);
      }
      assert.equal(typeof detail.custom, 'object');
      assert.ok(!Number.isNaN(Date.parse(detail.created_at)));
      assert.ok(!Number.isNaN(Date.parse(detail.updated_at)));
      assert.equal(typeof detail.can_edit, 'boolean');
      assert.equal(typeof detail.open_count, 'number');
      assert.equal(typeof detail.open_amount, 'number');
      assert.equal(typeof detail.stalled_count, 'number');
      const expected = contacts.filter((c: any) => c.account_id === aid);
      assert.deepEqual(detail.contacts, expected, `contacts on account ${n}`);
      const visibleOwners = new Set(contacts.map((c: any) => c.owner_id));
      assert.ok(detail.contacts.every((c: any) => visibleOwners.has(c.owner_id)));
      assert.ok(detail.contacts.every((c: any) => c.archived_at === undefined));
    }
  }

  // A rep can read Fujino's account profile but none of its contact PII.
  const aokiOnFujino = await get(USER.aoki, `/accounts/${ACCOUNT(2)}`);
  assert.deepEqual([aokiOnFujino.name, aokiOnFujino.owner_name, aokiOnFujino.can_edit, aokiOnFujino.contacts], ['みなと物流', '藤野 澪', false, []]);
  const serialized = JSON.stringify(aokiOnFujino);
  for (const secret of ['contact3@example.test', 'contact4@example.test', '03-5550-3003', '高橋 直樹', '鈴木 花子']) assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  assert.ok(aokiOnFujino.open_count >= 0);
  // The same account as owner, manager and director includes the two seeded contacts.
  for (const user of [USER.fujino, USER.east, USER.director]) {
    const d = await get(user, `/accounts/${ACCOUNT(2)}`);
    assert.equal(d.can_edit, true);
    const expectedIds = (await get(user, `/contacts?accountId=${ACCOUNT(2)}`)).map((c: any) => c.id).sort();
    assert.deepEqual(d.contacts.map((c: any) => c.id).sort(), expectedIds);
    assert.ok(expectedIds.includes(CONTACT(3)) && expectedIds.includes(CONTACT(4)));
    assert.ok(d.contacts.every((c: any) => c.account_name === 'みなと物流' && c.owner_name === '藤野 澪'));
    assert.ok(d.contacts.some((c: any) => c.email === 'contact3@example.test'));
  }
  // West's manager and reps see no PII on East's account, and cannot edit it.
  for (const user of [USER.west, USER.hayase, USER.koyanagi]) {
    const d = await get(user, `/accounts/${ACCOUNT(2)}`);
    assert.deepEqual([d.can_edit, d.contacts], [false, []]);
  }
  // Aoki sees his own account's contacts; Fujino sees the account but none of Aoki's contacts.
  const aokiOnOwn = await get(USER.aoki, `/accounts/${ACCOUNT(1)}`);
  assert.equal(aokiOnOwn.can_edit, true);
  assert.ok(aokiOnOwn.contacts.length >= 2);
  assert.ok(aokiOnOwn.contacts.every((c: any) => c.owner_id === USER.aoki));
  const fujinoOnAoki = await get(USER.fujino, `/accounts/${ACCOUNT(1)}`);
  assert.deepEqual([fujinoOnAoki.can_edit, fujinoOnAoki.contacts, fujinoOnAoki.owner_id], [false, [], USER.aoki]);
  // Seeded figures are over the caller's visible deals, so the owner sees open deals on his account.
  assert.ok(aokiOnOwn.open_count > 0 && aokiOnOwn.open_amount > 0);
  assert.ok(fujinoOnAoki.open_count <= aokiOnOwn.open_count);

  // Missing and malformed ids return the same 404.
  const missing = await call(USER.aoki, 'GET', `/accounts/${MISSING}`);
  assert.equal(missing.status, 404);
  const malformed = await call(USER.aoki, 'GET', '/accounts/not-a-uuid');
  assert.equal(malformed.status, 404);
  assert.deepEqual({ error: malformed.body.error, code: malformed.body.code }, { error: missing.body.error, code: missing.body.code });
  assert.equal((await call(null, 'GET', `/accounts/${ACCOUNT(1)}`)).status, 401);
  assert.equal((await call(USER.aoki, 'GET', `/contacts/${'x'.repeat(36)}`)).status, 404);
});

// ---- 11. account archive
test('account archive: open deals block, permissions and version are enforced, an empty account succeeds with audit/outbox', async () => {
  // An account with open deals cannot be archived, by its owner or his manager.
  const busy = await get(USER.aoki, `/accounts/${ACCOUNT(1)}`);
  assert.ok(busy.open_count > 0);
  const busyRow = await dbAccount(ACCOUNT(1));
  const busyAuditBefore = await countSuccessAudits('account.archive');
  const busyOutboxBefore = await countOutbox('account.archived');
  for (const user of [USER.aoki, USER.east]) {
    const blocked = await call(user, 'POST', `/accounts/${ACCOUNT(1)}/archive`, { version: busy.version });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  }
  const busyAfter = await dbAccount(ACCOUNT(1));
  assert.deepEqual([busyAfter.archived_at, busyAfter.version, busyAfter.updated_at], [busyRow.archived_at, busyRow.version, busyRow.updated_at]);
  assert.equal(await countSuccessAudits('account.archive'), busyAuditBefore);
  assert.equal(await countOutbox('account.archived'), busyOutboxBefore);
  assert.equal((await get(USER.aoki, `/accounts/${ACCOUNT(1)}`)).id, ACCOUNT(1));
  // Unrelated people get 403 even before the open-deal rule; the profile stays readable to them.
  for (const user of [USER.fujino, USER.west, USER.koyanagi]) {
    const denied = await call(user, 'POST', `/accounts/${ACCOUNT(1)}/archive`, { version: busy.version });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'この取引先は、担当者とその上長だけが編集できます。');
  }
  assert.equal((await dbAccount(ACCOUNT(1))).archived_at, null);

  // A new, empty account: profile readable by everyone, but only the owner and above may edit/archive.
  const created = await call(USER.aoki, 'POST', '/accounts', { name: 'アーカイブ検証商会', industry: 'テスト' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  const empty = await get(USER.aoki, `/accounts/${id}`);
  assert.deepEqual([empty.open_count, empty.open_amount, empty.stalled_count, empty.contacts, empty.can_edit, empty.version], [0, 0, 0, [], true, 1]);
  const asFujino = await get(USER.fujino, `/accounts/${id}`);
  assert.deepEqual([asFujino.name, asFujino.owner_name, asFujino.can_edit, asFujino.contacts], ['アーカイブ検証商会', '青木 陽', false, []]);
  const rowBefore = await dbAccount(id);
  const auditBefore = await countSuccessAudits('account.archive', id);
  const outboxBefore = await countOutbox('account.archived', id);
  for (const user of [USER.fujino, USER.west]) {
    const denied = await call(user, 'POST', `/accounts/${id}/archive`, { version: 1 });
    assert.equal(denied.status, 403);
    assert.ok(Array.isArray((await get(user, `/accounts/${id}`)).contacts));
  }
  const stale = await call(USER.aoki, 'POST', `/accounts/${id}/archive`, { version: 2 });
  assert.equal(stale.status, 409);
  assert.deepEqual([(await dbAccount(id)).archived_at, (await dbAccount(id)).version], [null, 1]);
  assert.equal(await countSuccessAudits('account.archive', id), auditBefore);
  assert.equal(await countOutbox('account.archived', id), outboxBefore);
  const unknownKey = await call(USER.aoki, 'POST', `/accounts/${id}/archive`, { version: 1, force: true });
  assert.equal(unknownKey.status, 422);
  assert.equal((await dbAccount(id)).archived_at, null);

  const done = await call(USER.aoki, 'POST', `/accounts/${id}/archive`, { version: 1 });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body, { id, archived: true });
  const rowAfter = await dbAccount(id);
  assert.ok(rowAfter.archived_at !== null);
  assert.equal(rowAfter.version, 2);
  assert.ok(new Date(rowAfter.updated_at).getTime() >= new Date(rowBefore.updated_at).getTime());
  const audits = await successAudits('account.archive', id);
  assert.equal(audits.length, 1);
  assert.deepEqual([audits[0].actor_id, audits[0].object_type, audits[0].outcome, audits[0].detail.name], [USER.aoki, 'account', 'success', 'アーカイブ検証商会']);
  const evs = await outboxEvents('account.archived', id);
  assert.equal(evs.length, 1);
  assert.deepEqual([evs[0].aggregate_type, evs[0].aggregate_id, evs[0].payload.name], ['account', id, 'アーカイブ検証商会']);

  // Archived accounts vanish from detail and list, and cannot be archived again or receive new contacts.
  for (const user of [USER.aoki, USER.east, USER.director]) {
    assert.equal((await call(user, 'GET', `/accounts/${id}`)).status, 404);
    assert.equal((await get(user, '/accounts')).some((a: any) => a.id === id), false);
  }
  assert.equal((await call(USER.aoki, 'POST', `/accounts/${id}/archive`, { version: 2 })).status, 404);
  assert.equal((await call(USER.aoki, 'PATCH', `/accounts/${id}`, { version: 2, name: '更新' })).status, 404);
  const countBefore = await contactCount();
  const onArchived = await call(USER.aoki, 'POST', '/contacts', { name: 'アーカイブ先の担当', accountId: id });
  assert.equal(onArchived.status, 422);
  assert.equal(await contactCount(), countBefore);

  // A manager (above the owner) may archive a subordinate's empty account and is recorded as the actor.
  const second = await call(USER.aoki, 'POST', '/accounts', { name: '部下の空取引先' });
  assert.equal(second.status, 201);
  assert.equal((await call(USER.fujino, 'POST', `/accounts/${second.body.id}/archive`, { version: 1 })).status, 403);
  const byManager = await call(USER.east, 'POST', `/accounts/${second.body.id}/archive`, { version: 1 });
  assert.equal(byManager.status, 200);
  assert.deepEqual(byManager.body, { id: second.body.id, archived: true });
  assert.equal((await dbAccount(second.body.id)).version, 2);
  const mgrAudits = await successAudits('account.archive', second.body.id);
  assert.deepEqual([mgrAudits.length, mgrAudits[0].actor_id, mgrAudits[0].object_type], [1, USER.east, 'account']);
  assert.equal((await outboxEvents('account.archived', second.body.id)).length, 1);

  // Only non-archived deals in contact/discovery/proposal/negotiation block: won/lost and archived deals do not.
  const third = await call(USER.aoki, 'POST', '/accounts', { name: 'クローズ案件のみ商会' });
  assert.equal(third.status, 201);
  await db.write(async (q) => {
    await q("insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, owner_id) values ($1, $2, '成約済み案件', 'won', 100, current_date - 1, $3)", [TENANT, third.body.id, USER.aoki]);
    await q("insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, owner_id) values ($1, $2, '失注済み案件', 'lost', 200, current_date - 1, $3)", [TENANT, third.body.id, USER.aoki]);
    await q("insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, owner_id, archived_at) values ($1, $2, 'アーカイブ済み進行中案件', 'proposal', 300, current_date + 10, $3, now())", [TENANT, third.body.id, USER.aoki]);
  });
  const thirdDetail = await get(USER.aoki, `/accounts/${third.body.id}`);
  assert.deepEqual([thirdDetail.open_count, thirdDetail.open_amount, thirdDetail.stalled_count], [0, 0, 0]);
  const thirdArchived = await call(USER.aoki, 'POST', `/accounts/${third.body.id}/archive`, { version: 1 });
  assert.equal(thirdArchived.status, 200, JSON.stringify(thirdArchived.body));
  assert.deepEqual(thirdArchived.body, { id: third.body.id, archived: true });
  assert.ok((await dbAccount(third.body.id)).archived_at !== null);
  assert.equal((await successAudits('account.archive', third.body.id)).length, 1);
  assert.equal((await outboxEvents('account.archived', third.body.id)).length, 1);
});
