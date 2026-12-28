// Fail-closed live target visibility checks for notifications (Issue #39, CCS C-03d / C-05b).
// Reuses the exact same SQL predicates as the interactive UI (dealReadablePredicate / VISIBLE_TASK).
import { type Db, runWithTenant } from '@rock/db';
import { caseReadablePredicate, contractReadablePredicate, dealReadablePredicate } from './access.ts';
import { logServerError, newErrorId } from './error-response.ts';
import type { NotificationKind } from './modules/notifications.ts';
import { VISIBLE_TASK } from './modules/tasks.ts';
import { isUuid } from './validation.ts';

/**
 * Exhaustive mapping from every NotificationKind to whether it requires a target visibility check.
 * Adding a new NotificationKind causes a TypeScript compile error until explicitly classified here.
 */
export const NOTIFICATION_KIND_TARGET_POLICY = {
  approval_requested: 'target',
  approval_decided: 'target',
  task_assigned: 'target',
  task_due: 'target',
  handover: 'none',
  system: 'none',
  contract_renewal: 'target',
  case_assigned: 'target',
} as const satisfies Record<NotificationKind, 'target' | 'none'>;

export type NotificationVisibilityResult = 'visible' | 'denied' | 'error';

const TARGETLESS_KINDS = (Object.entries(NOTIFICATION_KIND_TARGET_POLICY) as Array<[NotificationKind, 'target' | 'none']>)
  .filter(([, policy]) => policy === 'none')
  .map(([kind]) => `'${kind}'`)
  .join(', ');

/**
 * Parameterized SQL predicate checking that notification row alias `n` is visible to caller `$2` in tenant `$1`.
 * Targetless notifications (handover/system with no link) remain visible; linked or target-required rows
 * must pass the live visibility predicate for quote, deal, or task.
 */
export const NOTIFICATION_TARGET_VISIBLE_SQL = `(
  (n.kind in (${TARGETLESS_KINDS}) and coalesce(n.link_type, '') = '' and n.link_id is null)
  or (n.link_type = 'quote' and n.link_id is not null and exists (
    select 1 from rock.quote nq
    join rock.deal nd on nd.id = nq.deal_id and nd.tenant_id = nq.tenant_id
    where nq.id = n.link_id and nq.tenant_id = $1
      and nq.archived_at is null and nd.archived_at is null
      and ${dealReadablePredicate('nd', '$1', '$2')}
  ))
  or (n.link_type = 'deal' and n.link_id is not null and exists (
    select 1 from rock.deal nd
    where nd.id = n.link_id and nd.tenant_id = $1
      and nd.archived_at is null
      and ${dealReadablePredicate('nd', '$1', '$2')}
  ))
  or (n.link_type = 'task' and n.link_id is not null and exists (
    select 1 from rock.task t
    where t.id = n.link_id and ${VISIBLE_TASK}
  ))
  or (n.link_type = 'contract' and n.link_id is not null and exists (
    select 1 from rock.contract nc
    where nc.id = n.link_id and nc.tenant_id = $1 and nc.archived_at is null
      and ${contractReadablePredicate('nc', '$1', '$2')}
  ))
  or (n.link_type = 'case' and n.link_id is not null and exists (
    select 1 from rock."case" ncs
    where ncs.id = n.link_id and ncs.tenant_id = $1 and ncs.archived_at is null
      and ${caseReadablePredicate('ncs', '$1', '$2')}
  ))
)`;

/**
 * Checks whether recipient `userId` in `tenantId` may still view the notification's target right now.
 * Returns:
 * - 'visible': allowed to deliver/display
 * - 'denied': target missing, archived, unknown kind/link, or not visible to recipient (fail-closed)
 * - 'error': temporary DB/check failure (fail-closed, caller should retry)
 */
export async function checkNotificationTargetVisibility(
  db: Db,
  tenantId: string,
  userId: string,
  kind: string,
  linkType: string,
  linkId: string | null,
): Promise<NotificationVisibilityResult> {
  if (!Object.prototype.hasOwnProperty.call(NOTIFICATION_KIND_TARGET_POLICY, kind)) {
    return 'denied';
  }
  const policy = NOTIFICATION_KIND_TARGET_POLICY[kind as NotificationKind];
  const normalizedType = (linkType ?? '').trim();
  const normalizedId = typeof linkId === 'string' ? linkId.trim() : '';

  if (policy === 'none' && !normalizedType && !normalizedId) {
    return 'visible';
  }

  if (!normalizedId || !isUuid(normalizedId)) {
    return 'denied';
  }

  let sql: string;
  if (normalizedType === 'quote') {
    sql = `select 1 from rock.quote nq
      join rock.deal nd on nd.id = nq.deal_id and nd.tenant_id = nq.tenant_id
      where nq.id = $3::uuid and nq.tenant_id = $1
        and nq.archived_at is null and nd.archived_at is null
        and ${dealReadablePredicate('nd', '$1', '$2')}
      limit 1`;
  } else if (normalizedType === 'deal') {
    sql = `select 1 from rock.deal nd
      where nd.id = $3::uuid and nd.tenant_id = $1
        and nd.archived_at is null
        and ${dealReadablePredicate('nd', '$1', '$2')}
      limit 1`;
  } else if (normalizedType === 'task') {
    sql = `select 1 from rock.task t
      where t.id = $3::uuid and ${VISIBLE_TASK}
      limit 1`;
  } else if (normalizedType === 'contract') {
    sql = `select 1 from rock.contract nc
      where nc.id = $3::uuid and nc.tenant_id = $1 and nc.archived_at is null
        and ${contractReadablePredicate('nc', '$1', '$2')}
      limit 1`;
  } else if (normalizedType === 'case') {
    sql = `select 1 from rock."case" ncs
      where ncs.id = $3::uuid and ncs.tenant_id = $1 and ncs.archived_at is null
        and ${caseReadablePredicate('ncs', '$1', '$2')}
      limit 1`;
  } else {
    return 'denied';
  }

  try {
    const rowCount = await runWithTenant(tenantId, () =>
      db.read(async (q) => (await q(sql, [tenantId, userId, normalizedId])).rowCount ?? 0),
    );
    return rowCount > 0 ? 'visible' : 'denied';
  } catch (e) {
    logServerError(newErrorId(), 'notification.visibility_check', e, {
      kind,
      linkType: normalizedType,
    });
    return 'error';
  }
}
