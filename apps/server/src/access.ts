// The single door to deals and other owner-scoped records. No other file may write "from rock.deal" without going through here.
// Before real customer data is used, locks and permission re-checks must be added behind these same functions.
import type { Q } from '@rock/db';

export type Ctx = {
  tenantId: string; userId: string; name?: string; roleId?: string; roleName?: string; isAdmin?: boolean; roles?: string[];
  /** WP4/M4: how this request was authenticated. Only interactive SSO sessions ('oidc'/'saml') may call the apply API. */
  authMethod?: 'oidc' | 'saml' | 'dev' | 'api_token';
  sessionId?: string; authProvider?: string; tokenId?: string;
};

/**
 * ADR-0008 §2.3: AI worker principal, strictly distinct from human Ctx.
 * Intentionally omits userId, roles, and isAdmin so TypeScript refuses passing an AI worker into human usecases or AccessKit.
 */
export type AiWorkerPrincipal = {
  readonly kind: 'ai_worker';
  readonly tenantId: string;
  readonly aiWorkerId: string;
  readonly name: string;
  readonly roleName: 'stalled_deal_drafter';
  readonly sponsorUserId: string;
  readonly activeSponsorUserId: string;
  readonly tokenId: string;
  readonly runId: string | null;
};
export class HttpError extends Error {
  status: number;
  code?: string;
  /** Optional correlation ID when the caller already logged the underlying failure. */
  errorId?: string;
  /** Internal marker preventing duplicate denial audit writes across layered helpers and app.onError. */
  denialAudited?: boolean;
  /** Validated UUIDs associated with a denied operation (never raw user text). */
  denialTargetIds?: string[];
  constructor(status: number, message: string, code?: string, errorId?: string) {
    super(message); this.status = status; this.code = code; this.errorId = errorId;
  }
}
export const STALL_DAYS = 14;
export const OPEN = `('contact', 'discovery', 'proposal', 'negotiation')`;

/** Parameterized predicate for owner-hierarchy visibility (Layer 2). Use instead of writing rock.visible_users inline. */
export function ownerVisiblePredicate(ownerExpr: string, tenantParam = '$1', userParam = '$2'): string {
  return `${ownerExpr} in (select user_id from rock.visible_users(${tenantParam}, ${userParam}))`;
}

/** Parameterized predicate for explicit deal sharing ONLY (deal team + enabled sharing rules; excludes owner hierarchy). */
export function dealSharedReadPredicate(alias = 'd', tenantParam = '$1', userParam = '$2'): string {
  return `(
  exists (select 1 from rock.deal_team_member tm where tm.tenant_id = ${tenantParam} and tm.deal_id = ${alias}.id and tm.user_id = ${userParam})
  or exists (select 1 from rock.sharing_rule sr where sr.tenant_id = ${tenantParam} and sr.enabled = true
    and (sr.target_user_id = ${userParam} or sr.target_role_id = (select role_id from rock.app_user where id = ${userParam} and tenant_id = ${tenantParam}))
    and (sr.source_owner_id is null or sr.source_owner_id = ${alias}.owner_id))
)`;
}

/** Parameterized predicate for explicit deal write sharing ONLY (write deal team + write sharing rules). */
export function dealSharedWritePredicate(alias = 'd', tenantParam = '$1', userParam = '$2'): string {
  return `(
  exists (select 1 from rock.deal_team_member tm where tm.tenant_id = ${tenantParam} and tm.deal_id = ${alias}.id and tm.user_id = ${userParam} and tm.access_level = 'write')
  or exists (select 1 from rock.sharing_rule sr where sr.tenant_id = ${tenantParam} and sr.enabled = true and sr.access_level = 'write'
    and (sr.target_user_id = ${userParam} or sr.target_role_id = (select role_id from rock.app_user where id = ${userParam} and tenant_id = ${tenantParam}))
    and (sr.source_owner_id is null or sr.source_owner_id = ${alias}.owner_id))
)`;
}

/** Parameterized predicate for deal read access (owner hierarchy + deal team + enabled sharing rules). */
export function dealReadablePredicate(alias = 'd', tenantParam = '$1', userParam = '$2'): string {
  return `(
  ${ownerVisiblePredicate(`${alias}.owner_id`, tenantParam, userParam)}
  or ${dealSharedReadPredicate(alias, tenantParam, userParam)}
)`;
}

/** Parameterized predicate for deal write access (owner hierarchy + write deal team + write sharing rules). */
export function dealWritablePredicate(alias = 'd', tenantParam = '$1', userParam = '$2'): string {
  return `(
  ${ownerVisiblePredicate(`${alias}.owner_id`, tenantParam, userParam)}
  or ${dealSharedWritePredicate(alias, tenantParam, userParam)}
)`;
}

/** Parameterized predicate for contract read access (owner hierarchy OR readable linked deal). */
export function contractReadablePredicate(alias = 'c', tenantParam = '$1', userParam = '$2'): string {
  return `(
  ${ownerVisiblePredicate(`${alias}.owner_id`, tenantParam, userParam)}
  or (${alias}.deal_id is not null and exists (
    select 1 from rock.deal cd
    where cd.id = ${alias}.deal_id and cd.tenant_id = ${tenantParam} and cd.archived_at is null
      and ${dealReadablePredicate('cd', tenantParam, userParam)}
  ))
)`;
}

/** Parameterized predicate for contract write access (owner hierarchy OR writable linked deal). */
export function contractWritablePredicate(alias = 'c', tenantParam = '$1', userParam = '$2'): string {
  return `(
  ${ownerVisiblePredicate(`${alias}.owner_id`, tenantParam, userParam)}
  or (${alias}.deal_id is not null and exists (
    select 1 from rock.deal cd
    where cd.id = ${alias}.deal_id and cd.tenant_id = ${tenantParam} and cd.archived_at is null
      and ${dealWritablePredicate('cd', tenantParam, userParam)}
  ))
)`;
}

/** Parameterized predicate for installed asset read access (owner hierarchy OR readable linked contract). */
export function assetReadablePredicate(alias = 'ia', tenantParam = '$1', userParam = '$2'): string {
  return `(
  ${ownerVisiblePredicate(`${alias}.owner_id`, tenantParam, userParam)}
  or (${alias}.contract_id is not null and exists (
    select 1 from rock.contract ac
    where ac.id = ${alias}.contract_id and ac.tenant_id = ${tenantParam} and ac.archived_at is null
      and ${contractReadablePredicate('ac', tenantParam, userParam)}
  ))
)`;
}

/** Parameterized predicate for installed asset write access (owner hierarchy OR writable linked contract). */
export function assetWritablePredicate(alias = 'ia', tenantParam = '$1', userParam = '$2'): string {
  return `(
  ${ownerVisiblePredicate(`${alias}.owner_id`, tenantParam, userParam)}
  or (${alias}.contract_id is not null and exists (
    select 1 from rock.contract ac
    where ac.id = ${alias}.contract_id and ac.tenant_id = ${tenantParam} and ac.archived_at is null
      and ${contractWritablePredicate('ac', tenantParam, userParam)}
  ))
)`;
}

/** Parameterized predicate for case read access (owner hierarchy OR readable linked contract). */
export function caseReadablePredicate(alias = 'cs', tenantParam = '$1', userParam = '$2'): string {
  return `(
  ${ownerVisiblePredicate(`${alias}.owner_id`, tenantParam, userParam)}
  or (${alias}.contract_id is not null and exists (
    select 1 from rock.contract csc
    where csc.id = ${alias}.contract_id and csc.tenant_id = ${tenantParam} and csc.archived_at is null
      and ${contractReadablePredicate('csc', tenantParam, userParam)}
  ))
)`;
}

/** Parameterized predicate for case write access (owner hierarchy OR writable linked contract). */
export function caseWritablePredicate(alias = 'cs', tenantParam = '$1', userParam = '$2'): string {
  return `(
  ${ownerVisiblePredicate(`${alias}.owner_id`, tenantParam, userParam)}
  or (${alias}.contract_id is not null and exists (
    select 1 from rock.contract csc
    where csc.id = ${alias}.contract_id and csc.tenant_id = ${tenantParam} and csc.archived_at is null
      and ${contractWritablePredicate('csc', tenantParam, userParam)}
  ))
)`;
}

export const READABLE_DEAL_PREDICATE = dealReadablePredicate('d', '$1', '$2');
export const WRITABLE_DEAL_PREDICATE = dealWritablePredicate('d', '$1', '$2');

/** Shared stall condition used by both human VISIBLE_DEALS and AI worker scope (ADR-0008 §2.4). */
export function dealStallCondition(clockExpr = 'now()', dealAlias = 'd', stageAlias = 'ps', cfgAlias = 'cfg'): string {
  return `(${dealAlias}.stage in ${OPEN} and coalesce(${dealAlias}.last_contact_at, ${dealAlias}.created_at) < ${clockExpr} - make_interval(days => coalesce(${stageAlias}.stall_days, ${cfgAlias}.stall_days)))`;
}

/**
 * ADR-0008 §2.4: builds the AI worker deal scope CTE using the caller-provided DB clock expression.
 * Only open, stalled, unarchived deals owned by explicitly assigned sales reps (no visible_users, team, or sharing rules).
 * $1 = tenant_id, $2 = ai_worker_id.
 */
export function aiWorkerVisibleDealsCte(clockExpr = 'clock_timestamp()'): string {
  return `aw_cfg as (
  select coalesce(p.stall_days, ${STALL_DAYS}) as stall_days
  from (select 1) _
  left join rock.sales_process p on p.tenant_id = $1
), aw_v as (
  select d.id, d.tenant_id, d.account_id, d.name, d.stage, d.close_date, d.next_step, d.next_step_due_date,
    d.owner_id, d.version, d.last_contact_at, d.created_at, d.updated_at,
    greatest(0, extract(day from ${clockExpr} - coalesce(d.last_contact_at, d.created_at)))::int as quiet_days
  from rock.deal d
  join rock.ai_worker_assignment awa
    on awa.tenant_id = d.tenant_id and awa.ai_worker_id = $2 and awa.sales_user_id = d.owner_id
  left join rock.pipeline_stage ps
    on ps.tenant_id = d.tenant_id and ps.pipeline_id = d.pipeline_id and ps.key = d.stage
  cross join aw_cfg
  where d.tenant_id = $1
    and d.archived_at is null
    and ${dealStallCondition(clockExpr, 'd', 'ps', 'aw_cfg')}
)`;
}

export const AI_WORKER_VISIBLE_DEALS = aiWorkerVisibleDealsCte('clock_timestamp()');

/** CTE `v`: exactly the deals this user may see. $1 = tenant, $2 = user. Lists, totals and details all start from it. */
export const VISIBLE_DEALS = `cfg as (
  select coalesce(p.stall_days, 14) as stall_days,
    coalesce((p.probabilities->>'contact')::int, 10) as p_contact,
    coalesce((p.probabilities->>'discovery')::int, 25) as p_discovery,
    coalesce((p.probabilities->>'proposal')::int, 50) as p_proposal,
    coalesce((p.probabilities->>'negotiation')::int, 75) as p_negotiation
  from (select 1) _
  left join rock.sales_process p on p.tenant_id = $1
), v as (
  select d.id, d.tenant_id, d.account_id, d.name, d.stage, d.amount, d.close_date, d.next_step, d.owner_id,
    d.primary_contact_id, d.lost_reason, d.management_note, d.custom, d.pipeline_id, d.stage_since, d.touched_at, d.version,
    d.created_at, d.updated_at, d.archived_at, d.last_contact_at, d.next_step_due_date,
    a.name as account_name, u.name as owner_name,
    (d.stage in ${OPEN}) as is_open,
    -- Stall is measured from the last customer-facing contact, falling back to creation when there has been none.
    -- Record edits (manager notes, amount/date changes, internal comments) update touched_at but never last_contact_at.
    greatest(0, extract(day from now() - coalesce(d.last_contact_at, d.created_at)))::int as quiet_days,
    ${dealStallCondition('now()', 'd', 'ps', 'cfg')} as is_stalled,
    (d.stage in ${OPEN} and d.close_date < current_date) as is_overdue
    ,(d.stage in ${OPEN} and d.next_step_due_date is not null and d.next_step_due_date < current_date) as is_next_step_overdue,
    -- Configured pipeline stage probability when set, otherwise tenant-wide stage probability (won=100, lost=0 fixed).
    coalesce(ps.probability, case d.stage when 'contact' then cfg.p_contact when 'discovery' then cfg.p_discovery when 'proposal' then cfg.p_proposal when 'negotiation' then cfg.p_negotiation when 'won' then 100 when 'lost' then 0 else 0 end)::int as probability
  from rock.deal d
  join rock.account a on a.id = d.account_id
  join rock.app_user u on u.id = d.owner_id
  left join rock.pipeline_stage ps on ps.tenant_id = d.tenant_id and ps.pipeline_id = d.pipeline_id and ps.key = d.stage
  cross join cfg
  where d.tenant_id = $1 and d.archived_at is null and ${READABLE_DEAL_PREDICATE})`;

/** Locks and returns a deal for writing. Invisible and missing deals give the same 404. */
export async function dealForUpdate(q: Q, ctx: Ctx, id: string) {
  const r = await q(
    `select d.* from rock.deal d where d.id = $3 and d.tenant_id = $1 and d.archived_at is null and ${WRITABLE_DEAL_PREDICATE} for update`,
    [ctx.tenantId, ctx.userId, id],
  );
  if (!r.rows[0]) throw new HttpError(404, '商談が見つかりません。');
  return r.rows[0];
}

/** Deals may only be given to people the caller can see (themselves or below). */
export async function assertAssignable(q: Q, ctx: Ctx, ownerId: string) {
  const r = await q('select 1 from rock.assignable_users($1, $2) where user_id = $3', [ctx.tenantId, ctx.userId, ownerId]);
  if (!r.rowCount) {
    const err = new HttpError(422, 'その人を担当者にすることはできません。', 'NOT_ASSIGNABLE');
    err.denialTargetIds = [ownerId];
    throw err;
  }
}

/** True when userId is the caller or someone in a role below them (same tenant). */
export async function canSeeUser(q: Q, ctx: Ctx, userId: string): Promise<boolean> {
  return Boolean((await q('select 1 from rock.visible_users($1, $2) where user_id = $3', [ctx.tenantId, ctx.userId, userId])).rowCount);
}

/** Returns the hierarchy-visible user IDs for a given user within the tenant. */
export async function visibleUserIds(q: Q, tenantId: string, userId: string): Promise<Set<string>> {
  const r = await q('select user_id from rock.visible_users($1, $2)', [tenantId, userId]);
  return new Set(r.rows.map((row) => String(row.user_id)));
}

export async function canAssignUser(q: Q, ctx: Ctx, userId: string): Promise<boolean> {
  return Boolean((await q('select 1 from rock.assignable_users($1, $2) where user_id = $3', [ctx.tenantId, ctx.userId, userId])).rowCount);
}

export function assertAdmin(ctx: Ctx) {
  if (!ctx.isAdmin) throw new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
}
