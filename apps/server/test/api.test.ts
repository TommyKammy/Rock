import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { openDb } from '@rock/db';

process.env.ROCK_DB = 'rock_mvp_test';
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup('rock_mvp_test', true); db = openDb('rock_mvp_test'); app = createApp(db); });
after(() => db.close());

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const owners = (ds: any[]) => new Set(ds.map((d) => d.owner_id));
const sum = (xs: any[], f: (x: any) => number) => xs.reduce((a, x) => a + f(x), 0);

test('who sees what: own deals, the roles below, and nothing sideways or upwards', async () => {
  assert.deepEqual(owners(await get(USER.aoki, '/deals')), new Set([USER.aoki]));
  assert.deepEqual(owners(await get(USER.east, '/deals')), new Set([USER.aoki, USER.fujino, USER.manabe]));
  assert.deepEqual(owners(await get(USER.west, '/deals')), new Set([USER.koyanagi, USER.hayase, USER.saegusa]));
  assert.equal(owners(await get(USER.director, '/deals')).size, 6);
  assert.equal((await call(null, 'GET', '/deals')).status, 401);
  assert.equal((await call('00000000-0000-4000-8000-000000000000', 'GET', '/deals')).status, 401);
});

test('list, overview, member table and account totals agree for every user', async () => {
  for (const u of Object.values(USER)) {
    const open = (await get(u, '/deals')).filter((d: any) => d.is_open);
    const o = await get(u, '/overview'); const accounts = await get(u, '/accounts');
    const amount = sum(open, (d) => d.amount);
    assert.deepEqual([o.kpi.open_count, o.kpi.open_amount], [open.length, amount]);
    assert.deepEqual([sum(o.stages, (s) => s.count), sum(o.stages, (s) => s.amount)], [open.length, amount]);
    assert.deepEqual([sum(o.members, (s) => s.count), sum(o.members, (s) => s.amount)], [open.length, amount]);
    assert.deepEqual([sum(accounts, (a) => a.open_count), sum(accounts, (a) => a.open_amount)], [open.length, amount]);
    const stalled = open.filter((d: any) => d.is_stalled).length;
    assert.deepEqual([o.kpi.stalled_count, sum(o.members, (s) => s.stalled_count), sum(accounts, (a) => a.stalled_count)], [stalled, stalled, stalled]);
    assert.ok(o.attention.every((d: any) => open.some((x: any) => x.id === d.id)));
    const seen = new Set((await get(u, '/deals')).map((d: any) => d.id));
    assert.ok(o.moves.every((m: any) => seen.has(m.deal_id)));
  }
});

test('an invisible deal looks exactly like a missing one, for reads and writes', async () => {
  const theirs = (await get(USER.fujino, '/deals'))[0];
  const missing = '11111111-1111-4111-8111-111111111111';
  for (const [m, suffix, body] of [['GET', '', undefined], ['PATCH', '', { version: 1, stage: 'won' }], ['POST', '/notes', { kind: 'note', body: 'x' }]] as const) {
    const a = await call(USER.aoki, m, `/deals/${theirs.id}${suffix}`, body); const b = await call(USER.aoki, m, `/deals/${missing}${suffix}`, body);
    assert.equal(a.status, 404);
    assert.deepEqual({ status: a.status, error: a.body.error, code: a.body.code }, { status: b.status, error: b.body.error, code: b.body.code });
    assert.match(String(a.body.errorId), /^err_[0-9a-f]{16}$/);
    assert.match(String(b.body.errorId), /^err_[0-9a-f]{16}$/);
  }
  assert.equal((await get(USER.fujino, `/deals/${theirs.id}`)).version, theirs.version);
  assert.equal((await call(USER.aoki, 'GET', '/deals/not-an-id')).status, 404);
});

test('a stage move is recorded once; a stale screen gets 409 and changes nothing', async () => {
  const d = (await get(USER.aoki, '/deals')).find((x: any) => x.stage === 'contact');
  const moved = await call(USER.aoki, 'PATCH', `/deals/${d.id}`, { version: d.version, stage: 'discovery' });
  assert.equal(moved.status, 200); assert.equal(moved.body.stage, 'discovery'); assert.equal(moved.body.version, d.version + 1);
  assert.deepEqual([moved.body.events[0].kind, moved.body.events[0].old_value, moved.body.events[0].new_value], ['stage', 'contact', 'discovery']);
  assert.equal((await call(USER.aoki, 'PATCH', `/deals/${d.id}`, { version: d.version, stage: 'won' })).status, 409);
  const both = await Promise.all([1, 2].map(() => call(USER.east, 'PATCH', `/deals/${d.id}`, { version: moved.body.version, amount: 1_230_000 })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const now = await get(USER.aoki, `/deals/${d.id}`);
  assert.equal(now.stage, 'discovery'); assert.equal(now.events.filter((e: any) => e.kind === 'amount').length, 1);
  const same = await call(USER.aoki, 'PATCH', `/deals/${d.id}`, { version: now.version, stage: 'discovery' });
  assert.deepEqual([same.status, same.body.version, same.body.events.length], [200, now.version, now.events.length]);
});

test('a note clears "stalled" and the manager sees it at once', async () => {
  const before = await get(USER.east, '/overview');
  const d = before.attention.find((x: any) => x.is_stalled); assert.ok(d);
  assert.ok(d.quiet_days >= 14);
  const r = await call(d.owner_id, 'POST', `/deals/${d.id}/notes`, { kind: 'call', body: '来週の面談を設定した。' });
  assert.equal(r.status, 201); assert.equal(r.body.is_stalled, false); assert.equal(r.body.version, d.version);
  assert.equal((await get(USER.east, '/overview')).kpi.stalled_count, before.kpi.stalled_count - 1);
});

test('handing a deal over: only within the caller\'s team, and the old owner loses it', async () => {
  const d = (await get(USER.fujino, '/deals'))[0];
  assert.equal((await call(USER.fujino, 'PATCH', `/deals/${d.id}`, { version: d.version, ownerId: USER.aoki })).status, 422);
  assert.equal((await call(USER.east, 'PATCH', `/deals/${d.id}`, { version: d.version, ownerId: USER.hayase })).status, 422);
  const r = await call(USER.east, 'PATCH', `/deals/${d.id}`, { version: d.version, ownerId: USER.aoki });
  assert.equal(r.status, 200); assert.deepEqual([r.body.events[0].old_value, r.body.events[0].new_value], ['藤野 澪', '青木 陽']);
  assert.equal((await call(USER.fujino, 'GET', `/deals/${d.id}`)).status, 404);
  assert.equal((await call(USER.aoki, 'GET', `/deals/${d.id}`)).status, 200);
});

test('creating accounts and deals, and refusing bad input', async () => {
  const a = await call(USER.aoki, 'POST', '/accounts', { name: 'テスト商会', industry: '卸売' }); assert.equal(a.status, 201);
  const good = { name: '初回導入', accountId: a.body.id, amount: 500_000, closeDate: '2027-02-28', nextStep: '' };
  const d = await call(USER.aoki, 'POST', '/deals', good);
  assert.equal(d.status, 201); assert.deepEqual([d.body.stage, d.body.owner_id, d.body.close_date], ['contact', USER.aoki, '2027-02-28']);
  for (const x of [{ name: ' ' }, { amount: -1 }, { amount: 1.5 }, { amount: '5' }, { closeDate: '2027-02-30' }, { closeDate: '' }, { stage: 'x' }, { accountId: 'x' },
    { accountId: '11111111-1111-4111-8111-111111111111' }, { ownerId: USER.fujino }, { tenant_id: 'x' }]) {
    assert.equal((await call(USER.aoki, 'POST', '/deals', { ...good, ...x })).status, 422, JSON.stringify(x));
  }
  assert.equal((await call(USER.aoki, 'POST', `/deals/${d.body.id}/notes`, { kind: 'note', body: '  ' })).status, 422);
  const acc = (await get(USER.fujino, '/accounts')).find((x: any) => x.id === a.body.id);
  assert.deepEqual([acc.can_edit, acc.open_count], [false, 0]); // the name is shared, the deal on it is not
  assert.equal((await call(USER.fujino, 'PATCH', `/accounts/${a.body.id}`, { version: 1, name: 'x' })).status, 403);
  assert.equal((await call(USER.east, 'PATCH', `/accounts/${a.body.id}`, { version: 1, name: 'テスト商会 本社' })).status, 200);
});
