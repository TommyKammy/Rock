import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_archive_restore';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const one = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows[0];
const countAudit = async (action: string, id: string) => Number((await one("select count(*)::int as n from rock.audit_event where action=$1 and object_id=$2 and outcome='success'", [action, id])).n);
const countOutbox = async (type: string, id: string) => Number((await one('select count(*)::int as n from rock.outbox_event where event_type=$1 and aggregate_id=$2', [type, id])).n);

test('archived contacts and accounts can be listed and restored with account/contact ordering, permissions, versioning and audit', async () => {
  const account = await call(USER.aoki, 'POST', '/accounts', { name: '復元検証取引先' });
  assert.equal(account.status, 201, JSON.stringify(account.body));
  const aid = account.body.id;
  const contact = await call(USER.aoki, 'POST', '/contacts', { accountId: aid, name: '復元検証担当者', email: 'restore-contact@example.test' });
  assert.equal(contact.status, 201, JSON.stringify(contact.body));
  const cid = contact.body.id;
  assert.equal((await call(USER.aoki, 'POST', '/contacts/' + cid + '/archive', { version: 1 })).status, 200);
  assert.equal((await call(USER.aoki, 'POST', '/accounts/' + aid + '/archive', { version: 1 })).status, 200);
  // Archived lists show soft-archived records only; active lists exclude them.
  const archivedContacts = await get(USER.aoki, '/contacts?archived=1');
  const ac = archivedContacts.find((c: any) => c.id === cid);
  assert.ok(ac && ac.archived_at !== null); assert.equal(ac.account_name, '復元検証取引先');
  assert.equal((await get(USER.aoki, '/contacts')).some((c: any) => c.id === cid), false);
  const archivedAccounts = await get(USER.director, '/accounts?archived=1');
  const aa = archivedAccounts.find((a: any) => a.id === aid);
  assert.ok(aa && aa.archived_at !== null); assert.equal(aa.version, 2);
  assert.equal((await get(USER.aoki, '/accounts')).some((a: any) => a.id === aid), false);
  // Contact cannot be restored while its account is archived.
  const blockedContact = await call(USER.aoki, 'POST', '/contacts/' + cid + '/restore', { version: 2 });
  assert.equal(blockedContact.status, 409); assert.ok(blockedContact.body.error.includes('取引先がアーカイブ'));
  // Restore permissions and version checks on the account.
  assert.equal((await call(USER.fujino, 'POST', '/accounts/' + aid + '/restore', { version: 2 })).status, 403);
  assert.equal((await call(USER.aoki, 'POST', '/accounts/' + aid + '/restore', { version: 1 })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', '/accounts/' + aid + '/restore', { version: 2, force: true })).status, 422);
  assert.equal((await call(null, 'POST', '/accounts/' + aid + '/restore', { version: 2 })).status, 401);
  const restoredAccount = await call(USER.aoki, 'POST', '/accounts/' + aid + '/restore', { version: 2 });
  assert.equal(restoredAccount.status, 200, JSON.stringify(restoredAccount.body)); assert.deepEqual(restoredAccount.body, { id: aid, restored: true });
  assert.equal(await countAudit('account.restore', aid), 1); assert.equal(await countOutbox('account.restored', aid), 1);
  assert.equal((await get(USER.aoki, '/accounts')).some((a: any) => a.id === aid), true);
  assert.equal((await get(USER.aoki, '/accounts?archived=1')).some((a: any) => a.id === aid), false);
  assert.equal((await call(USER.aoki, 'POST', '/accounts/' + aid + '/restore', { version: 3 })).status, 404, 'restoring a live account is 404');
  // Contact restore: invisible user gets 404, version must match, owner can restore.
  assert.equal((await call(USER.koyanagi, 'POST', '/contacts/' + cid + '/restore', { version: 2 })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/contacts/' + cid + '/restore', { version: 1 })).status, 409);
  const restoredContact = await call(USER.aoki, 'POST', '/contacts/' + cid + '/restore', { version: 2 });
  assert.equal(restoredContact.status, 200, JSON.stringify(restoredContact.body)); assert.deepEqual(restoredContact.body, { id: cid, restored: true });
  assert.equal(await countAudit('contact.restore', cid), 1); assert.equal(await countOutbox('contact.restored', cid), 1);
  assert.equal((await get(USER.aoki, '/contacts')).some((c: any) => c.id === cid), true);
  assert.equal((await get(USER.aoki, '/contacts?archived=1')).some((c: any) => c.id === cid), false);
  assert.equal((await call(USER.aoki, 'POST', '/contacts/' + cid + '/restore', { version: 3 })).status, 404);
});

test('archived leads can be listed and restored by the owner or a manager, with visibility and version guards', async () => {
  const created = await call(USER.aoki, 'POST', '/leads', { companyName: '復元検証リード', source: 'web', status: 'working' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  assert.equal((await call(USER.aoki, 'POST', '/leads/' + id + '/archive', { version: 1 })).status, 200);
  const archived = await get(USER.aoki, '/leads?archived=1');
  const row = archived.find((l: any) => l.id === id);
  assert.ok(row && row.archived_at !== null && row.version === 2);
  assert.equal((await get(USER.aoki, '/leads')).some((l: any) => l.id === id), false);
  assert.equal((await get(USER.koyanagi, '/leads?archived=1')).some((l: any) => l.id === id), false);
  assert.equal((await call(USER.koyanagi, 'POST', '/leads/' + id + '/restore', { version: 2 })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/leads/' + id + '/restore', { version: 1 })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', '/leads/' + id + '/restore', { version: 2, extra: true })).status, 422);
  const restored = await call(USER.east, 'POST', '/leads/' + id + '/restore', { version: 2 });
  assert.equal(restored.status, 200, JSON.stringify(restored.body)); assert.deepEqual(restored.body, { id, restored: true });
  assert.equal(await countAudit('lead.restore', id), 1); assert.equal(await countOutbox('lead.restored', id), 1);
  const active = await get(USER.aoki, '/leads');
  const live = active.find((l: any) => l.id === id);
  assert.ok(live && live.archived_at === undefined && live.version === 3);
  assert.equal((await get(USER.aoki, '/leads?archived=1')).some((l: any) => l.id === id), false);
  assert.equal((await call(USER.aoki, 'POST', '/leads/' + id + '/restore', { version: 3 })).status, 404);
});

test('archived tasks can be listed and restored only when linked records are alive and visible', async () => {
  const lead = await call(USER.aoki, 'POST', '/leads', { companyName: 'タスクリンク検証リード', status: 'new' });
  assert.equal(lead.status, 201, JSON.stringify(lead.body));
  const lid = lead.body.id;
  const task = await call(USER.aoki, 'POST', '/tasks', { title: '復元検証タスク', kind: 'todo', priority: 'normal', leadId: lid });
  assert.equal(task.status, 201, JSON.stringify(task.body));
  const tid = task.body.id;
  assert.equal((await call(USER.aoki, 'POST', '/tasks/' + tid + '/archive', { version: 1 })).status, 200);
  const archived = await get(USER.aoki, '/tasks?archived=1');
  const row = archived.find((t: any) => t.id === tid);
  assert.ok(row && row.archived_at !== null && row.version === 2);
  assert.equal((await get(USER.aoki, '/tasks')).some((t: any) => t.id === tid), false);
  assert.equal((await get(USER.koyanagi, '/tasks?archived=1')).some((t: any) => t.id === tid), false);
  assert.equal((await call(USER.koyanagi, 'POST', '/tasks/' + tid + '/restore', { version: 2 })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/tasks/' + tid + '/restore', { version: 1 })).status, 409);
  // Archiving the linked lead blocks restoring the task until the lead itself is restored.
  assert.equal((await call(USER.aoki, 'POST', '/leads/' + lid + '/archive', { version: 1 })).status, 200);
  const linkedBlocked = await call(USER.aoki, 'POST', '/tasks/' + tid + '/restore', { version: 2 });
  assert.equal(linkedBlocked.status, 409, JSON.stringify(linkedBlocked.body)); assert.ok(linkedBlocked.body.error.includes('リンク先'));
  assert.ok((await one('select archived_at from rock.task where id=$1', [tid])).archived_at !== null, 'blocked restore leaves task archived');
  assert.equal((await call(USER.aoki, 'POST', '/leads/' + lid + '/restore', { version: 2 })).status, 200);
  const restored = await call(USER.east, 'POST', '/tasks/' + tid + '/restore', { version: 2 });
  assert.equal(restored.status, 200, JSON.stringify(restored.body)); assert.deepEqual(restored.body, { id: tid, restored: true });
  assert.equal(await countAudit('task.restore', tid), 1); assert.equal(await countOutbox('task.restored', tid), 1);
  const live = (await get(USER.aoki, '/tasks')).find((t: any) => t.id === tid);
  assert.ok(live && live.archived_at === undefined && live.version === 3 && live.lead_company === 'タスクリンク検証リード');
  assert.equal((await get(USER.aoki, '/tasks?archived=1')).some((t: any) => t.id === tid), false);
  assert.equal((await call(USER.aoki, 'POST', '/tasks/' + tid + '/restore', { version: 3 })).status, 404);
});
