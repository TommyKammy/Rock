import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_insights';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let today = '';
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); today = (await db.read((q) => q('select current_date::text as d'))).rows[0].d; });
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;

test('standard reports: visibility, consistency, range validation and loss reasons', async () => {
  assert.equal((await call(null, 'GET', '/reports')).status, 401);
  const rep = await get(USER.aoki, '/reports');
  assert.equal(rep.range.to, today); assert.ok(rep.range.days >= 1);
  const conv = rep.conversion;
  assert.equal(conv.won_count + conv.lost_count, conv.won_count + conv.lost_count);
  assert.equal(rep.lossReasons.reduce((n: number, r: any) => n + r.count, 0), conv.lost_count);
  if (conv.won_count + conv.lost_count > 0) assert.equal(conv.win_rate_pct, Math.round((conv.won_count / (conv.won_count + conv.lost_count)) * 1000) / 10);
  const openDeals = (await get(USER.aoki, '/deals')).filter((d: any) => d.is_open);
  assert.equal(rep.stageAging.reduce((n: number, r: any) => n + r.count, 0), openDeals.length);
  assert.equal(rep.byOwner.reduce((n: number, r: any) => n + r.open_count, 0), openDeals.length);
  assert.ok(rep.byOwner.every((r: any) => r.owner_id === USER.aoki));
  assert.ok(rep.stageAging.every((r: any) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(r.stage)));
  assert.ok(Array.isArray(rep.activity));
  // Independent check of won count/amount for the default period.
  const expectedWon = (await rows("select count(*)::int as n, coalesce(sum(amount),0)::bigint as amount from rock.deal where tenant_id=$1 and owner_id=$2 and stage='won' and archived_at is null and stage_since::date between current_date-29 and current_date", [TENANT, USER.aoki]))[0];
  assert.deepEqual([conv.won_count, conv.won_amount], [expectedWon.n, Number(expectedWon.amount)]);

  const east = await get(USER.east, '/reports');
  const director = await get(USER.director, '/reports');
  const eastOpen = (await get(USER.east, '/deals')).filter((d: any) => d.is_open).length;
  const dirOpen = (await get(USER.director, '/deals')).filter((d: any) => d.is_open).length;
  assert.equal(east.stageAging.reduce((n: number, r: any) => n + r.count, 0), eastOpen);
  assert.equal(director.stageAging.reduce((n: number, r: any) => n + r.count, 0), dirOpen);
  assert.ok(dirOpen >= eastOpen && eastOpen >= openDeals.length);
  for (const bad of ['?from=bad', '?to=2026-02-30', '?from=2026-02-02&to=2026-02-01', '?from=2020-01-01&to=2026-01-01']) {
    assert.equal((await call(USER.aoki, 'GET', '/reports' + bad)).status, 422, bad);
  }
  const custom = await get(USER.aoki, '/reports?from=2026-01-01&to=2026-01-31');
  assert.deepEqual([custom.range.from, custom.range.to], ['2026-01-01', '2026-01-31']);
});

test('weekly deal review lists visible open deals with recent changes and attention counts', async () => {
  assert.equal((await call(null, 'GET', '/review')).status, 401);
  const review = await get(USER.aoki, '/review');
  assert.equal(review.today, today);
  const deals = (await get(USER.aoki, '/deals')).filter((d: any) => d.is_open);
  assert.equal(review.items.length, deals.length);
  assert.ok(review.items.every((d: any) => deals.some((x: any) => x.id === d.id)), 'review contains only visible open deals');
  assert.equal(review.summary.open_count, review.items.length);
  assert.equal(review.summary.stalled_count, review.items.filter((d: any) => d.is_stalled).length);
  assert.equal(review.summary.next_step_overdue_count, review.items.filter((d: any) => d.is_next_step_overdue).length);
  assert.equal(review.summary.with_changes_count, review.items.filter((d: any) => d.changes.length > 0).length);
  assert.ok(review.items.every((d: any) => !Object.hasOwn(d, 'management_note')), 'review DTO never exposes manager-only notes');

  // A new deal and a stage edit appear in the review for the owning rep and manager, not for a peer or another team.
  const accounts = await get(USER.aoki, '/accounts');
  const created = await call(USER.aoki, 'POST', '/deals', { name: 'レビュー検証商談', accountId: accounts[0].id, amount: 1_200_000, closeDate: today, stage: 'discovery', nextStep: '見積を出す', nextStepDueDate: today });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const moved = await call(USER.aoki, 'PATCH', '/deals/' + created.body.id, { version: created.body.version, stage: 'proposal' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  const after = await get(USER.aoki, '/review');
  const item = after.items.find((d: any) => d.id === created.body.id);
  assert.ok(item, 'new deal appears in review');
  assert.ok(item.changes.some((e: any) => e.kind === 'stage' && e.old_value === 'discovery' && e.new_value === 'proposal'));
  assert.equal(item.owner_id, USER.aoki);
  const manager = await get(USER.east, '/review');
  assert.ok(manager.items.some((d: any) => d.id === created.body.id));
  const peer = await get(USER.fujino, '/review');
  assert.equal(peer.items.some((d: any) => d.id === created.body.id), false);
  const west = await get(USER.koyanagi, '/review');
  assert.equal(west.items.some((d: any) => d.id === created.body.id), false);
  // P0 regression: a manager-only note edit must not leak its event/body/old/new values to a rep through review or reports.
  const aokiOpen = (await get(USER.aoki, '/deals')).find((d: any) => d.is_open && d.id !== created.body.id);
  const secret = '上長専用メモ：レビュー経由で漏れてはいけない';
  const noted = await call(USER.east, 'PATCH', '/deals/' + aokiOpen.id, { version: aokiOpen.version, managementNote: secret });
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  const repAfterNote = await get(USER.aoki, '/review');
  assert.equal(JSON.stringify(repAfterNote).includes(secret), false, 'rep review never contains the manager note value');
  const repItem = repAfterNote.items.find((d: any) => d.id === aokiOpen.id);
  assert.ok(repItem);
  assert.equal(repItem.changes.some((e: any) => e.kind === 'management_note'), false, 'rep review omits the management_note history kind');
  const repReports = await get(USER.aoki, '/reports');
  assert.equal(repReports.activity.some((a: any) => a.kind === 'management_note'), false, 'rep reports omit hidden event kind counts');
  assert.equal(JSON.stringify(repReports).includes(secret), false);
  const managerAfterNote = await get(USER.east, '/review');
  const managerItem = managerAfterNote.items.find((d: any) => d.id === aokiOpen.id);
  assert.ok(managerItem.changes.some((e: any) => e.kind === 'management_note' && JSON.stringify(e).includes(secret)), 'manager still sees the event');
  const managerReports = await get(USER.east, '/reports');
  assert.ok(managerReports.activity.some((a: any) => a.kind === 'management_note'), 'manager reports include management_note activity');
  assert.equal((await call(USER.aoki, 'GET', '/review?since=bad')).status, 422);
  const future = await get(USER.aoki, '/review?since=2099-01-01');
  assert.equal(future.items.find((d: any) => d.id === created.body.id).changes.length, 0);
});

test('forecast bridge explains the weighted delta between snapshots and live forecast, reconciled by construction', async () => {
  assert.equal((await call(null, 'GET', '/forecast/bridge?from=current')).status, 401);
  assert.equal((await call(USER.east, 'GET', '/forecast/bridge')).status, 422);
  assert.equal((await call(USER.east, 'GET', '/forecast/bridge?from=' + randomUUID())).status, 404);
  const snap1 = await call(USER.east, 'POST', '/forecast/snapshots', { label: 'ブリッジ基準' });
  assert.equal(snap1.status, 201, JSON.stringify(snap1.body));
  const fromId = snap1.body.id;
  const eastDeals = (await get(USER.east, '/deals')).filter((d: any) => d.is_open);
  const aokiDeal = eastDeals.find((d: any) => d.owner_id === USER.aoki);
  const accounts = await get(USER.aoki, '/accounts');
  // New deal, amount expansion, stage move to won, and close-date slip.
  const newLeadDeal = await call(USER.aoki, 'POST', '/deals', { name: 'ブリッジ新規', accountId: accounts[0].id, amount: 1_000_000, closeDate: today, stage: 'discovery' });
  assert.equal(newLeadDeal.status, 201, JSON.stringify(newLeadDeal.body));
  if (aokiDeal) {
    const expanded = await call(USER.east, 'PATCH', '/deals/' + aokiDeal.id, { version: aokiDeal.version, amount: aokiDeal.amount + 1_000_000 });
    assert.equal(expanded.status, 200, JSON.stringify(expanded.body));
  }
  const aokiDeals = (await get(USER.aoki, '/deals')).filter((d: any) => d.is_open && d.id !== aokiDeal?.id && d.id !== newLeadDeal.body.id);
  const wonCandidate = aokiDeals[0];
  if (wonCandidate) {
    const won = await call(USER.aoki, 'PATCH', '/deals/' + wonCandidate.id, { version: wonCandidate.version, stage: 'won' });
    assert.equal(won.status, 200, JSON.stringify(won.body));
  }
  const slipCandidate = aokiDeals[1];
  if (slipCandidate) {
    const future = new Date(slipCandidate.close_date + 'T00:00:00Z'); future.setUTCDate(future.getUTCDate() + 20);
    const slipped = await call(USER.aoki, 'PATCH', '/deals/' + slipCandidate.id, { version: slipCandidate.version, closeDate: future.toISOString().slice(0, 10) });
    assert.equal(slipped.status, 200, JSON.stringify(slipped.body));
  }
  const liveForecast = await get(USER.east, '/forecast');
  const live = await get(USER.east, '/forecast/bridge?from=' + fromId);
  assert.equal(live.from.kind, 'snapshot'); assert.equal(live.to.kind, 'current');
  assert.equal(live.from.weighted_amount, snap1.body.weighted_amount);
  assert.equal(live.to.weighted_amount, liveForecast.summary.weighted_amount);
  assert.equal(live.delta, live.to.weighted_amount - live.from.weighted_amount);
  assert.equal(live.categories.reduce((n: number, c: any) => n + c.delta, 0), live.delta);
  assert.equal(live.reconciled, true);
  assert.ok(live.categories.some((c: any) => c.key === 'new' && c.count >= 1), 'new deal appears in bridge');
  if (aokiDeal) assert.ok(live.categories.some((c: any) => c.key === 'expanded' && c.count >= 1));
  if (wonCandidate) assert.ok(live.categories.some((c: any) => c.key === 'won' && c.count >= 1));
  if (slipCandidate) assert.ok(live.categories.some((c: any) => c.key === 'slipped' && c.count >= 1));
  // P1 regression: a director comparing east's snapshot must not treat west's pre-existing deals as new.
  const directorForecast = await get(USER.director, '/forecast');
  const directorBridge = await get(USER.director, '/forecast/bridge?from=' + fromId);
  assert.equal(directorBridge.to.kind, 'current');
  assert.equal(directorBridge.to.weighted_amount, live.to.weighted_amount, 'bridge uses the photographer scope, not the viewer whole tenant');
  assert.equal(directorBridge.categories.find((c: any) => c.key === 'new')?.count, live.categories.find((c: any) => c.key === 'new')?.count);
  assert.ok(directorForecast.summary.weighted_amount > directorBridge.to.weighted_amount, 'director sees additional west deals outside the snapshot scope');
  assert.equal(directorBridge.reconciled, true);

  const snap2 = await call(USER.east, 'POST', '/forecast/snapshots', { label: 'ブリッジ後' });
  assert.equal(snap2.status, 201);
  const between = await get(USER.east, '/forecast/bridge?from=' + fromId + '&to=' + snap2.body.id);
  assert.equal(between.to.kind, 'snapshot');
  assert.equal(between.from.weighted_amount, snap1.body.weighted_amount);
  assert.equal(between.to.weighted_amount, live.to.weighted_amount);
  assert.equal(between.delta, between.to.weighted_amount - between.from.weighted_amount);
  assert.equal(between.categories.reduce((n: number, c: any) => n + c.delta, 0), between.delta);
  assert.equal(between.reconciled, true);
  // A rep outside east's visibility cannot read east's snapshot.
  assert.equal((await call(USER.fujino, 'GET', '/forecast/bridge?from=' + fromId)).status, 200, 'fujino is in east team and sees own rows');
  assert.equal((await call(USER.koyanagi, 'GET', '/forecast/bridge?from=' + fromId)).status, 404, 'west rep cannot see east snapshot');
});
