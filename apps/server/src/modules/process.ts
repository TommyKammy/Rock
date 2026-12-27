import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { VISIBLE_DEALS, HttpError, type Ctx } from '../access.ts';
import { emitEvent, recordAudit, recordDenied } from '../audit.ts';
import { check } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { only } from '../validation.ts';

// Tenant-wide sales process: configurable stage probabilities and stall threshold, plus actual win rates.
const OPEN = ['contact', 'discovery', 'proposal', 'negotiation'] as const;
const DEFAULTS = { contact: 10, discovery: 25, proposal: 50, negotiation: 75 } as const;
const RANK: Record<string, number> = { contact: 1, discovery: 2, proposal: 3, negotiation: 4 };

type Settings = { probabilities: { contact: number; discovery: number; proposal: number; negotiation: number }; stallDays: number; updatedAt: string | null; updatedBy: string | null };

async function loadSettings(q: Q, tenantId: string): Promise<Settings> {
  const row = (await q('select p.probabilities, p.stall_days, p.updated_at, u.name as updated_by from rock.sales_process p left join rock.app_user u on u.id = p.updated_by where p.tenant_id = $1', [tenantId])).rows[0];
  const stored = row?.probabilities ?? {};
  const probabilities = { contact: Number(stored.contact ?? DEFAULTS.contact), discovery: Number(stored.discovery ?? DEFAULTS.discovery), proposal: Number(stored.proposal ?? DEFAULTS.proposal), negotiation: Number(stored.negotiation ?? DEFAULTS.negotiation) };
  return { probabilities, stallDays: Number(row?.stall_days ?? 14), updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null };
}

async function actualWinRates(q: Q, ctx: Ctx) {
  const closed = (await q(`with ${VISIBLE_DEALS} select id, stage, amount from v where stage in ('won', 'lost')`, [ctx.tenantId, ctx.userId])).rows as { id: string; stage: string; amount: unknown }[];
  const ids = closed.map((d) => d.id);
  const events = ids.length ? (await q(`select deal_id, old_value, new_value from rock.deal_event where tenant_id = $1 and kind = 'stage' and deal_id = any($2::uuid[])`, [ctx.tenantId, ids])).rows : [];
  const reachedBy = new Map<string, number>();
  for (const e of events) {
    const cur = reachedBy.get(e.deal_id) ?? 0;
    reachedBy.set(e.deal_id, Math.max(cur, RANK[e.old_value] ?? 0, RANK[e.new_value] ?? 0));
  }
  let won = 0, lost = 0; let wonAmount = 0;
  const perStage: Record<string, { decided: number; won: number }> = Object.fromEntries(OPEN.map((s) => [s, { decided: 0, won: 0 }]));
  for (const d of closed) {
    const isWon = d.stage === 'won';
    if (isWon) { won++; wonAmount += Number(d.amount); } else lost++;
    const reached = isWon ? 5 : Math.max(RANK[d.stage] ?? 0, reachedBy.get(d.id) ?? 0, 1);
    for (const s of OPEN) {
      if (reached >= RANK[s]) { perStage[s].decided++; if (isWon) perStage[s].won++; }
    }
  }
  const decided = won + lost;
  const amountReadable = check(ctx, 'Deal', 'read').fields.includes('amount');
  return {
    sample_size: decided, won_count: won, lost_count: lost,
    win_rate_pct: decided ? Math.round((won / decided) * 1000) / 10 : null,
    ...(amountReadable ? { avg_won_amount: won ? Math.round(wonAmount / won) : null } : {}),
    byStage: OPEN.map((s) => ({ stage: s, decided_count: perStage[s].decided, won_count: perStage[s].won, rate_pct: perStage[s].decided ? Math.round((perStage[s].won / perStage[s].decided) * 1000) / 10 : null })),
    note: '実績確率は、履歴（ステージ変更）から到達した最高ステージをもとに、そのステージ以降に進んで受注・失注が確定した商談だけで算出します。サンプルが少ないうちは参考値です。',
  };
}

export function mountProcess(app: Hono<AppEnv>, db: Db): void {
  app.get('/sales-process', async (c) => {
    const ctx = c.var.ctx;
    const data = await db.read(async (q) => ({ settings: await loadSettings(q, ctx.tenantId), actual: await actualWinRates(q, ctx) }));
    return c.json({ ...data.settings, actual: data.actual });
  });

  app.put('/sales-process', async (c) => {
    const ctx = c.var.ctx;
    const roles = ctx.roles ?? [];
    if (!roles.includes('manager') && !roles.includes('admin')) {
      await recordDenied(db, ctx, 'sales_process.update', 'sales_process', ctx.tenantId, { reason: 'NO_GRANT' });
      const err = new HttpError(403, '営業プロセス設定を変更する権限がありません。', 'NO_GRANT');
      err.denialAudited = true;
      throw err;
    }
    const b = only(await readJson(c), ['probabilities', 'stallDays']);
    if (typeof b.probabilities !== 'object' || b.probabilities === null || Array.isArray(b.probabilities)) throw new HttpError(422, 'ステージ確率を指定してください。');
    const probs = only(b.probabilities, [...OPEN]);
    if (Object.keys(probs).length !== OPEN.length) throw new HttpError(422, 'contact・discovery・proposal・negotiation の4確率をすべて指定してください。');
    const probabilities: Record<string, number> = {};
    for (const s of OPEN) {
      const v = probs[s];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) throw new HttpError(422, 'ステージ確率は0〜100の整数で指定してください（' + s + '）。');
      probabilities[s] = v;
    }
    if (typeof b.stallDays !== 'number' || !Number.isInteger(b.stallDays) || b.stallDays < 1 || b.stallDays > 365) throw new HttpError(422, '停滞日数は1〜365の整数で指定してください。');
    const stallDays = b.stallDays;
    const saved = await db.write(async (q) => {
      await q(`insert into rock.sales_process (tenant_id, probabilities, stall_days, updated_by) values ($1, $2::jsonb, $3, $4)
        on conflict (tenant_id) do update set probabilities = excluded.probabilities, stall_days = excluded.stall_days, updated_by = excluded.updated_by, updated_at = now()`,
        [ctx.tenantId, JSON.stringify(probabilities), stallDays, ctx.userId]);
      await recordAudit(q, ctx, { action: 'sales_process.update', objectType: 'sales_process', objectId: ctx.tenantId, detail: { probabilities, stallDays } });
      await emitEvent(q, ctx, { type: 'sales_process.updated', aggregateType: 'sales_process', aggregateId: ctx.tenantId, payload: { probabilities, stallDays } });
      return loadSettings(q, ctx.tenantId);
    });
    return c.json(saved);
  });
}
