import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { seed, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_stall';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });

async function call(user: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', 'x-rock-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const exec = (sql: string, params: unknown[] = []) => db.write((q) => q(sql, params));
async function oldDeal(name: string) {
  const accounts = (await call(USER.aoki, 'GET', '/accounts')).body;
  const created = await call(USER.aoki, 'POST', '/deals', { name, accountId: accounts[0].id, amount: 1_000_000, closeDate: '2027-03-31', nextStep: '初回連絡', stage: 'discovery' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  await exec("update rock.deal set created_at = now() - interval '20 days', touched_at = now() - interval '20 days', stage_since = now() - interval '20 days' where id = $1", [id]);
  const old = (await call(USER.aoki, 'GET', '/deals/' + id)).body;
  assert.equal(old.is_stalled, true);
  assert.equal(old.last_contact_at, null);
  return old;
}

test('stall starts from creation when there was never customer contact, and record edits never clear it', async () => {
  const deal = await oldDeal('停滞検証 管理編集');
  assert.equal(deal.quiet_days, 20);

  // Manager-only note edit: touched_at moves, but the deal stays stalled for both manager and rep.
  const noted = await call(USER.east, 'PATCH', '/deals/' + deal.id, { version: deal.version, managementNote: '上長メモのみ更新' });
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  assert.equal(noted.body.is_stalled, true);
  assert.equal(noted.body.last_contact_at, null);
  assert.equal((await call(USER.aoki, 'GET', '/deals/' + deal.id)).body.is_stalled, true);

  // Rep edits next step and pushes the forecast out: still no contact, still stalled.
  const edited = await call(USER.aoki, 'PATCH', '/deals/' + deal.id, { version: noted.body.version, nextStep: '来月に再連絡', closeDate: '2027-06-30' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.is_stalled, true);
  assert.equal(edited.body.last_contact_at, null);
  assert.equal(edited.body.quiet_days, 20);

  // Internal memo: shown in history but not a customer contact.
  const memo = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/notes', { kind: 'note', body: '社内メモ：まだ先方は動いていない' });
  assert.equal(memo.status, 201, JSON.stringify(memo.body));
  assert.equal(memo.body.is_stalled, true);
  assert.equal(memo.body.last_contact_at, null);
  assert.ok(memo.body.events.some((e: any) => e.kind === 'note'));

  // Stage move is a forecast edit too, not proof of contact.
  const moved = await call(USER.aoki, 'PATCH', '/deals/' + deal.id, { version: memo.body.version, stage: 'proposal' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal(moved.body.is_stalled, true);
  assert.equal(moved.body.last_contact_at, null);

  // A real call clears the stall and reports zero quiet days.
  const called = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/notes', { kind: 'call', body: '先方に電話。来月の打合せを合意' });
  assert.equal(called.status, 201, JSON.stringify(called.body));
  assert.equal(called.body.is_stalled, false);
  assert.equal(called.body.quiet_days, 0);
  assert.ok(called.body.last_contact_at && Date.now() - new Date(called.body.last_contact_at).getTime() < 60_000);
});

test('only call/meeting/email task completions count as contact; todo completion does not', async () => {
  const deal = await oldDeal('停滞検証 タスク');
  // Internal todo linked to the deal: history + touched_at only.
  const todo = (await call(USER.aoki, 'POST', '/tasks', { title: '社内資料を整える', kind: 'todo', priority: 'normal', dealId: deal.id })).body;
  assert.ok(todo.id, 'task created');
  const doneTodo = await call(USER.aoki, 'POST', '/tasks/' + todo.id + '/complete', { version: todo.version });
  assert.equal(doneTodo.status, 200, JSON.stringify(doneTodo.body));
  let after = (await call(USER.aoki, 'GET', '/deals/' + deal.id)).body;
  assert.equal(after.is_stalled, true);
  assert.equal(after.last_contact_at, null);
  assert.equal(after.version, deal.version, 'task completion does not bump the deal version');
  assert.ok(after.events.some((e: any) => e.kind === 'task'));

  // Customer meeting task: clears the stall without bumping the deal version.
  const meet = (await call(USER.aoki, 'POST', '/tasks', { title: '訪問して課題を確認', kind: 'meeting', priority: 'normal', dealId: deal.id })).body;
  assert.ok(meet.id, 'meeting task created');
  const doneMeet = await call(USER.aoki, 'POST', '/tasks/' + meet.id + '/complete', { version: meet.version });
  assert.equal(doneMeet.status, 200, JSON.stringify(doneMeet.body));
  after = (await call(USER.aoki, 'GET', '/deals/' + deal.id)).body;
  assert.equal(after.is_stalled, false);
  assert.equal(after.quiet_days, 0);
  assert.ok(after.last_contact_at && Date.now() - new Date(after.last_contact_at).getTime() < 60_000);
  assert.equal(after.version, deal.version);
  assert.ok(after.events.some((e: any) => e.kind === 'meeting'));

  // An old last contact (19 days ago) is still stalled, and a later internal note must not refresh it.
  await exec("update rock.deal set last_contact_at = now() - interval '19 days', touched_at = now() - interval '19 days' where id = $1", [deal.id]);
  const stale = (await call(USER.aoki, 'GET', '/deals/' + deal.id)).body;
  assert.equal(stale.is_stalled, true);
  assert.equal(stale.quiet_days, 19);
  const memo = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/notes', { kind: 'note', body: '社内フォローアップ' });
  assert.equal(memo.body.is_stalled, true);
  assert.equal(new Date(memo.body.last_contact_at).getTime(), new Date(stale.last_contact_at).getTime());
});
