import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { VISIBLE_DEALS, HttpError, ownerVisiblePredicate, visibleUserIds } from '../access.ts';
import { check } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { readableDealEventKinds } from '../usecases.ts';
import { p02PriorityRulesEnabled } from '../features.ts';
import { PRIORITY_RULES, rankPriorityDeals, type PriorityRuleDeal } from '../priority-rules.ts';

// Read-only management insights: weekly deal review, standard reports, and forecast bridge.
// Every query starts from the caller's visible deals; hidden rows never contribute to any figure.
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROB = 'v.probability';
type Row = Record<string, any>;
const num = (v: unknown) => Number(v ?? 0);
function dealReadableFields(ctx: { [k: string]: any }): Set<string> { const d = check(ctx as any, 'Deal', 'read'); return new Set(d.allow ? d.fields : []); }
function canAmount(ctx: { [k: string]: any }): boolean { return dealReadableFields(ctx).has('amount'); }
function dayParam(raw: string | undefined, label: string): string | null {
  if (raw === undefined || raw === '') return null;
  if (!DAY_RE.test(raw)) throw new HttpError(422, label + 'は YYYY-MM-DD 形式で指定してください。');
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) throw new HttpError(422, label + 'は実在する日付を指定してください。');
  return raw;
}

async function loadSnapshotRows(q: Q, ctx: { tenantId: string; userId: string; roles?: string[]; isAdmin?: boolean }, snapshotId: string): Promise<{ header: Row; rows: Row[] } | null> {
  if (!UUID_RE.test(snapshotId)) throw new HttpError(404, 'スナップショットが見つかりません。');
  const header = (await q('select id, captured_at, label, captured_by from rock.forecast_snapshot where id = $2 and tenant_id = $1', [ctx.tenantId, snapshotId])).rows[0];
  if (!header) return null;
  const rows = (await q(
    `select r.deal_id, r.owner_id, r.owner_name, r.stage, r.amount, r.probability, r.weighted_amount, r.close_date::text as close_date, r.period
       from rock.forecast_snapshot_row r
      where r.snapshot_id = $3 and r.tenant_id = $1 and ${ownerVisiblePredicate('r.owner_id', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, snapshotId],
  )).rows as Row[];
  // A snapshot with no rows visible to this caller is indistinguishable from a missing snapshot (same rule as GET detail).
  if (rows.length === 0) return null;
  return { header, rows };
}

async function loadCurrentRows(q: Q, ctx: { tenantId: string; userId: string }): Promise<Row[]> {
  return (await q(
    `with ${VISIBLE_DEALS} select v.id as deal_id, v.owner_id, v.owner_name, v.stage, v.amount, ${PROB}::int as probability,
       (((v.amount * ${PROB}) + 50) / 100)::bigint as weighted_amount, v.close_date::text as close_date, to_char(v.close_date, 'YYYY-MM') as period
     from v where v.is_open order by v.id`,
    [ctx.tenantId, ctx.userId],
  )).rows as Row[];
}

export function mountInsights(app: Hono<AppEnv>, db: Db): void {
  app.get('/reports', async (c) => {
    const ctx = c.var.ctx;
    const fromRaw = dayParam(c.req.query('from'), '開始日'); const toRaw = dayParam(c.req.query('to'), '終了日');
    const allowedKinds = readableDealEventKinds(ctx);
    const readFields = dealReadableFields(ctx);
    const amountOk = readFields.has('amount');
    const lostReasonOk = readFields.has('lost_reason');
    const data = await db.read(async (q) => {
      const bounds = (await q("select coalesce($1::date, current_date - 29)::text as from_date, coalesce($2::date, current_date)::text as to_date, (coalesce($2::date, current_date) - coalesce($1::date, current_date - 29))::int as days", [fromRaw, toRaw])).rows[0];
      if (bounds.days < 0) throw new HttpError(422, '開始日は終了日以前にしてください。');
      if (bounds.days > 366) throw new HttpError(422, 'レポート期間は366日以内にしてください。');
      const params = [ctx.tenantId, ctx.userId, bounds.from_date, bounds.to_date];
      const closed = (await q(
        `with ${VISIBLE_DEALS} select
           count(*) filter (where stage = 'won' and stage_since::date between $3::date and $4::date)::int as won_count,
           coalesce(sum(amount) filter (where stage = 'won' and stage_since::date between $3::date and $4::date), 0)::bigint as won_amount,
           count(*) filter (where stage = 'lost' and stage_since::date between $3::date and $4::date)::int as lost_count,
           coalesce(sum(amount) filter (where stage = 'lost' and stage_since::date between $3::date and $4::date), 0)::bigint as lost_amount,
           avg(extract(epoch from (stage_since - created_at)) / 86400) filter (where stage = 'won' and stage_since::date between $3::date and $4::date) as avg_cycle_days
         from v`, params)).rows[0] as Row;
      const lossReasons = lostReasonOk
        ? (await q(
          `with ${VISIBLE_DEALS} select coalesce(nullif(trim(lost_reason), ''), '未入力') as reason, count(*)::int as count, coalesce(sum(amount), 0)::bigint as amount
             from v where stage = 'lost' and stage_since::date between $3::date and $4::date group by 1 order by count desc, amount desc, reason`, params)).rows as Row[]
        : [];
      const stageAging = (await q(
        `with ${VISIBLE_DEALS} select stage, count(*)::int as count, coalesce(sum(amount),0)::bigint as amount,
           coalesce(avg(quiet_days), 0)::numeric(10,1) as avg_quiet_days, coalesce(max(quiet_days), 0)::int as max_quiet_days,
           count(*) filter (where is_stalled)::int as stalled_count, count(*) filter (where is_next_step_overdue)::int as next_step_overdue_count
           from v where is_open group by stage
           order by case stage when 'contact' then 1 when 'discovery' then 2 when 'proposal' then 3 when 'negotiation' then 4 else 5 end, stage`, params.slice(0, 2))).rows as Row[];
      const activity = (await q(
        `with ${VISIBLE_DEALS} select e.kind, count(*)::int as count
           from rock.deal_event e join v on v.id = e.deal_id
          where e.created_at >= $3::date and e.created_at < ($4::date + 1) and e.kind = any($5::text[]) group by e.kind order by count desc, e.kind`, [...params, allowedKinds])).rows as Row[];
      const byOwner = (await q(
        `with ${VISIBLE_DEALS} select owner_id, owner_name, count(*)::int as open_count, coalesce(sum(amount), 0)::bigint as open_amount,
           count(*) filter (where is_stalled)::int as stalled_count, count(*) filter (where is_next_step_overdue)::int as next_step_overdue_count
           from v where is_open group by owner_id, owner_name order by owner_name, owner_id`, params.slice(0, 2))).rows as Row[];
      return { bounds, closed, lossReasons, stageAging, activity, byOwner };
    });
    const won = num(data.closed.won_count); const lost = num(data.closed.lost_count);
    const closedTotal = won + lost;
    return c.json({
      range: { from: data.bounds.from_date, to: data.bounds.to_date, days: data.bounds.days + 1 },
      conversion: {
        won_count: won, won_amount: amountOk ? num(data.closed.won_amount) : undefined, lost_count: lost, lost_amount: amountOk ? num(data.closed.lost_amount) : undefined,
        win_rate_pct: closedTotal ? Math.round((won / closedTotal) * 1000) / 10 : null,
        avg_won_amount: amountOk && won ? Math.round(num(data.closed.won_amount) / won) : null,
        avg_cycle_days: data.closed.avg_cycle_days === null ? null : Math.round(Number(data.closed.avg_cycle_days) * 10) / 10,
      },
      lossReasons: data.lossReasons.map((r) => ({ reason: r.reason, count: r.count, ...(amountOk ? { amount: num(r.amount) } : {}) })),
      stageAging: data.stageAging.map((r) => ({ stage: r.stage, count: r.count, ...(amountOk ? { amount: num(r.amount) } : {}), avg_quiet_days: Number(r.avg_quiet_days), max_quiet_days: r.max_quiet_days, stalled_count: r.stalled_count, next_step_overdue_count: r.next_step_overdue_count })),
      activity: data.activity,
      byOwner: data.byOwner.map((r) => ({ owner_id: r.owner_id, owner_name: r.owner_name, open_count: r.open_count, ...(amountOk ? { open_amount: num(r.open_amount) } : {}), stalled_count: r.stalled_count, next_step_overdue_count: r.next_step_overdue_count })),
    });
  });

  app.get('/review', async (c) => {
    const ctx = c.var.ctx;
    const sinceRaw = dayParam(c.req.query('since'), '比較開始日');
    const allowedKinds = readableDealEventKinds(ctx);
    const data = await db.read(async (q) => {
      const bounds = (await q("select coalesce($1::date, current_date - 7)::text as since_date, current_date::text as today", [sinceRaw])).rows[0];
      const deals = (await q(
        `with ${VISIBLE_DEALS} select id, name, account_name, owner_id, owner_name, stage, amount, close_date::text as close_date, next_step, next_step_due_date::text as next_step_due_date,
           last_contact_at, touched_at, quiet_days, is_stalled, is_overdue, is_next_step_overdue, is_open
         from v where is_open order by is_stalled desc, is_next_step_overdue desc, is_overdue desc, quiet_days desc, amount desc, id limit 100`,
        [ctx.tenantId, ctx.userId],
      )).rows as Row[];
      const changes = (await q(
        `with ${VISIBLE_DEALS} select e.id, e.deal_id, e.kind, e.body, e.old_value, e.new_value, e.created_at, u.name as actor
           from rock.deal_event e join v on v.id = e.deal_id join rock.app_user u on u.id = e.actor_id and u.tenant_id = e.tenant_id
          where e.created_at >= $3::date and e.kind = any($4::text[]) order by e.created_at desc, e.id desc limit 500`, [ctx.tenantId, ctx.userId, bounds.since_date, allowedKinds])).rows as Row[];
      return { bounds, deals, changes };
    });
    const map = new Map<string, Row[]>();
    for (const ch of data.changes) { const list = map.get(ch.deal_id) ?? []; if (list.length < 8) list.push(ch); map.set(ch.deal_id, list); }
    const readFields = dealReadableFields(ctx);
    const amountOk = readFields.has('amount');
    const nextStepOk = readFields.has('next_step');
    const items = data.deals.map((d) => {
      const row: Row = { id: d.id, name: d.name, account_name: d.account_name, owner_id: d.owner_id, owner_name: d.owner_name, stage: d.stage, close_date: d.close_date, ...(nextStepOk ? { next_step: d.next_step } : {}), next_step_due_date: d.next_step_due_date, last_contact_at: d.last_contact_at, touched_at: d.touched_at, quiet_days: d.quiet_days, is_stalled: d.is_stalled, is_overdue: d.is_overdue, is_next_step_overdue: d.is_next_step_overdue, changes: map.get(d.id) ?? [] };
      if (amountOk) row.amount = num(d.amount);
      return row;
    });
    return c.json({ since_date: data.bounds.since_date, today: data.bounds.today, items, summary: { open_count: items.length, stalled_count: items.filter((d) => d.is_stalled).length, next_step_overdue_count: items.filter((d) => d.is_next_step_overdue).length, overdue_count: items.filter((d) => d.is_overdue).length, with_changes_count: items.filter((d) => d.changes.length > 0).length } });
  });

  // P0-2 rule-based priority prototype. Deterministic only: no model/LLM calls, no persistence, no writes.
  // Disabled by default until explicitly enabled for pre-validation synthetic evaluation (ROCK_P0_2_PRIORITY_RULES_ENABLED=true).
  app.get('/priority-review', async (c) => {
    if (!p02PriorityRulesEnabled()) return c.json({ enabled: false as const });
    const ctx = c.var.ctx;
    const rows = await db.read(async (q) => (await q(
      `with ${VISIBLE_DEALS} select id, name, account_name, owner_id, owner_name, stage, amount, close_date::text as close_date,
         next_step, next_step_due_date::text as next_step_due_date, last_contact_at, quiet_days, is_stalled, is_overdue, is_next_step_overdue
       from v where is_open order by id`, [ctx.tenantId, ctx.userId],
    )).rows as Row[]);
    const readFields = dealReadableFields(ctx);
    const amountOk = readFields.has('amount');
    const nextStepOk = readFields.has('next_step');
    const deals: PriorityRuleDeal[] = rows.map((r) => ({
      id: String(r.id), name: String(r.name), account_name: String(r.account_name ?? ''), owner_id: String(r.owner_id), owner_name: String(r.owner_name ?? ''), stage: String(r.stage),
      ...(amountOk ? { amount: num(r.amount) } : {}),
      close_date: String(r.close_date), next_step: !nextStepOk || r.next_step === null || r.next_step === undefined ? null : String(r.next_step),
      next_step_due_date: r.next_step_due_date === null || r.next_step_due_date === undefined ? null : String(r.next_step_due_date),
      last_contact_at: r.last_contact_at ? new Date(r.last_contact_at).toISOString() : null,
      quiet_days: num(r.quiet_days), is_stalled: r.is_stalled === true, is_overdue: r.is_overdue === true, is_next_step_overdue: r.is_next_step_overdue === true,
    }));
    const ranking = rankPriorityDeals(deals, 5);
    const items = ranking.top.map((d, i) => ({ rank: i + 1, ...d }));
    return c.json({
      enabled: true as const,
      method: 'deterministic-rules-v1',
      uses_llm: false,
      evaluation_status: 'pre-validation-prototype',
      generated_at: new Date().toISOString(),
      rules: PRIORITY_RULES,
      items,
      summary: {
        visible_open_count: ranking.ranked_count,
        returned_count: items.length,
        baseline_source: '/review',
        baseline_top_ids: ranking.baseline_top_ids,
        baseline_top5_overlap: ranking.overlap_count,
        same_top_order_as_baseline: ranking.same_top_order,
      },
    });
  });

  app.get('/forecast/bridge', async (c) => {
    const ctx = c.var.ctx;
    if (!canAmount(ctx)) throw new HttpError(403, '金額を読む権限がありません。', 'NO_GRANT');
    const fromId = c.req.query('from') ?? ''; const toRaw = c.req.query('to') || 'current';
    if (!fromId) throw new HttpError(422, '比較元のスナップショット（from）を指定してください。');
    const data = await db.read(async (q) => {
      const from = await loadSnapshotRows(q, ctx, fromId);
      if (!from) throw new HttpError(404, '比較元のスナップショットが見つかりません。');
      let to: { kind: 'snapshot' | 'current'; id?: string; captured_at?: unknown; label?: string; rows: Row[] };
      if (toRaw === 'current') to = { kind: 'current', rows: await loadCurrentRows(q, ctx) };
      else { const snap = await loadSnapshotRows(q, ctx, toRaw); if (!snap) throw new HttpError(404, '比較先のスナップショットが見つかりません。'); to = { kind: 'snapshot', id: String(snap.header.id), captured_at: snap.header.captured_at, label: String(snap.header.label ?? ''), rows: snap.rows }; }
      // A snapshot only represents the deals visible to its photographer. Compare like-for-like: restrict current rows
      // to the from-snapshot scope, and restrict snapshot-vs-snapshot to the intersection of both photographers' scopes.
      const scopeOf = (userId: string): Promise<Set<string>> => visibleUserIds(q, ctx.tenantId, userId);
      const fromScope = await scopeOf(String(from.header.captured_by));
      if (to.kind === 'current') {
        to.rows = to.rows.filter((r) => fromScope.has(String(r.owner_id)));
      } else {
        const snapRow = (await q('select captured_by from rock.forecast_snapshot where id = $2 and tenant_id = $1', [ctx.tenantId, to.id])).rows[0];
        const toScope = await scopeOf(String(snapRow?.captured_by ?? ''));
        const shared = new Set([...fromScope].filter((id) => toScope.has(id)));
        from.rows = from.rows.filter((r) => shared.has(String(r.owner_id)));
        to.rows = to.rows.filter((r) => shared.has(String(r.owner_id)));
      }
      // Current status for deals that were open at `from` but are no longer in open `to`: won, lost or removed/reassigned.
      const fromIds = [...new Set(from.rows.map((r) => String(r.deal_id)))];
      const gone = to.kind === 'current' && fromIds.length ? (await q(`with ${VISIBLE_DEALS} select id, stage, amount from v where id = any($3::uuid[])`, [ctx.tenantId, ctx.userId, fromIds])).rows as Row[] : [];
      return { from, to, gone };
    });
    const amountOk = canAmount(ctx);
    const fromRows = new Map(data.from.rows.map((r) => [String(r.deal_id), r]));
    const toRows = new Map(data.to.rows.map((r) => [String(r.deal_id), r]));
    const gone = new Map(data.gone.map((r) => [String(r.id), r]));
    const cats: Record<string, { key: string; label: string; count: number; delta: number }> = {
      new: { key: 'new', label: '新規', count: 0, delta: 0 }, expanded: { key: 'expanded', label: '増加（確度・金額）', count: 0, delta: 0 }, reduced: { key: 'reduced', label: '減少（確度・金額）', count: 0, delta: 0 },
      slipped: { key: 'slipped', label: '完了時期の変更', count: 0, delta: 0 }, won: { key: 'won', label: '受注（進行中から除外）', count: 0, delta: 0 }, lost: { key: 'lost', label: '失注', count: 0, delta: 0 }, removed: { key: 'removed', label: '対象外・クローズ済み（撮影範囲）', count: 0, delta: 0 },
    };
    let wonAmount = 0; let wonCount = 0; let unchanged = 0;
    for (const [id, t] of toRows) {
      const f = fromRows.get(id);
      if (!f) { cats.new.count++; cats.new.delta += num(t.weighted_amount); continue; }
      if (String(f.close_date) !== String(t.close_date)) { cats.slipped.count++; cats.slipped.delta += num(t.weighted_amount) - num(f.weighted_amount); continue; }
      const delta = num(t.weighted_amount) - num(f.weighted_amount);
      if (delta > 0) { cats.expanded.count++; cats.expanded.delta += delta; }
      else if (delta < 0) { cats.reduced.count++; cats.reduced.delta += delta; }
      else unchanged++;
    }
    for (const [id, f] of fromRows) {
      if (toRows.has(id)) continue;
      const g = gone.get(id); const delta = -num(f.weighted_amount);
      if (data.to.kind === 'current' && g && g.stage === 'won') { cats.won.count++; cats.won.delta += delta; wonCount++; wonAmount += num(g.amount); }
      else if (data.to.kind === 'current' && g && g.stage === 'lost') { cats.lost.count++; cats.lost.delta += delta; }
      else { cats.removed.count++; cats.removed.delta += delta; }
    }
    const start = [...fromRows.values()].reduce((n, r) => n + num(r.weighted_amount), 0);
    const end = [...toRows.values()].reduce((n, r) => n + num(r.weighted_amount), 0);
    const categories = Object.values(cats).filter((x) => x.count > 0 || x.delta !== 0);
    const sumDelta = categories.reduce((n, x) => n + x.delta, 0);
    return c.json({
      from: { kind: 'snapshot', id: data.from.header.id, label: data.from.header.label, captured_at: data.from.header.captured_at, weighted_amount: start, row_count: fromRows.size },
      to: { kind: data.to.kind, ...(data.to.kind === 'snapshot' ? { id: data.to.id, label: data.to.label, captured_at: data.to.captured_at } : {}), weighted_amount: end, row_count: toRows.size },
      delta: end - start, reconciled: sumDelta === end - start, unchanged_count: unchanged, categories, won_count: wonCount, ...(amountOk ? { won_amount: wonAmount } : {}),
    });
  });
}
