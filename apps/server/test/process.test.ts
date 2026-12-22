import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_process';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let month = '';
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); month = (await db.read((q) => q("select to_char(current_date,'YYYY-MM') as m"))).rows[0].m; });
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];
const DEFAULT = { contact: 10, discovery: 25, proposal: 50, negotiation: 75 };

test('sales process defaults, permissions, validation, audit and outbox', async () => {
  assert.equal((await call(null, 'GET', '/sales-process')).status, 401);
  const d = await get(USER.aoki, '/sales-process');
  assert.deepEqual(d.probabilities, DEFAULT); assert.equal(d.stallDays, 14); assert.equal(d.updatedAt, null);
  assert.equal(d.actual.sample_size, d.actual.won_count + d.actual.lost_count);
  assert.deepEqual(d.actual.byStage.map((x: any) => x.stage), ['contact', 'discovery', 'proposal', 'negotiation']);
  assert.equal((await call(USER.aoki, 'PUT', '/sales-process', { probabilities: DEFAULT, stallDays: 14 })).status, 403);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action='sales_process.update' and outcome='denied'"))?.n, 1);
  const badBodies = [
    { probabilities: { ...DEFAULT, contact: -1 }, stallDays: 14 }, { probabilities: { ...DEFAULT, negotiation: 101 }, stallDays: 14 },
    { probabilities: { ...DEFAULT, proposal: 1.5 }, stallDays: 14 }, { probabilities: { contact: 10, discovery: 25, proposal: 50 }, stallDays: 14 },
    { probabilities: { ...DEFAULT, extra: 1 }, stallDays: 14 }, { probabilities: DEFAULT, stallDays: 0 }, { probabilities: DEFAULT, stallDays: 366 },
    { probabilities: DEFAULT, stallDays: 1.5 }, { probabilities: DEFAULT, stallDays: 14, extra: true }, { stallDays: 14 }, {},
  ];
  for (const b of badBodies) assert.equal((await call(USER.east, 'PUT', '/sales-process', b)).status, 422, JSON.stringify(b));
  assert.equal((await db.read((q) => q("select count(*)::int as n from rock.audit_event where action='sales_process.update' and outcome='success'"))).rows[0].n, 0);
});

test('configured probabilities drive forecast, quotas and forecast bridge; snapshot rows keep old probabilities', async () => {
  // Snapshot under default probabilities before changing settings.
  const snap = await call(USER.east, 'POST', '/forecast/snapshots', { label: '確率変更前' });
  assert.equal(snap.status, 201, JSON.stringify(snap.body));
  const beforeForecast = await get(USER.east, '/forecast');
  assert.deepEqual(beforeForecast.probabilityByStage, { ...DEFAULT, won: 100, lost: 0 });
  const probs = { contact: 5, discovery: 20, proposal: 60, negotiation: 85 };
  const saved = await call(USER.east, 'PUT', '/sales-process', { probabilities: probs, stallDays: 20 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.probabilities, probs); assert.equal(saved.body.stallDays, 20); assert.ok(saved.body.updatedAt);
  const audit = await one("select detail from rock.audit_event where action='sales_process.update' and outcome='success' order by id desc limit 1");
  assert.deepEqual(audit.detail, { probabilities: probs, stallDays: 20 });
  assert.equal((await one("select count(*)::int as n from rock.outbox_event where event_type='sales_process.updated'"))?.n, 1);
  const me = await get(USER.east, '/me');
  assert.equal(me.stallDays, 20);

  const afterForecast = await get(USER.east, '/forecast');
  assert.deepEqual(afterForecast.probabilityByStage, { ...probs, won: 100, lost: 0 });
  assert.ok(afterForecast.byStage.every((s: any) => s.probability === (probs as any)[s.stage]));
  // Independent weighted calculation for east's visible open deals with the configured probabilities.
  const expected = (await rows(`select coalesce(sum(((d.amount * (case d.stage when 'contact' then 5 when 'discovery' then 20 when 'proposal' then 60 when 'negotiation' then 85 else 0 end)) + 50) / 100), 0)::bigint as w
    from rock.deal d where d.tenant_id=$1 and d.archived_at is null and d.stage in ('contact','discovery','proposal','negotiation')
      and d.owner_id in (select user_id from rock.visible_users($1,$2))`, [TENANT, USER.east]))[0];
  assert.equal(afterForecast.summary.weighted_amount, Number(expected.w));
  assert.notEqual(afterForecast.summary.weighted_amount, beforeForecast.summary.weighted_amount);
  // Quota landing uses the same configured probabilities.
  const quotas = await get(USER.east, '/quotas?month=' + month);
  const aokiRow = quotas.rows.find((r: any) => r.owner_id === USER.aoki);
  const aokiExpected = (await rows(`select coalesce(sum(case when d.stage in ('contact','discovery','proposal','negotiation') and to_char(d.close_date,'YYYY-MM')=$2 then ((d.amount * (case d.stage when 'contact' then 5 when 'discovery' then 20 when 'proposal' then 60 when 'negotiation' then 85 else 0 end) + 50) / 100) else 0 end),0)::bigint as w
    from rock.deal d where d.tenant_id=$1 and d.archived_at is null and d.owner_id=$3`, [TENANT, month, USER.aoki]))[0];
  assert.equal(aokiRow.weighted_open, Number(aokiExpected.w));
  // Bridge from pre-change snapshot reconciles to the new live forecast.
  const bridge = await get(USER.east, '/forecast/bridge?from=' + snap.body.id);
  assert.equal(bridge.to.weighted_amount, afterForecast.summary.weighted_amount);
  assert.equal(bridge.from.weighted_amount, snap.body.weighted_amount);
  assert.equal(bridge.delta, bridge.to.weighted_amount - bridge.from.weighted_amount);
  assert.equal(bridge.reconciled, true);
  assert.equal(bridge.categories.reduce((n: number, c: any) => n + c.delta, 0), bridge.delta);
  // Old snapshot rows kept default probabilities and do not retroactively change.
  const oldRow = (await rows('select distinct probability from rock.forecast_snapshot_row where snapshot_id=$1 and stage=$2', [snap.body.id, 'discovery']))[0];
  assert.equal(oldRow.probability, 25);
});

test('configured stall days change is_stalled, overview attention and reports; actual win rates follow visible closed deals', async () => {
  const deal = await one("select id, version, stage from rock.deal where tenant_id=$1 and owner_id=$2 and stage='discovery' and archived_at is null limit 1", [TENANT, USER.aoki]);
  assert.ok(deal, 'seed discovery deal exists');
  await db.write((q) => q("update rock.deal set last_contact_at = now() - interval '16 days' where id = $1", [deal.id]));
  // Current config stallDays=20 from previous test -> 16 days quiet is not stalled.
  let deals = await get(USER.aoki, '/deals');
  let item = deals.find((d: any) => d.id === deal.id);
  assert.equal(item.is_stalled, false);
  assert.equal((await get(USER.aoki, '/overview')).attention.some((d: any) => d.id === deal.id), false);
  // Lower to 10 days -> same deal becomes stalled and appears in attention; me reflects the threshold.
  const lower = await call(USER.east, 'PUT', '/sales-process', { probabilities: { contact: 5, discovery: 20, proposal: 60, negotiation: 85 }, stallDays: 10 });
  assert.equal(lower.status, 200, JSON.stringify(lower.body));
  assert.equal((await get(USER.aoki, '/me')).stallDays, 10);
  deals = await get(USER.aoki, '/deals');
  item = deals.find((d: any) => d.id === deal.id);
  assert.equal(item.is_stalled, true);
  assert.ok((await get(USER.aoki, '/overview')).attention.some((d: any) => d.id === deal.id));
  const report = await get(USER.aoki, '/reports');
  assert.ok(report.stageAging.some((s: any) => s.stalled_count > 0));

  // Actual win rates: overall counts match visible closed deals; byStage is monotone and bounded.
  const act = await get(USER.east, '/sales-process');
  const exp = (await rows(`select count(*) filter (where stage='won')::int as won, count(*) filter (where stage='lost')::int as lost from rock.deal where tenant_id=$1 and archived_at is null and owner_id in (select user_id from rock.visible_users($1,$2))`, [TENANT, USER.east]))[0];
  assert.equal(act.actual.won_count, exp.won); assert.equal(act.actual.lost_count, exp.lost); assert.equal(act.actual.sample_size, exp.won + exp.lost);
  if (exp.won + exp.lost > 0) assert.equal(act.actual.win_rate_pct, Math.round((exp.won / (exp.won + exp.lost)) * 1000) / 10);
  const st = act.actual.byStage; assert.equal(st[0].decided_count, act.actual.sample_size); assert.equal(st[0].won_count, act.actual.won_count);
  for (let i = 0; i < st.length; i++) {
    assert.ok(st[i].decided_count <= act.actual.sample_size);
    assert.ok(st[i].won_count <= act.actual.won_count);
    if (i > 0) { assert.ok(st[i].decided_count <= st[i - 1].decided_count); assert.ok(st[i].won_count <= st[i - 1].won_count); }
    if (st[i].decided_count === 0) assert.equal(st[i].rate_pct, null); else assert.ok(st[i].rate_pct >= 0 && st[i].rate_pct <= 100);
  }
  const director = await get(USER.director, '/sales-process');
  assert.ok(director.actual.sample_size >= act.actual.sample_size);
  // Moving an open deal to won increases the visible sample and won count by one.
  const openDeal = deals.find((d: any) => d.is_open && d.id !== deal.id);
  const won = await call(USER.aoki, 'PATCH', '/deals/' + openDeal.id, { version: openDeal.version, stage: 'won' });
  assert.equal(won.status, 200, JSON.stringify(won.body));
  const after = await get(USER.east, '/sales-process');
  assert.equal(after.actual.sample_size, act.actual.sample_size + 1);
  assert.equal(after.actual.won_count, act.actual.won_count + 1);
});
