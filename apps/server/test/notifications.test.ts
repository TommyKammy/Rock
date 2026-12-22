import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { dispatchOutbox } from '../src/outbox.ts';

const DB = 'rock_mvp_test_notifications';
process.env.ROCK_DB = DB;
process.env.ROCK_APPROVAL_ENGINE = 'host';
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => {
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  await dispatchOutbox(db.app!); // acknowledge any baseline outbox events
  await db.write((q) => q('delete from rock.notification'));
});
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;

test('notifications API is private to the signed-in user and requires auth', async () => {
  assert.equal((await call(null, 'GET', '/notifications')).status, 401);
  assert.equal((await call(USER.aoki, 'POST', '/notifications/read-all', {})).status, 200);
  const empty = await get(USER.aoki, '/notifications');
  assert.deepEqual(empty, { items: [], unread: 0 });
});

test('approval requested/decided events become deduplicated manager and requester notifications', async () => {
  const deals = await get(USER.aoki, '/deals'); const deal = deals.find((d: any) => d.is_open);
  const products = await get(USER.aoki, '/products'); const hht = products.find((p: any) => p.code === 'HW-HHT');
  const created = await call(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '通知検証見積', lines: [{ productId: hht.id, quantity: 1, discountPercent: 15 }] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const submitted = await call(USER.aoki, 'POST', '/quotes/' + created.body.id + '/submit', { version: created.body.version });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const approvalId = (await rows('select id from rock.quote_approval where quote_id = $1 order by requested_at desc, id desc limit 1', [created.body.id]))[0].id;
  assert.ok(approvalId);

  // Notifications appear only after the outbox worker runs, and never go to the requester or an unrelated rep.
  assert.equal((await get(USER.aoki, '/notifications')).items.filter((n: any) => n.kind === 'approval_requested' && n.link_id === created.body.id).length, 0);
  const first = await dispatchOutbox(db.app!);
  assert.ok(first.processed >= 1, JSON.stringify(first));
  const east = await get(USER.east, '/notifications');
  assert.ok(east.items.some((n: any) => n.kind === 'approval_requested' && n.link_type === 'quote' && n.link_id === created.body.id));
  assert.ok(east.unread >= 1);
  const director = await get(USER.director, '/notifications');
  assert.ok(director.items.some((n: any) => n.kind === 'approval_requested' && n.link_id === created.body.id));
  assert.equal((await get(USER.aoki, '/notifications')).items.filter((n: any) => n.kind === 'approval_requested' && n.link_id === created.body.id).length, 0);
  assert.equal((await get(USER.fujino, '/notifications')).items.some((n: any) => n.kind === 'approval_requested').toString(), 'false');
  // Running the worker again does not duplicate events or notifications.
  const second = await dispatchOutbox(db.app!);
  assert.equal(second.processed, 0);
  const eastAgain = await get(USER.east, '/notifications');
  assert.equal(eastAgain.items.filter((n: any) => n.kind === 'approval_requested' && n.link_id === created.body.id).length, 1);

  const decided = await call(USER.east, 'POST', '/approvals/' + approvalId + '/decide', { decision: 'approved', note: '条件を確認しました' });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  const third = await dispatchOutbox(db.app!);
  assert.ok(third.processed >= 1);
  const requester = await get(USER.aoki, '/notifications');
  const result = requester.items.find((n: any) => n.kind === 'approval_decided' && n.link_type === 'quote' && n.link_id === created.body.id);
  assert.ok(result, JSON.stringify(requester));
  assert.match(result.title, /承認されました/);
  assert.match(result.body, /白石 悠/);
  assert.match(result.body, /条件を確認しました/);
  // Re-running never duplicates the decision notice.
  await dispatchOutbox(db.app!);
  assert.equal((await get(USER.aoki, '/notifications')).items.filter((n: any) => n.kind === 'approval_decided').length, 1);

  // A user can read/mark only their own notification.
  const otherAttempt = await call(USER.fujino, 'POST', '/notifications/' + result.id + '/read', {});
  assert.equal(otherAttempt.status, 404);
  const read = await call(USER.aoki, 'POST', '/notifications/' + result.id + '/read', {});
  assert.equal(read.status, 200); assert.ok(read.body.read_at);
  const replay = await call(USER.aoki, 'POST', '/notifications/' + result.id + '/read', {});
  assert.equal(replay.status, 200); assert.equal(replay.body.read_at, read.body.read_at, 'marking twice is idempotent');
  assert.ok((await get(USER.aoki, '/notifications')).items.find((n: any) => n.id === result.id).read_at);
  assert.equal((await call(USER.aoki, 'POST', '/notifications/not-a-uuid/read', {})).status, 404);

  // Mark-all only affects the caller.
  const eastBefore = (await get(USER.east, '/notifications')).unread;
  const all = await call(USER.aoki, 'POST', '/notifications/read-all', {});
  assert.equal(all.status, 200);
  assert.equal((await get(USER.aoki, '/notifications')).unread, 0);
  assert.equal((await get(USER.east, '/notifications')).unread, eastBefore);
});

test('task assignment, due/overdue reminders and handover events notify the right recipients once', async () => {
  const today = (await rows("select current_date::text as d"))[0].d;
  const yesterday = (await rows("select (current_date - 1)::text as d"))[0].d;
  // Self-created task: no assignment notification, but a due reminder is created.
  const self = await call(USER.aoki, 'POST', '/tasks', { title: '自分の期限タスク', kind: 'call', dueDate: today });
  assert.equal(self.status, 201, JSON.stringify(self.body));
  await dispatchOutbox(db.app!);
  const aoki = await get(USER.aoki, '/notifications');
  assert.equal(aoki.items.some((n: any) => n.kind === 'task_assigned' && n.link_id === self.body.id), false);
  const due = aoki.items.find((n: any) => n.kind === 'task_due' && n.link_id === self.body.id);
  assert.ok(due); assert.match(due.title, /今日が期限/);
  await dispatchOutbox(db.app!);
  assert.equal((await get(USER.aoki, '/notifications')).items.filter((n: any) => n.kind === 'task_due' && n.link_id === self.body.id).length, 1, 'due reminder is once per task per day');

  // Manager assigns an overdue task to a subordinate: both task_assigned and task_due reach the assignee.
  const assigned = await call(USER.east, 'POST', '/tasks', { title: '期限切れの割当タスク', kind: 'todo', assigneeId: USER.aoki, dueDate: yesterday });
  assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
  // A handover event queued directly (the org API is exercised in org.test.ts) notifies its target.
  await db.write((q) => q("insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload) values ($1,'org.handover','user',$2,$3::jsonb)", [TENANT, USER.saegusa, JSON.stringify({ toUserId: USER.hayase, counts: { deals: 2, accounts: 1, tasks: 0 } })]));
  await dispatchOutbox(db.app!);
  const aokiAfter = await get(USER.aoki, '/notifications');
  const assignment = aokiAfter.items.find((n: any) => n.kind === 'task_assigned' && n.link_id === assigned.body.id);
  assert.ok(assignment); assert.match(assignment.title, /割り当てられました/); assert.match(assignment.body, /白石 悠/);
  const overdue = aokiAfter.items.find((n: any) => n.kind === 'task_due' && n.link_id === assigned.body.id);
  assert.ok(overdue); assert.match(overdue.title, /期限を過ぎた/);
  const handover = await get(USER.hayase, '/notifications');
  const hnote = handover.items.find((n: any) => n.kind === 'handover');
  assert.ok(hnote); assert.match(hnote.body, /商談 2件/); assert.match(hnote.body, /取引先 1件/);
});

test('failed outbox handlers roll back their partial work, record last_error, and retry after backoff', async () => {
  const id = (await db.write((q) => q("insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload) values ($1,'quote.approval_requested','quote',$2,$3::jsonb) returning id", [TENANT, 'not-a-uuid', JSON.stringify({ approvalId: 'not-a-uuid' })]))).rows[0].id;
  const first = await dispatchOutbox(db.app!);
  assert.ok(first.failed >= 1);
  const failed = (await rows('select processed_at, attempts, last_error, next_attempt_at from rock.outbox_event where id = $1', [id]))[0];
  assert.equal(failed.processed_at, null); assert.equal(failed.attempts, 1); assert.ok(failed.last_error); assert.ok(failed.next_attempt_at && new Date(failed.next_attempt_at).getTime() > Date.now());
  const second = await dispatchOutbox(db.app!);
  assert.equal(second.failed, 0, 'not retried before backoff');
  assert.equal((await rows('select attempts from rock.outbox_event where id = $1', [id]))[0].attempts, 1);
  // A harmless payload now succeeds after the backoff window.
  const validApproval = (await rows('select id::text as id from rock.quote_approval limit 1'))[0].id;
  await db.write((q) => q("update rock.outbox_event set next_attempt_at = now() - interval '1 minute', payload = jsonb_build_object('approvalId', $2::text) where id = $1", [id, validApproval]));
  await dispatchOutbox(db.app!);
  const done = (await rows('select processed_at, attempts, last_error from rock.outbox_event where id = $1', [id]))[0];
  assert.ok(done.processed_at); assert.equal(done.attempts, 2); assert.equal(done.last_error, null);
});
