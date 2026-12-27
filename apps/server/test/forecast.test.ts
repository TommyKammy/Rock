import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';

const DB_NAME = 'rock_mvp_test_forecast';
process.env.ROCK_DB = DB_NAME;
let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB_NAME, true);
  db = openDb(DB_NAME);
  app = createApp(db);
});
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  return { status: r.status, body: await r.json() };
}

// ---- independent expectation: read all non-archived deals and visible_users, then calculate in JS (not via the forecast SQL).
const PROB: Record<string, number> = { contact: 10, discovery: 25, proposal: 50, negotiation: 75, won: 100, lost: 0 };
const OPEN = new Set(['contact', 'discovery', 'proposal', 'negotiation']);
const STAGE_ORDER = ['contact', 'discovery', 'proposal', 'negotiation'];
type DealRow = { id: string; owner_id: string; owner_name: string; account_id: string; stage: string; amount: number; close_date: string };
type Metrics = { count: number; amount: number; weighted_amount: number };

async function readDeals(): Promise<DealRow[]> {
  return (await db.read((q) => q(
    `select d.id, d.owner_id, u.name as owner_name, d.account_id, d.stage, d.amount, d.close_date
       from rock.deal d join rock.app_user u on u.id = d.owner_id
      where d.tenant_id = $1 and d.archived_at is null order by d.id`, [TENANT]))).rows as DealRow[];
}
async function visibleUsersFor(userId: string): Promise<string[]> {
  return (await db.read((q) => q('select user_id from rock.visible_users($1, $2)', [TENANT, userId]))).rows.map((r) => r.user_id as string);
}
async function visibleDealsFor(userId: string): Promise<DealRow[]> {
  const [deals, visible] = await Promise.all([readDeals(), visibleUsersFor(userId)]);
  const allowed = new Set(visible);
  return deals.filter((d) => allowed.has(d.owner_id));
}
function expectedForecast(deals: DealRow[]) {
  const open = deals.filter((d) => OPEN.has(d.stage));
  const weighted = (d: DealRow) => Math.round((d.amount * PROB[d.stage]) / 100);
  const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const months = new Map<string, Metrics>();
  const owners = new Map<string, Metrics & { owner_id: string; owner_name: string }>();
  const stages = new Map<string, Metrics & { stage: string; probability: number }>();
  for (const d of open) {
    const w = weighted(d);
    const period = d.close_date.slice(0, 7);
    const m = months.get(period) ?? { count: 0, amount: 0, weighted_amount: 0 };
    m.count += 1; m.amount += d.amount; m.weighted_amount += w; months.set(period, m);
    const o = owners.get(d.owner_id) ?? { owner_id: d.owner_id, owner_name: d.owner_name, count: 0, amount: 0, weighted_amount: 0 };
    o.count += 1; o.amount += d.amount; o.weighted_amount += w; owners.set(d.owner_id, o);
    const s = stages.get(d.stage) ?? { stage: d.stage, probability: PROB[d.stage], count: 0, amount: 0, weighted_amount: 0 };
    s.count += 1; s.amount += d.amount; s.weighted_amount += w; stages.set(d.stage, s);
  }
  return {
    probabilityByStage: { ...PROB },
    summary: { open_count: open.length, open_amount: total(open.map((d) => d.amount)), weighted_amount: total(open.map(weighted)) },
    byMonth: [...months.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([period, m]) => ({ period, ...m })),
    byOwner: [...owners.values()].sort((a, b) => a.owner_id.localeCompare(b.owner_id)),
    byStage: [...stages.values()].sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage)).map((s) => ({ stage: s.stage, count: s.count, amount: s.amount, probability: s.probability, weighted_amount: s.weighted_amount })),
  };
}

async function assertForecastMatches(userId: string) {
  const r = await call(userId, 'GET', '/forecast');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const e = expectedForecast(await visibleDealsFor(userId));
  assert.deepEqual(r.body.probabilityByStage, e.probabilityByStage);
  assert.deepEqual(r.body.summary, e.summary);
  assert.deepEqual(r.body.byMonth, e.byMonth, 'byMonth must be ascending and match independent calculation');
  const owners = [...r.body.byOwner].sort((a: any, b: any) => a.owner_id.localeCompare(b.owner_id));
  assert.deepEqual(owners, e.byOwner);
  assert.deepEqual(r.body.byStage, e.byStage, 'byStage must be open stages in pipeline order');
  assert.ok(r.body.byStage.every((s: any) => OPEN.has(s.stage)), 'closed stages must not appear in byStage');
  // The three breakdowns and the summary all come from the same visible open set.
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const add = (xs: any[], key: string) => sum(xs.map((x) => x[key]));
  for (const xs of [r.body.byMonth, r.body.byOwner, r.body.byStage]) {
    assert.equal(xs.length > 0 || e.summary.open_count === 0, true);
    assert.equal(add(xs, 'count'), e.summary.open_count);
    assert.equal(add(xs, 'amount'), e.summary.open_amount);
    assert.equal(add(xs, 'weighted_amount'), e.summary.weighted_amount);
  }
  return r.body;
}

// ---- tests
test('GET /forecast: unauthenticated is 401; all nine users match independently calculated visible deals', async () => {
  assert.equal((await call(null, 'GET', '/forecast')).status, 401);
  assert.equal((await call(null, 'GET', '/forecast/snapshots')).status, 401);
  for (const userId of Object.values(USER)) await assertForecastMatches(userId);
});

test('rep / manager / director see different visible scopes', async () => {
  const rep = await assertForecastMatches(USER.aoki);
  const mgr = await assertForecastMatches(USER.east);
  const west = await assertForecastMatches(USER.west);
  const dir = await assertForecastMatches(USER.director);
  assert.deepEqual(rep.byOwner.map((o: any) => o.owner_id), [USER.aoki]);
  assert.ok(mgr.summary.open_count > rep.summary.open_count);
  assert.ok(dir.summary.open_count > mgr.summary.open_count);
  const eastOwners = new Set(mgr.byOwner.map((o: any) => o.owner_id));
  for (const id of [USER.aoki, USER.fujino, USER.manabe]) assert.ok(eastOwners.has(id), `${id} should be in east manager scope`);
  for (const id of [USER.koyanagi, USER.hayase, USER.saegusa, USER.west]) assert.equal(eastOwners.has(id), false);
  const westOwners = new Set(west.byOwner.map((o: any) => o.owner_id));
  for (const id of [USER.koyanagi, USER.hayase, USER.saegusa]) assert.ok(westOwners.has(id));
  for (const id of [USER.aoki, USER.fujino, USER.manabe, USER.east]) assert.equal(westOwners.has(id), false);
  const dirOwners = new Set(dir.byOwner.map((o: any) => o.owner_id));
  for (const id of [USER.aoki, USER.fujino, USER.manabe, USER.koyanagi, USER.hayase, USER.saegusa]) assert.ok(dirOwners.has(id));
  // weighted is not just the raw amount
  assert.notEqual(dir.summary.weighted_amount, dir.summary.open_amount);
});

type InjectedDeal = { id: string; deal_id: string; owner_id: string; account_id: string; close_date: string; stage: string; amount: number; weighted: number; archived: boolean };
let injected: InjectedDeal[] = [];

test('weighted uses Math.round per deal; won/lost/archived deals are excluded from live aggregates', async () => {
  const before = (await call(USER.aoki, 'GET', '/forecast')).body;
  const accountId = (await db.read((q) => q('select id from rock.account where tenant_id = $1 and archived_at is null order by id limit 1', [TENANT]))).rows[0].id as string;
  const specs = [
    { stage: 'contact', amount: 12345, offset: 400, archived: false },   // 1234.5 -> 1235
    { stage: 'discovery', amount: 999, offset: 40, archived: false },  // 249.75 -> 250
    { stage: 'proposal', amount: 101, offset: 100, archived: false },  // 50.5 -> 51
    { stage: 'negotiation', amount: 199, offset: 70, archived: false }, // 149.25 -> 149
    { stage: 'contact', amount: 5, offset: 10, archived: false },      // 0.5 -> 1
    { stage: 'contact', amount: 15, offset: 11, archived: false },     // 1.5 -> 2
    { stage: 'won', amount: 50000, offset: -5, archived: false },
    { stage: 'lost', amount: 70000, offset: -6, archived: false },
    { stage: 'contact', amount: 80000, offset: 50, archived: true },
  ];
  injected = await db.write(async (q) => {
    const out: InjectedDeal[] = [];
    for (const [i, s] of specs.entries()) {
      const row = (await q(
        `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, owner_id, archived_at)
         values ($1, $2, $3, $4, $5, current_date + $6::int, $7, case when $8::boolean then now() else null end)
         returning id, close_date, owner_id, account_id`, [TENANT, accountId, `予測検証用商談 ${i + 1}`, s.stage, s.amount, s.offset, USER.aoki, s.archived])).rows[0];
      out.push({ id: row.id, deal_id: row.id, owner_id: row.owner_id, account_id: row.account_id, close_date: row.close_date, stage: s.stage, amount: s.amount, weighted: Math.round((s.amount * PROB[s.stage]) / 100), archived: s.archived });
    }
    return out;
  });
  const openInjected = injected.filter((d) => !d.archived && OPEN.has(d.stage));
  assert.deepEqual(openInjected.map((d) => d.weighted), [1235, 250, 51, 149, 1, 2]);
  const after = await assertForecastMatches(USER.aoki);
  assert.equal(after.summary.open_count, before.summary.open_count + 6, 'only the six open, non-archived injected deals are added');
  assert.equal(after.summary.open_amount, before.summary.open_amount + openInjected.reduce((a, d) => a + d.amount, 0));
  assert.equal(after.summary.weighted_amount, before.summary.weighted_amount + openInjected.reduce((a, d) => a + d.weighted, 0));
  // All other users also agree with their independent visible expectations after the insertion.
  for (const userId of Object.values(USER)) await assertForecastMatches(userId);
  // The injected rounding deals appear under their close months.
  const aokiRows = after.byMonth as any[];
  for (const d of openInjected) assert.ok(aokiRows.some((m) => m.period === d.close_date.slice(0, 7)));
});

test('snapshot capture: rep is refused with 403 and the denial is audited separately', async () => {
  const count = async (sql: string) => (await db.read((q) => q(sql))).rows[0].n as number;
  const snapsBefore = await count('select count(*)::int as n from rock.forecast_snapshot');
  const outboxBefore = await count("select count(*)::int as n from rock.outbox_event where event_type = 'forecast.snapshot.captured'");
  const denied = await call(USER.aoki, 'POST', '/forecast/snapshots', { label: '担当者の予測' });
  assert.equal(denied.status, 403);
  assert.ok(denied.body.error);
  assert.equal(await count('select count(*)::int as n from rock.forecast_snapshot'), snapsBefore);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'forecast.snapshot.captured'"), outboxBefore);
  const audits = (await db.read((q) => q("select actor_id, action, object_type, outcome, detail from rock.audit_event where action = 'forecast.snapshot' and outcome = 'denied' order by id desc"))).rows;
  assert.equal(audits.length, 1);
  assert.deepEqual([audits[0].actor_id, audits[0].outcome, audits[0].action, audits[0].object_type], [USER.aoki, 'denied', 'forecast.snapshot', 'forecast_snapshot']);
  assert.equal(audits[0].detail.reason, 'NO_GRANT');
  // A rep cannot create snapshots without a body either.
  assert.equal((await call(USER.fujino, 'POST', '/forecast/snapshots')).status, 403);
});

let eastSnapshot: any;
let emptyLabelSnapshot: any;
let directorSnapshot: any;

test('label validation rejects malformed/oversized input with 422 and no side effects', async () => {
  const count = async () => (await db.read((q) => q('select count(*)::int as n from rock.forecast_snapshot'))).rows[0].n as number;
  const before = await count();
  for (const body of [{ label: 'あ'.repeat(101) }, { label: 123 }, { label: ['x'] }, { label: 'ok', extra: true }, []]) {
    const r = await call(USER.east, 'POST', '/forecast/snapshots', body);
    assert.equal(r.status, 422, JSON.stringify(body));
  }
  const malformed = await call(USER.east, 'POST', '/forecast/snapshots', '{bad');
  assert.equal(malformed.status, 400);
  assert.equal(await count(), before);
});

test('manager captures a snapshot of visible open deals; rows, audit and outbox are committed together', async () => {
  const eastDeals = await visibleDealsFor(USER.east);
  const expected = expectedForecast(eastDeals);
  const openExpected = eastDeals.filter((d) => OPEN.has(d.stage)).sort((a, b) => a.id.localeCompare(b.id));
  const res = await call(USER.east, 'POST', '/forecast/snapshots', { label: '東日本 週次予測' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.deepEqual(Object.keys(res.body).sort(), ['captured_at', 'id', 'label', 'row_count', 'total_amount', 'weighted_amount']);
  assert.equal(res.body.label, '東日本 週次予測');
  assert.equal(res.body.row_count, expected.summary.open_count);
  assert.equal(res.body.total_amount, expected.summary.open_amount);
  assert.equal(res.body.weighted_amount, expected.summary.weighted_amount);
  assert.ok(Number.isFinite(Date.parse(res.body.captured_at)));
  eastSnapshot = res.body;

  // Header table stores no totals; snapshot rows freeze probability, weighted_amount and period.
  const cols = (await db.read((q) => q("select column_name from information_schema.columns where table_schema = 'rock' and table_name = 'forecast_snapshot'"))).rows.map((r) => r.column_name as string);
  for (const forbidden of ['total_amount', 'weighted_amount', 'row_count', 'open_amount']) assert.equal(cols.includes(forbidden), false);
  const header = (await db.read((q) => q('select id, tenant_id, captured_by, label, captured_at from rock.forecast_snapshot where id = $1', [eastSnapshot.id]))).rows[0];
  assert.deepEqual([header.id, header.tenant_id, header.captured_by, header.label], [eastSnapshot.id, TENANT, USER.east, '東日本 週次予測']);
  assert.equal(new Date(header.captured_at).getTime(), Date.parse(eastSnapshot.captured_at));
  const rows = (await db.read((q) => q('select * from rock.forecast_snapshot_row where snapshot_id = $1 order by deal_id', [eastSnapshot.id]))).rows;
  assert.equal(rows.length, expected.summary.open_count);
  assert.deepEqual(rows.map((r) => r.deal_id), openExpected.map((d) => d.id));
  for (const [i, row] of rows.entries()) {
    const d = openExpected[i];
    assert.equal(row.tenant_id, TENANT);
    assert.equal(row.account_id, d.account_id);
    assert.equal(row.owner_id, d.owner_id);
    assert.equal(row.owner_name, d.owner_name);
    assert.equal(row.stage, d.stage);
    assert.equal(row.amount, d.amount);
    assert.equal(row.probability, PROB[d.stage]);
    assert.equal(row.weighted_amount, Math.round((d.amount * PROB[d.stage]) / 100));
    assert.equal(row.close_date, d.close_date);
    assert.equal(row.period, d.close_date.slice(0, 7));
  }
  // The rounding-sensitive injected deals are stored with exact Math.round results.
  for (const d of injected.filter((x) => !x.archived && OPEN.has(x.stage))) {
    const row = rows.find((r) => r.deal_id === d.id);
    assert.ok(row, `rounding deal ${d.amount} must be captured for the east manager`);
    assert.equal(row.weighted_amount, d.weighted);
    assert.equal(row.probability, PROB[d.stage]);
  }
  // Closed and archived injected deals were not captured.
  for (const d of injected.filter((x) => x.archived || !OPEN.has(x.stage))) assert.equal(rows.some((r) => r.deal_id === d.id), false);

  // Success audit: same transaction, ids/counts only, no amounts.
  const audits = (await db.read((q) => q("select actor_id, action, object_type, object_id, outcome, detail from rock.audit_event where action = 'forecast.snapshot' and outcome = 'success' and object_id = $1", [eastSnapshot.id]))).rows;
  assert.equal(audits.length, 1);
  assert.deepEqual([audits[0].actor_id, audits[0].object_type, audits[0].outcome], [USER.east, 'forecast_snapshot', 'success']);
  assert.deepEqual(audits[0].detail, { snapshotId: eastSnapshot.id, rowCount: expected.summary.open_count });
  assert.equal(JSON.stringify(audits[0].detail).includes(String(expected.summary.open_amount)), false);
  // Outbox event with the specified type, linked to the snapshot, without monetary values.
  const events = (await db.read((q) => q("select aggregate_type, aggregate_id, payload from rock.outbox_event where event_type = 'forecast.snapshot.captured' and aggregate_id = $1", [eastSnapshot.id]))).rows;
  assert.equal(events.length, 1);
  assert.equal(events[0].aggregate_type, 'forecast_snapshot');
  assert.deepEqual(events[0].payload, { snapshotId: eastSnapshot.id, rowCount: expected.summary.open_count });
  assert.deepEqual(Object.keys(events[0].payload).sort(), ['rowCount', 'snapshotId']);
});

test('label is optional (omitted body = empty label) and manager/admin only snapshots have separate captures', async () => {
  const empty = await call(USER.east, 'POST', '/forecast/snapshots');
  assert.equal(empty.status, 201, JSON.stringify(empty.body));
  assert.equal(empty.body.label, '');
  emptyLabelSnapshot = empty.body;
  assert.equal(empty.body.row_count, eastSnapshot.row_count);
  assert.equal(empty.body.total_amount, eastSnapshot.total_amount);

  const allVisible = await visibleDealsFor(USER.director);
  const expected = expectedForecast(allVisible);
  const totalOpen = (await readDeals()).filter((d) => OPEN.has(d.stage)).length;
  const dir = await call(USER.director, 'POST', '/forecast/snapshots', { label: '  全社週次  ' });
  assert.equal(dir.status, 201, JSON.stringify(dir.body));
  assert.equal(dir.body.label, '全社週次');
  assert.equal(dir.body.row_count, totalOpen);
  assert.equal(dir.body.row_count, expected.summary.open_count);
  assert.equal(dir.body.total_amount, expected.summary.open_amount);
  assert.equal(dir.body.weighted_amount, expected.summary.weighted_amount);
  assert.ok(dir.body.row_count > eastSnapshot.row_count);
  directorSnapshot = dir.body;
  const rows = (await db.read((q) => q('select deal_id, owner_id, weighted_amount from rock.forecast_snapshot_row where snapshot_id = $1', [directorSnapshot.id]))).rows;
  assert.equal(rows.length, totalOpen);
  for (const d of injected.filter((x) => x.archived || !OPEN.has(x.stage))) assert.equal(rows.some((r) => r.deal_id === d.id), false);
});

test('snapshot reads only expose currently visible rows; zero-visible snapshots are absent and 404 identical to missing', async () => {
  const userIds = Object.values(USER);
  const userName = async (id: string) => (await db.read((q) => q('select name from rock.app_user where id = $1 and tenant_id = $2', [id, TENANT]))).rows[0].name as string;
  const directorName = await userName(USER.director);
  const eastName = await userName(USER.east);
  const aokiName = await userName(USER.aoki);

  // Director sees every captured row and the full header.
  const dirDetail = await call(USER.director, 'GET', `/forecast/snapshots/${directorSnapshot.id}`);
  assert.equal(dirDetail.status, 200);
  assert.deepEqual(Object.keys(dirDetail.body).sort(), ['captured_at', 'captured_by_name', 'id', 'label', 'row_count', 'rows', 'total_amount', 'weighted_amount']);
  assert.equal(dirDetail.body.id, directorSnapshot.id);
  assert.equal(dirDetail.body.captured_by_name, directorName);
  assert.equal(dirDetail.body.label, '全社週次');
  assert.equal(dirDetail.body.row_count, directorSnapshot.row_count);
  assert.equal(dirDetail.body.total_amount, directorSnapshot.total_amount);
  assert.equal(dirDetail.body.weighted_amount, directorSnapshot.weighted_amount);
  assert.equal(dirDetail.body.rows.length, directorSnapshot.row_count);
  const rowKeys = ['account_name', 'amount', 'close_date', 'deal_id', 'owner_id', 'owner_name', 'period', 'probability', 'stage', 'weighted_amount'];
  const currentAccounts = new Map((await db.read((q) => q('select id, name from rock.account where tenant_id = $1', [TENANT]))).rows.map((r) => [r.id, r.name] as [string, string]));
  const dirRows = (await db.read((q) => q('select deal_id, account_id, owner_id, owner_name, stage, amount, probability, weighted_amount, close_date, period from rock.forecast_snapshot_row where snapshot_id = $1', [directorSnapshot.id]))).rows;
  const dirByDeal = new Map(dirRows.map((r) => [r.deal_id, r]));
  for (const row of dirDetail.body.rows) {
    assert.deepEqual(Object.keys(row).sort(), rowKeys);
    const stored = dirByDeal.get(row.deal_id);
    assert.ok(stored);
    assert.equal(row.account_name, currentAccounts.get(stored.account_id));
    assert.equal(row.owner_id, stored.owner_id);
    assert.equal(row.owner_name, stored.owner_name);
    assert.equal(row.stage, stored.stage);
    assert.equal(row.amount, stored.amount);
    assert.equal(row.probability, stored.probability);
    assert.equal(row.weighted_amount, stored.weighted_amount);
    assert.equal(row.close_date, stored.close_date);
    assert.equal(row.period, stored.period);
  }

  // Rep aoki reading the director's company-wide snapshot sees only aoki's visible rows and totals.
  const aokiVisible = new Set(await visibleUsersFor(USER.aoki));
  const aokiExpected = expectedForecast(await visibleDealsFor(USER.aoki));
  const aokiDetail = await call(USER.aoki, 'GET', `/forecast/snapshots/${directorSnapshot.id}`);
  assert.equal(aokiDetail.status, 200);
  assert.equal(aokiDetail.body.id, directorSnapshot.id);
  assert.equal(aokiDetail.body.captured_by_name, directorName);
  assert.equal(aokiDetail.body.row_count, aokiExpected.summary.open_count);
  assert.equal(aokiDetail.body.total_amount, aokiExpected.summary.open_amount);
  assert.equal(aokiDetail.body.weighted_amount, aokiExpected.summary.weighted_amount);
  assert.equal(aokiDetail.body.rows.length, aokiExpected.summary.open_count);
  assert.ok(aokiDetail.body.rows.every((r: any) => aokiVisible.has(r.owner_id)));
  assert.ok(aokiDetail.body.rows.every((r: any) => r.owner_id === USER.aoki));
  assert.ok(aokiDetail.body.total_amount < directorSnapshot.total_amount, 'rep must not receive the company-wide total');
  assert.ok(aokiDetail.body.weighted_amount < directorSnapshot.weighted_amount);
  const hiddenOwners = new Set(userIds.filter((id) => id !== USER.aoki));
  const otherDealIds = new Set(dirRows.filter((r) => hiddenOwners.has(r.owner_id)).map((r) => r.deal_id));
  assert.ok(otherDealIds.size > 0);
  assert.equal(aokiDetail.body.rows.some((r: any) => otherDealIds.has(r.deal_id)), false);
  assert.equal(JSON.stringify(aokiDetail.body).includes('tenant_id'), false);
  assert.equal(JSON.stringify(aokiDetail.body).includes('snapshot_id'), false);

  // List items are computed per caller from visible rows; names and ordering are returned.
  const aokiList = await call(USER.aoki, 'GET', '/forecast/snapshots');
  assert.equal(aokiList.status, 200);
  const aokiItem = aokiList.body.find((x: any) => x.id === directorSnapshot.id);
  assert.ok(aokiItem);
  assert.deepEqual(Object.keys(aokiItem).sort(), ['captured_at', 'captured_by_name', 'id', 'label', 'row_count', 'total_amount', 'weighted_amount']);
  assert.equal(aokiItem.captured_by_name, directorName);
  assert.equal(aokiItem.row_count, aokiExpected.summary.open_count);
  assert.equal(aokiItem.total_amount, aokiExpected.summary.open_amount);
  assert.equal(aokiItem.weighted_amount, aokiExpected.summary.weighted_amount);
  assert.ok(aokiList.body.some((x: any) => x.id === eastSnapshot.id), 'aoki is visible to east, so east snapshot includes aoki rows');

  // Director's list is newest first and contains all captured snapshots.
  const dirList = await call(USER.director, 'GET', '/forecast/snapshots');
  assert.equal(dirList.status, 200);
  for (const id of [eastSnapshot.id, emptyLabelSnapshot.id, directorSnapshot.id]) assert.ok(dirList.body.some((x: any) => x.id === id));
  for (let i = 1; i < dirList.body.length; i++) assert.ok(Date.parse(dirList.body[i - 1].captured_at) >= Date.parse(dirList.body[i].captured_at), 'newest first');
  const eastItem = dirList.body.find((x: any) => x.id === eastSnapshot.id);
  assert.equal(eastItem.captured_by_name, eastName);
  assert.equal(eastItem.row_count, eastSnapshot.row_count);
  assert.equal(eastItem.total_amount, eastSnapshot.total_amount);
  assert.equal(eastItem.weighted_amount, eastSnapshot.weighted_amount);

  // The east manager's snapshots have no row visible to west, so they must be hidden from west entirely.
  const eastSnapshotOwners = new Set((await db.read((q) => q('select distinct owner_id from rock.forecast_snapshot_row where snapshot_id = $1', [eastSnapshot.id]))).rows.map((r) => r.owner_id as string));
  const westVisible = new Set(await visibleUsersFor(USER.west));
  assert.equal([...eastSnapshotOwners].some((o) => westVisible.has(o)), false);
  const westList = await call(USER.west, 'GET', '/forecast/snapshots');
  assert.equal(westList.status, 200);
  assert.equal(westList.body.some((x: any) => x.id === eastSnapshot.id || x.id === emptyLabelSnapshot.id), false);
  const hiddenDetail = await call(USER.west, 'GET', `/forecast/snapshots/${eastSnapshot.id}`);
  const missingDetail = await call(USER.west, 'GET', `/forecast/snapshots/${randomUUID()}`);
  const invalidDetail = await call(USER.west, 'GET', '/forecast/snapshots/not-a-uuid');
  assert.equal(hiddenDetail.status, 404);
  assert.deepEqual({ status: hiddenDetail.status, error: hiddenDetail.body.error, code: hiddenDetail.body.code }, { status: missingDetail.status, error: missingDetail.body.error, code: missingDetail.body.code });
  assert.deepEqual({ status: invalidDetail.status, error: invalidDetail.body.error, code: invalidDetail.body.code }, { status: missingDetail.status, error: missingDetail.body.error, code: missingDetail.body.code });
  assert.deepEqual(Object.keys(hiddenDetail.body).sort(), ['code', 'error', 'errorId']);
  assert.match(String(hiddenDetail.body.errorId), /^err_[0-9a-f]{16}$/);
  // West still sees the west team's slice of the director's company-wide snapshot, not others' rows.
  const westExpected = expectedForecast(await visibleDealsFor(USER.west));
  const westDetail = await call(USER.west, 'GET', `/forecast/snapshots/${directorSnapshot.id}`);
  assert.equal(westDetail.status, 200);
  assert.equal(westDetail.body.row_count, westExpected.summary.open_count);
  assert.equal(westDetail.body.total_amount, westExpected.summary.open_amount);
  assert.equal(westDetail.body.weighted_amount, westExpected.summary.weighted_amount);
  assert.ok(westDetail.body.rows.every((r: any) => westVisible.has(r.owner_id)));
  assert.ok(westDetail.body.total_amount < directorSnapshot.total_amount);
  assert.equal(westList.body.some((x: any) => x.id === directorSnapshot.id), true);
  const westItem = westList.body.find((x: any) => x.id === directorSnapshot.id);
  assert.equal(westItem.total_amount, westExpected.summary.open_amount);
  assert.equal(westItem.row_count, westExpected.summary.open_count);

  // East sees all rows of the east snapshot (captured from its own visible scope).
  const eastDetail = await call(USER.east, 'GET', `/forecast/snapshots/${eastSnapshot.id}`);
  assert.equal(eastDetail.status, 200);
  assert.equal(eastDetail.body.captured_by_name, eastName);
  assert.equal(eastDetail.body.row_count, eastSnapshot.row_count);
  assert.equal(eastDetail.body.total_amount, eastSnapshot.total_amount);
  assert.equal(eastDetail.body.rows.length, eastSnapshot.row_count);
  assert.ok(eastDetail.body.rows.every((r: any) => eastSnapshotOwners.has(r.owner_id)));
  assert.equal(eastDetail.body.captured_at, eastSnapshot.captured_at);

  // Current account names are joined at read time; a missing account yields null, never a stale or leaked name.
  const target = eastDetail.body.rows[0];
  await db.write((q) => q('update rock.forecast_snapshot_row set account_id = $2 where snapshot_id = $1 and deal_id = $3', [eastSnapshot.id, randomUUID(), target.deal_id]));
  const afterMissingAccount = await call(USER.east, 'GET', `/forecast/snapshots/${eastSnapshot.id}`);
  assert.equal(afterMissingAccount.status, 200);
  const changed = afterMissingAccount.body.rows.find((r: any) => r.deal_id === target.deal_id);
  assert.equal(changed.account_name, null);
  assert.equal(afterMissingAccount.body.total_amount, eastSnapshot.total_amount, 'account left join must not change totals');
  // Rep aoki cannot read east-only snapshot with zero... aoki is included, but aoki's label/captured_by still visible only own rows; checked above.
  assert.equal(aokiName, await userName(USER.aoki));
});
