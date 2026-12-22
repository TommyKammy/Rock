import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import { VISIBLE_DEALS, HttpError, type Ctx } from '../access.ts';
import { emitEvent, recordAudit, recordDenied } from '../audit.ts';
import { check } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { only, optionalDay, uuid } from '../validation.ts';

// Monthly sales targets per owner, and the landing view (won + weighted open pipeline vs quota).
// Amounts are read through the same Deal.read capability as the forecast. Managers edit only their visible team.
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PROB_SQL = "(case v.stage when 'contact' then 10 when 'discovery' then 25 when 'proposal' then 50 when 'negotiation' then 75 else 0 end)";

function canReadAmount(ctx: Ctx): boolean {
  const d = check(ctx, 'Deal', 'read'); return d.allow && d.fields.includes('amount');
}
async function currentMonth(q: any): Promise<string> { return (await q("select to_char(current_date, 'YYYY-MM') as m")).rows[0].m; }
function parseMonth(raw: unknown): string {
  if (typeof raw !== 'string' || !MONTH_RE.test(raw)) throw new HttpError(422, '対象月は YYYY-MM 形式で指定してください。');
  return raw;
}
function safeInt(v: unknown, label: string): number {
  const n = Number(v); if (!Number.isSafeInteger(n)) throw new HttpError(500, '集計値（' + label + '）が安全な整数の範囲を超えました。'); return n;
}

export function mountQuotas(app: Hono<AppEnv>, db: Db): void {
  app.get('/quotas', async (c) => {
    const ctx = c.var.ctx;
    if (!canReadAmount(ctx)) throw new HttpError(403, '金額を読む権限がありません。', 'NO_GRANT');
    const rows = await db.read(async (q) => {
      const monthRaw = c.req.query('month'); const month = monthRaw === undefined || monthRaw === '' ? await currentMonth(q) : parseMonth(monthRaw);
      const monthDate = month;
      const sql = `with ${VISIBLE_DEALS}, agg as (
          select v.owner_id,
            coalesce(sum(case when v.stage = 'won' and to_char(v.close_date, 'YYYY-MM') = $3 then v.amount else 0 end), 0)::bigint as won_amount,
            coalesce(sum(case when v.is_open and to_char(v.close_date, 'YYYY-MM') = $3 then (((v.amount * ${PROB_SQL}) + 50) / 100) else 0 end), 0)::bigint as weighted_open,
            count(*) filter (where v.stage = 'won' and to_char(v.close_date, 'YYYY-MM') = $3)::int as won_count,
            count(*) filter (where v.is_open and to_char(v.close_date, 'YYYY-MM') = $3)::int as open_count
          from v group by v.owner_id)
        select u.id as owner_id, u.name as owner_name, q.amount as quota_amount,
          coalesce(agg.won_amount, 0) as won_amount, coalesce(agg.weighted_open, 0) as weighted_open,
          coalesce(agg.won_count, 0) as won_count, coalesce(agg.open_count, 0) as open_count
        from rock.app_user u
        left join rock.quota q on q.tenant_id = u.tenant_id and q.user_id = u.id and q.month = ($3 || '-01')::date
        left join agg on agg.owner_id = u.id
        where u.tenant_id = $1 and u.id in (select user_id from rock.visible_users($1, $2))
          and (u.active or exists (select 1 from rock.quota q2 where q2.tenant_id = u.tenant_id and q2.user_id = u.id)
               or u.id in (select v.owner_id from v))
        order by u.sort, u.id`;
      return { month, rows: (await q(sql, [ctx.tenantId, ctx.userId, monthDate])).rows };
    });
    const shaped = rows.rows.map((r: any) => {
      const quota = r.quota_amount === null || r.quota_amount === undefined ? null : safeInt(r.quota_amount, 'quota');
      const won = safeInt(r.won_amount, 'won_amount'); const weighted = safeInt(r.weighted_open, 'weighted_open');
      const landing = won + weighted;
      return { owner_id: r.owner_id, owner_name: r.owner_name, quota_amount: quota, won_amount: won, won_count: r.won_count, weighted_open: weighted, open_count: r.open_count, landing_amount: landing, gap_amount: quota === null ? null : landing - quota };
    });
    const withQuota = shaped.filter((r) => r.quota_amount !== null);
    // Totals cover only owners with a target, so the gap compares like with like (people without a target cannot flatter attainment).
    const totals = { quota_amount: withQuota.reduce((n, r) => n + (r.quota_amount ?? 0), 0), quota_owners: withQuota.length, won_amount: withQuota.reduce((n, r) => n + r.won_amount, 0), weighted_open: withQuota.reduce((n, r) => n + r.weighted_open, 0), landing_amount: withQuota.reduce((n, r) => n + r.landing_amount, 0) };
    return c.json({ month: rows.month, rows: shaped, totals: { ...totals, gap_amount: totals.quota_owners ? totals.landing_amount - totals.quota_amount : null } });
  });

  app.put('/quotas', async (c) => {
    const ctx = c.var.ctx;
    const roles = ctx.roles ?? [];
    if (!roles.includes('manager') && !roles.includes('admin')) {
      await recordDenied(db, ctx, 'quota.set', 'quota', '', { reason: 'NO_GRANT' });
      throw new HttpError(403, '目標を設定する権限がありません。', 'NO_GRANT');
    }
    const b = only(await readJson(c), ['month', 'ownerId', 'amount']);
    const month = parseMonth(b.month); const ownerId = uuid(b.ownerId, '担当者');
    let amount: number | null;
    if (b.amount === null) amount = null;
    else if (typeof b.amount === 'number' && Number.isSafeInteger(b.amount) && b.amount >= 0 && b.amount <= 1_000_000_000_000) amount = b.amount;
    else throw new HttpError(422, '目標金額は 0〜1,000,000,000,000 の整数で入力してください。');
    const row = await db.write(async (q) => {
      const visible = await q('select 1 from rock.visible_users($1, $2) where user_id = $3', [ctx.tenantId, ctx.userId, ownerId]);
      if (!visible.rowCount) throw new HttpError(422, 'その担当者は目標設定の対象外です。');
      const active = await q('select 1 from rock.app_user where id = $2 and tenant_id = $1 and active', [ctx.tenantId, ownerId]);
      if (!active.rowCount) throw new HttpError(422, '無効な利用者には目標を設定できません。');
      if (amount === null) await q('delete from rock.quota where tenant_id = $1 and user_id = $2 and month = $3::date', [ctx.tenantId, ownerId, month + '-01']);
      else await q('insert into rock.quota (tenant_id, user_id, month, amount, updated_by) values ($1,$2,$3::date,$4,$5) on conflict (tenant_id, user_id, month) do update set amount = excluded.amount, updated_by = excluded.updated_by, updated_at = now()', [ctx.tenantId, ownerId, month + '-01', amount, ctx.userId]);
      await recordAudit(q, ctx, { action: 'quota.set', objectType: 'quota', objectId: ownerId, detail: { month, amount } });
      await emitEvent(q, ctx, { type: 'quota.updated', aggregateType: 'quota', aggregateId: ownerId, payload: { month, hasAmount: amount !== null } });
      return { month, owner_id: ownerId, quota_amount: amount };
    });
    return c.json(row);
  });
}
