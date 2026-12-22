// The single door to deals. No other file may write "from rock.deal" without going through here.
// Before real customer data is used, locks and permission re-checks must be added behind these same functions.
import type { Q } from '@rock/db';

export type Ctx = { tenantId: string; userId: string };
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export const STALL_DAYS = 14;
export const OPEN = `('contact', 'discovery', 'proposal', 'negotiation')`;

/** CTE `v`: exactly the deals this user may see. $1 = tenant, $2 = user. Lists, totals and details all start from it. */
export const VISIBLE_DEALS = `v as (
  select d.*, a.name as account_name, u.name as owner_name,
    (d.stage in ${OPEN}) as is_open,
    greatest(0, extract(day from now() - d.touched_at))::int as quiet_days,
    (d.stage in ${OPEN} and d.touched_at < now() - interval '${STALL_DAYS} days') as is_stalled,
    (d.stage in ${OPEN} and d.close_date < current_date) as is_overdue
  from rock.deal d
  join rock.account a on a.id = d.account_id
  join rock.app_user u on u.id = d.owner_id
  where d.tenant_id = $1 and d.owner_id in (select user_id from rock.visible_users($1, $2)))`;

/** Locks and returns a deal for writing. Invisible and missing deals give the same 404. */
export async function dealForUpdate(q: Q, ctx: Ctx, id: string) {
  const r = await q(
    `select d.* from rock.deal d where d.id = $3 and d.tenant_id = $1
       and d.owner_id in (select user_id from rock.visible_users($1, $2)) for update`, [ctx.tenantId, ctx.userId, id]);
  if (!r.rows[0]) throw new HttpError(404, '商談が見つかりません。');
  return r.rows[0];
}

/** Deals may only be given to people the caller can see (themselves or below). */
export async function assertAssignable(q: Q, ctx: Ctx, ownerId: string) {
  const r = await q('select 1 from rock.visible_users($1, $2) where user_id = $3', [ctx.tenantId, ctx.userId, ownerId]);
  if (!r.rowCount) throw new HttpError(422, 'その人を担当者にすることはできません。');
}
