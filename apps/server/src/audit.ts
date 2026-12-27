import type { Db, Q } from '@rock/db';
import { logServerError, newErrorId } from './error-response.ts';

export type AuditOutcome = 'success' | 'denied' | 'failure';
export type Actor = { tenantId: string; userId?: string | null };
export type AuditEntry = {
  action: string; objectType?: string; objectId?: string | null; outcome?: AuditOutcome;
  detail?: Record<string, unknown>; actorLabel?: string;
};

/** Append one audit event. Call inside the same db.write transaction as the business change. */
export async function recordAudit(q: Q, actor: Actor, e: AuditEntry): Promise<void> {
  await q(
    `insert into rock.audit_event (tenant_id, actor_id, actor_label, action, object_type, object_id, outcome, detail)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [actor.tenantId, actor.userId ?? null, e.actorLabel ?? '', e.action, e.objectType ?? '', e.objectId ?? '', e.outcome ?? 'success', JSON.stringify(e.detail ?? {})],
  );
}

export type DomainEvent = { type: string; aggregateType: string; aggregateId: string; payload?: Record<string, unknown> };

/** Queue a domain event in the transactional outbox. Delivered asynchronously by apps/worker. */
export async function emitEvent(q: Q, actor: Actor, e: DomainEvent): Promise<void> {
  await q(
    'insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload) values ($1, $2, $3, $4, $5::jsonb)',
    [actor.tenantId, e.type, e.aggregateType, e.aggregateId, JSON.stringify(e.payload ?? {})],
  );
}

/**
 * Records a denial in its own transaction. A refusal throws and rolls the business transaction back,
 * so denied attempts must never share that transaction's connection.
 */
export async function recordDenied(db: Db, actor: Actor, action: string, objectType = '', objectId = '', detail: Record<string, unknown> = {}): Promise<void> {
  try {
    await db.write((q) => recordAudit(q, actor, { action, objectType, objectId, outcome: 'denied', detail }));
  } catch (e) {
    logServerError(newErrorId(), 'audit.denied_write', e, { action, objectType });
  }
}

const DENIAL_CODES = new Set(['NO_GRANT', 'FIELD_NOT_ALLOWED', 'UNKNOWN_FIELD', 'INVALID_VALUE', 'STALE_CONTEXT', 'INACTIVE', 'ACCESSKIT_ERROR']);

/** Runs a write transaction; if AccessKit refuses it, the rollback is followed by a denial audit in its own transaction. */
export async function writeWithDeniedAudit<T>(db: Db, actor: Actor, meta: { action: string; objectType: string; objectId?: string }, fn: (q: Q) => Promise<T>): Promise<T> {
  try {
    return await db.write(fn);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code && DENIAL_CODES.has(code)) await recordDenied(db, actor, meta.action, meta.objectType, meta.objectId ?? '', { reason: code });
    throw e;
  }
}
