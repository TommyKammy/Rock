import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_org';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const DIRECTOR = USER.director;

test('organization API is admin-only and non-admin attempts are denied and audited', async () => {
  for (const [method, path, body] of [
    ['GET', '/admin/roles'], ['GET', '/admin/org/users'], ['POST', '/admin/org/users', { name: 'x', email: 'x@example.test', roleId: randomUUID() }],
    ['PATCH', '/admin/users/' + USER.aoki, { title: 'x' }], ['POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: USER.fujino }],
    ['POST', '/admin/handover', { fromUserId: USER.aoki, toUserId: USER.fujino }],
  ] as const) {
    assert.equal((await call(null, method, path, body)).status, 401);
    const east = await call(USER.east, method, path, body);
    assert.equal(east.status, 403, method + ' ' + path);
  }
  const denied = await rows("select action, outcome, detail from rock.audit_event where action like 'user.%' or action = 'org.handover' or action = 'role.list' or action = 'org.users' order by id");
  assert.ok(denied.some((a) => a.outcome === 'denied' && a.detail.reason === 'NOT_ADMIN'));
});

test('admin lists roles/users, creates users with validation, and updates role/title with session revocation', async () => {
  const roles = (await call(DIRECTOR, 'GET', '/admin/roles')).body;
  assert.ok(Array.isArray(roles) && roles.length >= 3);
  const adminRole = roles.find((r: any) => r.is_admin); const repRole = roles.find((r: any) => !r.is_admin && !roles.some((x: any) => x.parent_id === r.id));
  assert.ok(adminRole && repRole);
  const users = (await call(DIRECTOR, 'GET', '/admin/org/users')).body;
  assert.equal(users.length, 9);
  const dir = users.find((u: any) => u.id === DIRECTOR);
  assert.deepEqual([dir.name, dir.role, dir.email, dir.active, dir.is_admin, dir.role_id, dir.title], ['森川 玲', '営業部長', 'morikawa@rock.example', true, true, adminRole.id, '営業部長']);

  const created = await call(DIRECTOR, 'POST', '/admin/org/users', { name: '新規 太郎', email: 'New.Taro@Example.test', title: '営業担当', roleId: repRole.id });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual([created.body.name, created.body.email, created.body.title, created.body.role_id, created.body.active], ['新規 太郎', 'new.taro@example.test', '営業担当', repRole.id, true]);
  const uid = created.body.id;
  assert.equal((await rows("select count(*)::int as n from rock.audit_event where action = 'user.create' and object_id = $1 and outcome = 'success'", [uid]))[0].n, 1);
  assert.equal((await rows("select count(*)::int as n from rock.outbox_event where event_type = 'user.created' and aggregate_id = $1", [uid]))[0].n, 1);

  assert.equal((await call(DIRECTOR, 'POST', '/admin/org/users', { name: '重複', email: 'new.taro@example.test', roleId: repRole.id })).status, 409);
  assert.equal((await call(DIRECTOR, 'POST', '/admin/org/users', { name: 'x', email: 'bad', roleId: repRole.id })).status, 422);
  assert.equal((await call(DIRECTOR, 'POST', '/admin/org/users', { name: 'x', email: 'x@example.test', roleId: randomUUID() })).status, 422);
  assert.equal((await call(DIRECTOR, 'POST', '/admin/org/users', { name: 'x', email: 'x@example.test', roleId: repRole.id, tenantId: TENANT })).status, 422);

  // Seed a live session for the new user; changing role revokes it and removes access.
  const sid = randomUUID(); const tokenHash = 'h'.repeat(64);
  await db.write((q) => q("insert into rock.user_session (id, tenant_id, user_id, token_hash, auth_method, provider, expires_at) values ($1,$2,$3,$4,'oidc','test',now() + interval '1 hour')", [sid, TENANT, uid, tokenHash]));
  assert.equal((await call(uid, 'GET', '/me')).status, 200, 'new active user can use dev sign-in before change');
  const updated = await call(DIRECTOR, 'PATCH', '/admin/users/' + uid, { name: '更新 太郎', title: '主任', roleId: adminRole.id });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.deepEqual([updated.body.name, updated.body.title, updated.body.role_id, updated.body.is_admin], ['更新 太郎', '主任', adminRole.id, true]);
  const session = (await rows('select revoked_at from rock.user_session where id = $1', [sid]))[0];
  assert.ok(session.revoked_at, 'role change revokes sessions');
  const audit = (await rows("select detail from rock.audit_event where action = 'user.update' and object_id = $1 and outcome = 'success' order by id desc limit 1", [uid]))[0];
  assert.deepEqual(audit.detail, { fields: ['name', 'title', 'role'], sessionsRevoked: true });
  assert.equal((await rows("select count(*)::int as n from rock.outbox_event where event_type = 'user.updated' and aggregate_id = $1", [uid]))[0].n, 1);

  const deactivated = await call(DIRECTOR, 'PATCH', '/admin/users/' + uid, { active: false });
  assert.equal(deactivated.status, 200);
  assert.equal(deactivated.body.active, false);
  assert.equal((await call(uid, 'GET', '/me')).status, 401, 'inactive users can no longer resolve');
  // Self-protection and validation.
  assert.equal((await call(DIRECTOR, 'PATCH', '/admin/users/' + DIRECTOR, { active: false })).status, 422);
  assert.equal((await call(DIRECTOR, 'PATCH', '/admin/users/' + DIRECTOR, { roleId: repRole.id })).status, 422);
  assert.equal((await call(DIRECTOR, 'PATCH', '/admin/users/' + uid, {})).status, 422);
  assert.equal((await call(DIRECTOR, 'PATCH', '/admin/users/' + uid, { roleId: randomUUID() })).status, 422);
  assert.equal((await call(DIRECTOR, 'PATCH', '/admin/users/' + randomUUID(), { title: 'x' })).status, 404);
});

test('handover previews counts and atomically transfers deals, accounts, contacts, leads and open tasks', async () => {
  // A completed task must not be counted or moved.
  const doneTask = randomUUID();
  await db.write((q) => q("insert into rock.task (id, tenant_id, title, assignee_id, created_by, status, completed_at, created_at, updated_at) values ($1,$2,'完了済み履歴',$3,$3,'done',now(),now(),now())", [doneTask, TENANT, USER.aoki]));
  const preview = await call(DIRECTOR, 'POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: USER.fujino });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.resources, ['deals', 'accounts', 'contacts', 'leads', 'tasks']);
  const counts = preview.body.counts;
  for (const key of ['deals', 'accounts', 'contacts', 'leads', 'tasks']) assert.ok(counts[key] > 0, key + ' should have rows');
  const expectedDeals = (await rows("select count(*)::int as n from rock.deal where tenant_id=$1 and owner_id=$2 and archived_at is null and stage in ('contact','discovery','proposal','negotiation')", [TENANT, USER.aoki]))[0].n;
  assert.equal(counts.deals, expectedDeals);
  const closedBefore = (await rows("select count(*)::int as n from rock.deal where tenant_id=$1 and owner_id=$2 and archived_at is null and stage in ('won','lost')", [TENANT, USER.aoki]))[0].n;
  assert.ok(closedBefore > 0);
  const withClosed = await call(DIRECTOR, 'POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: USER.fujino, resources: ['deals'], includeClosed: true });
  assert.equal(withClosed.status, 200, JSON.stringify(withClosed.body));
  assert.equal(withClosed.body.counts.deals, expectedDeals + closedBefore);
  const expectedTasks = (await rows("select count(*)::int as n from rock.task where tenant_id=$1 and assignee_id=$2 and status='open' and archived_at is null", [TENANT, USER.aoki]))[0].n;
  assert.equal(counts.tasks, expectedTasks);
  // Read-only preview changes nothing.
  assert.equal((await rows("select count(*)::int as n from rock.deal where tenant_id=$1 and owner_id=$2 and archived_at is null and stage in ('contact','discovery','proposal','negotiation')", [TENANT, USER.aoki]))[0].n, counts.deals);

  const onlyDeals = await call(DIRECTOR, 'POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: USER.fujino, resources: ['deals'] });
  assert.equal(onlyDeals.status, 200);
  assert.deepEqual(onlyDeals.body.counts, { deals: counts.deals, accounts: 0, contacts: 0, leads: 0, tasks: 0 });
  assert.equal((await call(DIRECTOR, 'POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: USER.aoki })).status, 422);
  assert.equal((await call(DIRECTOR, 'POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: USER.fujino, resources: ['bogus'] })).status, 422);
  assert.equal((await call(DIRECTOR, 'POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: randomUUID() })).status, 422);
  // Moving a task without its linked deal would make the task invisible to the target rep: refused before any change.
  const linkedDeal = (await rows("select id from rock.deal where tenant_id=$1 and owner_id=$2 and archived_at is null and stage in ('contact','discovery','proposal','negotiation') limit 1", [TENANT, USER.aoki]))[0];
  await db.write((q) => q("insert into rock.task (tenant_id, title, assignee_id, created_by, deal_id) values ($1,'リンク検証タスク',$2,$2,$3)", [TENANT, USER.aoki, linkedDeal.id]));
  const tasksOnly = await call(DIRECTOR, 'POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: USER.fujino, resources: ['tasks'] });
  assert.equal(tasksOnly.status, 422);
  assert.equal((await rows('select assignee_id from rock.task where tenant_id=$1 and title=$2', [TENANT, 'リンク検証タスク']))[0].assignee_id, USER.aoki);
  const tasksWithDeals = await call(DIRECTOR, 'POST', '/admin/handover/preview', { fromUserId: USER.aoki, toUserId: USER.fujino, resources: ['deals', 'tasks'] });
  assert.equal(tasksWithDeals.status, 200, JSON.stringify(tasksWithDeals.body));
  counts.tasks += 1; // the newly linked open task is part of the full handover executed below

  const dealBefore = (await rows("select id, version, last_contact_at from rock.deal where tenant_id=$1 and owner_id=$2 and archived_at is null and stage in ('contact','discovery','proposal','negotiation') order by id limit 1", [TENANT, USER.aoki]))[0];
  const moved = await call(DIRECTOR, 'POST', '/admin/handover', { fromUserId: USER.aoki, toUserId: USER.fujino });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.counts, counts);
  for (const [table, col] of [['deal', 'owner_id'], ['account', 'owner_id'], ['contact', 'owner_id'], ['lead', 'owner_id']] as const) {
    const openOnly = table === 'deal' ? " and stage in ('contact','discovery','proposal','negotiation')" : '';
    const remaining = (await rows(`select count(*)::int as n from rock.${table} where tenant_id=$1 and ${col}=$2 and archived_at is null${openOnly}`, [TENANT, USER.aoki]))[0].n;
    assert.equal(remaining, 0, table + ' rows moved');
  }
  const closedAfter = (await rows("select count(*)::int as n from rock.deal where tenant_id=$1 and owner_id=$2 and archived_at is null and stage in ('won','lost')", [TENANT, USER.aoki]))[0].n;
  assert.equal(closedAfter, closedBefore, 'historical won/lost deals stay with the previous owner by default');
  assert.equal((await rows('select count(*)::int as n from rock.task where tenant_id=$1 and assignee_id=$2 and status=\'open\' and archived_at is null', [TENANT, USER.aoki]))[0].n, 0);
  assert.equal((await rows('select assignee_id from rock.task where id=$1', [doneTask]))[0].assignee_id, USER.aoki, 'completed task history stays with its assignee');
  const afterDeal = (await rows('select owner_id, version, last_contact_at from rock.deal where id=$1', [dealBefore.id]))[0];
  assert.equal(afterDeal.owner_id, USER.fujino);
  assert.equal(afterDeal.version, dealBefore.version + 1);
  assert.equal(new Date(afterDeal.last_contact_at).getTime(), new Date(dealBefore.last_contact_at).getTime(), 'handover does not count as customer contact');
  const event = (await rows("select kind, body, old_value, new_value, actor_id from rock.deal_event where deal_id=$1 and kind='owner' order by id desc limit 1", [dealBefore.id]))[0];
  assert.deepEqual([event.kind, event.body, event.old_value, event.new_value, event.actor_id], ['owner', '担当を一括変更', '青木 陽', '藤野 澪', DIRECTOR]);
  const audit = (await rows("select detail, actor_id from rock.audit_event where action='org.handover' and outcome='success' order by id desc limit 1"))[0];
  assert.equal(audit.actor_id, DIRECTOR);
  assert.deepEqual(audit.detail.counts, counts);
  assert.equal((await rows("select count(*)::int as n from rock.outbox_event where event_type='org.handover'")).length, 1);
});
