import { type Context, type Hono } from 'hono';
import type { Db } from '@rock/db';
import { VISIBLE_DEALS, HttpError, type Ctx } from '../access.ts';
import { emitEvent, recordAudit, recordDenied } from '../audit.ts';
import { check } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { requireId } from '../http.ts';
import { only, text } from '../validation.ts';

// Forecast probability by stage. The same mapping is used by the live forecast and by snapshot rows.
export const PROBABILITY_BY_STAGE = { contact: 10, discovery: 25, proposal: 50, negotiation: 75, won: 100, lost: 0 } as const;
export const DEFAULT_STAGE_PROBABILITIES = { contact: 10, discovery: 25, proposal: 50, negotiation: 75 } as const;
type Stage = keyof typeof PROBABILITY_BY_STAGE;
const SNAPSHOT_NOT_FOUND = 'スナップショットが見つかりません。';
const SNAPSHOT_ACTION = 'forecast.snapshot';

/**
 * CTE `scored`: VISIBLE_DEALS plus probability and weighted_amount.
 * weighted_amount = Math.round(amount * probability / 100). Amounts and probabilities are non-negative integers,
 * so the exact bigint form of Math.round is floor((amount * probability + 50) / 100).
 */
const SCORED_CTE = `scored as (
  select v.id, v.owner_id, v.owner_name, v.stage, v.amount, v.close_date, v.is_open, v.probability,
    (((v.amount * v.probability) + 50) / 100)::bigint as weighted_amount
  from v
)`;

/** Layer 1 (AccessKit): amounts may only be returned when Deal.read grants the `amount` field. */
function canReadAmount(ctx: Ctx): boolean {
  const decision = check(ctx, 'Deal', 'read');
  return decision.allow && decision.fields.includes('amount');
}

/** Totals are SQL bigint sums, which pg returns as numbers; reject anything outside the safe-integer range. */
function safeInt(value: unknown, label: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(n)) throw new HttpError(500, '予測の集計値が安全な整数の範囲を超えました。', 'INTERNAL_ERROR');
  return n;
}

/** Accepts an empty body as `{}` (label is optional); malformed JSON is a clean 400. */
async function readOptionalJson(c: Context): Promise<unknown> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new HttpError(400, '入力を読み取れません。'); }
}

type RawSummary = { open_count: number; open_amount: number; weighted_amount: number };
type RawMonth = { period: string; count: number; amount: number; weighted_amount: number };
type RawOwner = { owner_id: string; owner_name: string; count: number; amount: number; weighted_amount: number };
type RawStage = { stage: Stage; count: number; amount: number; probability: number; weighted_amount: number };

/** Shapes the live forecast. When amounts are not readable, monetary keys are omitted entirely (not zeroed or masked). */
function shapeForecast(amountReadable: boolean, raw: { summary: RawSummary; byMonth: RawMonth[]; byOwner: RawOwner[]; byStage: RawStage[] }, probabilities: Record<string, number> = PROBABILITY_BY_STAGE) {
  const summary = amountReadable
    ? { open_count: safeInt(raw.summary.open_count, 'open_count'), open_amount: safeInt(raw.summary.open_amount, 'open_amount'), weighted_amount: safeInt(raw.summary.weighted_amount, 'weighted_amount') }
    : { open_count: safeInt(raw.summary.open_count, 'open_count') };
  const byMonth = raw.byMonth.map((m) => amountReadable
    ? { period: m.period, count: safeInt(m.count, 'count'), amount: safeInt(m.amount, 'amount'), weighted_amount: safeInt(m.weighted_amount, 'weighted_amount') }
    : { period: m.period, count: safeInt(m.count, 'count') });
  const byOwner = raw.byOwner.map((o) => amountReadable
    ? { owner_id: o.owner_id, owner_name: o.owner_name, count: safeInt(o.count, 'count'), amount: safeInt(o.amount, 'amount'), weighted_amount: safeInt(o.weighted_amount, 'weighted_amount') }
    : { owner_id: o.owner_id, owner_name: o.owner_name, count: safeInt(o.count, 'count') });
  const byStage = raw.byStage.map((s) => amountReadable
    ? { stage: s.stage, count: safeInt(s.count, 'count'), amount: safeInt(s.amount, 'amount'), probability: safeInt(s.probability, 'probability'), weighted_amount: safeInt(s.weighted_amount, 'weighted_amount') }
    : { stage: s.stage, count: safeInt(s.count, 'count'), probability: safeInt(s.probability, 'probability') });
  return { probabilityByStage: { won: 100, lost: 0, ...probabilities }, summary, byMonth, byOwner, byStage };
}

/** Shapes a snapshot header from rows the caller may currently see. */
function shapeSnapshotHeader<H extends { id: string; captured_at: unknown; captured_by_name: string | null; label: string; row_count: number; total_amount: number; weighted_amount: number }>(amountReadable: boolean, h: H) {
  return {
    id: h.id, captured_at: h.captured_at, captured_by_name: h.captured_by_name ?? null, label: h.label,
    row_count: safeInt(h.row_count, 'row_count'),
    ...(amountReadable ? { total_amount: safeInt(h.total_amount, 'total_amount'), weighted_amount: safeInt(h.weighted_amount, 'weighted_amount') } : {}),
  };
}

export function mountForecast(app: Hono<AppEnv>, db: Db): void {
  // Live forecast: every aggregate starts from the same VISIBLE_DEALS set inside one REPEATABLE READ read transaction.
  app.get('/forecast', async (c) => {
    const ctx = c.var.ctx;
    const amountReadable = canReadAmount(ctx);
    const params = [ctx.tenantId, ctx.userId];
    const result = await db.read(async (q) => {
      const summary = (await q(
        `with ${VISIBLE_DEALS}, ${SCORED_CTE}
         select count(*)::int as open_count,
           coalesce(sum(amount), 0)::bigint as open_amount,
           coalesce(sum(weighted_amount), 0)::bigint as weighted_amount
         from scored where is_open`, params)).rows[0] as RawSummary;
      const byMonth = (await q(
        `with ${VISIBLE_DEALS}, ${SCORED_CTE}
         select to_char(close_date, 'YYYY-MM') as period, count(*)::int as count,
           coalesce(sum(amount), 0)::bigint as amount, coalesce(sum(weighted_amount), 0)::bigint as weighted_amount
         from scored where is_open group by to_char(close_date, 'YYYY-MM') order by period asc`, params)).rows as RawMonth[];
      const byOwner = (await q(
        `with ${VISIBLE_DEALS}, ${SCORED_CTE}
         select owner_id, owner_name, count(*)::int as count,
           coalesce(sum(amount), 0)::bigint as amount, coalesce(sum(weighted_amount), 0)::bigint as weighted_amount
         from scored where is_open group by owner_id, owner_name order by owner_name asc, owner_id asc`, params)).rows as RawOwner[];
      const byStage = (await q(
        `with ${VISIBLE_DEALS}, ${SCORED_CTE}
         select stage, count(*)::int as count, coalesce(sum(amount), 0)::bigint as amount, probability,
           coalesce(sum(weighted_amount), 0)::bigint as weighted_amount
         from scored where is_open group by stage, probability
         order by case stage when 'contact' then 1 when 'discovery' then 2 when 'proposal' then 3 when 'negotiation' then 4 else 5 end, stage`, params)).rows as RawStage[];
      const cfg = (await q('select probabilities from rock.sales_process where tenant_id = $1', [ctx.tenantId])).rows[0];
      const probs = { ...DEFAULT_STAGE_PROBABILITIES, ...(cfg?.probabilities ?? {}) };
      return shapeForecast(amountReadable, { summary, byMonth, byOwner, byStage }, probs);
    });
    return c.json(result);
  });

  // Capture a forecast snapshot: managers and admins only; the rows capture the caller's currently visible open deals.
  app.post('/forecast/snapshots', async (c) => {
    const ctx = c.var.ctx;
    const roles = ctx.roles ?? [];
    if (!roles.includes('manager') && !roles.includes('admin')) {
      await recordDenied(db, ctx, SNAPSHOT_ACTION, 'forecast_snapshot', '', { reason: 'NO_GRANT' });
      const err = new HttpError(403, '予測スナップショットを作成する権限がありません。', 'NO_GRANT');
      err.denialAudited = true;
      throw err;
    }
    const body = await readOptionalJson(c);
    const b = only(body, ['label']);
    const label = text(b.label ?? '', 'ラベル', 100, false);
    const amountReadable = canReadAmount(ctx);
    const result = await db.write(async (q) => {
      // 1) Header: no totals are stored here; every viewer's totals are computed from the rows they may see.
      const snap = (await q(
        `insert into rock.forecast_snapshot (tenant_id, captured_by, label) values ($1, $2, $3)
         returning id, captured_at, label`, [ctx.tenantId, ctx.userId, label])).rows[0];
      // 2) Rows: snapshot of the caller's visible open (not won/lost) non-archived deals, with weighted values frozen in.
      const inserted = await q(
        `with ${VISIBLE_DEALS}
         insert into rock.forecast_snapshot_row
           (snapshot_id, tenant_id, deal_id, account_id, owner_id, owner_name, stage, amount, probability, weighted_amount, close_date, period)
         select $3, $1, v.id, v.account_id, v.owner_id, v.owner_name, v.stage, v.amount,
           v.probability,
           (((v.amount * v.probability) + 50) / 100)::bigint,
           v.close_date, to_char(v.close_date, 'YYYY-MM')
         from v where v.is_open`, [ctx.tenantId, ctx.userId, snap.id]);
      const capturedRowCount = Number(inserted.rowCount ?? 0);
      // 3) Response totals are computed from the rows the caller can see (the photographer sees every row they captured).
      const visible = (await q(
        `select count(*)::int as row_count,
           coalesce(sum(r.amount), 0)::bigint as total_amount,
           coalesce(sum(r.weighted_amount), 0)::bigint as weighted_amount
         from rock.forecast_snapshot_row r
         where r.snapshot_id = $3 and r.tenant_id = $1
           and r.owner_id in (select user_id from rock.visible_users($1, $2))`, [ctx.tenantId, ctx.userId, snap.id])).rows[0];
      // 4) Audit and outbox carry ids/counts only, never amounts. All of this commits or rolls back together.
      await recordAudit(q, ctx, { action: SNAPSHOT_ACTION, objectType: 'forecast_snapshot', objectId: snap.id, detail: { snapshotId: snap.id, rowCount: capturedRowCount } });
      await emitEvent(q, ctx, { type: 'forecast.snapshot.captured', aggregateType: 'forecast_snapshot', aggregateId: snap.id, payload: { snapshotId: snap.id, rowCount: capturedRowCount } });
      return {
        id: snap.id as string, captured_at: snap.captured_at as unknown, label: snap.label as string,
        row_count: safeInt(visible.row_count, 'row_count'),
        ...(amountReadable ? { total_amount: safeInt(visible.total_amount, 'total_amount'), weighted_amount: safeInt(visible.weighted_amount, 'weighted_amount') } : {}),
      };
    });
    return c.json(result, 201);
  });

  // Snapshot list: only snapshots with at least one row currently visible to the caller; headers are recomputed per caller.
  app.get('/forecast/snapshots', async (c) => {
    const ctx = c.var.ctx;
    const amountReadable = canReadAmount(ctx);
    const rows = await db.read(async (q) => (await q(
      `select s.id, s.captured_at, u.name as captured_by_name, s.label,
         count(r.id)::int as row_count,
         coalesce(sum(r.amount), 0)::bigint as total_amount,
         coalesce(sum(r.weighted_amount), 0)::bigint as weighted_amount
       from rock.forecast_snapshot s
       join rock.forecast_snapshot_row r on r.snapshot_id = s.id and r.tenant_id = s.tenant_id
       left join rock.app_user u on u.id = s.captured_by and u.tenant_id = s.tenant_id
       where s.tenant_id = $1
         and r.owner_id in (select user_id from rock.visible_users($1, $2))
       group by s.id, s.captured_at, u.name, s.label
       order by s.captured_at desc, s.id desc`, [ctx.tenantId, ctx.userId])).rows);
    return c.json(rows.map((r) => shapeSnapshotHeader(amountReadable, {
      id: r.id, captured_at: r.captured_at, captured_by_name: r.captured_by_name, label: r.label,
      row_count: r.row_count, total_amount: r.total_amount, weighted_amount: r.weighted_amount,
    })));
  });

  // Snapshot detail: visible rows only; missing, another tenant's, or zero-visible-row snapshots all return the same 404.
  app.get('/forecast/snapshots/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), SNAPSHOT_NOT_FOUND);
    const amountReadable = canReadAmount(ctx);
    const result = await db.read(async (q) => {
      const header = (await q(
        `select s.id, s.captured_at, u.name as captured_by_name, s.label,
           count(r.id)::int as row_count,
           coalesce(sum(r.amount), 0)::bigint as total_amount,
           coalesce(sum(r.weighted_amount), 0)::bigint as weighted_amount
         from rock.forecast_snapshot s
         join rock.forecast_snapshot_row r on r.snapshot_id = s.id and r.tenant_id = s.tenant_id
         left join rock.app_user u on u.id = s.captured_by and u.tenant_id = s.tenant_id
         where s.id = $3 and s.tenant_id = $1
           and r.owner_id in (select user_id from rock.visible_users($1, $2))
         group by s.id, s.captured_at, u.name, s.label`, [ctx.tenantId, ctx.userId, id])).rows[0];
      if (!header) return null;
      const rows = (await q(
        `select r.deal_id, a.name as account_name, r.owner_id, r.owner_name, r.stage, r.amount,
           r.probability, r.weighted_amount, r.close_date, r.period
         from rock.forecast_snapshot_row r
         left join rock.account a on a.id = r.account_id and a.tenant_id = r.tenant_id
         where r.snapshot_id = $3 and r.tenant_id = $1
           and r.owner_id in (select user_id from rock.visible_users($1, $2))
         order by r.owner_id asc, r.close_date asc, r.deal_id asc`, [ctx.tenantId, ctx.userId, id])).rows;
      return { header, rows };
    });
    if (!result) throw new HttpError(404, SNAPSHOT_NOT_FOUND);
    const h = result.header;
    return c.json({
      ...shapeSnapshotHeader(amountReadable, {
        id: h.id, captured_at: h.captured_at, captured_by_name: h.captured_by_name, label: h.label,
        row_count: h.row_count, total_amount: h.total_amount, weighted_amount: h.weighted_amount,
      }),
      rows: result.rows.map((r) => ({
        deal_id: r.deal_id as string, account_name: (r.account_name ?? null) as string | null,
        owner_id: r.owner_id as string, owner_name: r.owner_name as string, stage: r.stage as Stage,
        ...(amountReadable ? { amount: safeInt(r.amount, 'amount') } : {}),
        probability: safeInt(r.probability, 'probability'),
        ...(amountReadable ? { weighted_amount: safeInt(r.weighted_amount, 'weighted_amount') } : {}),
        close_date: r.close_date as string, period: r.period as string,
      })),
    });
  });
}
