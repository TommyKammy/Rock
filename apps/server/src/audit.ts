import type { Db, Q } from '@rock/db';
import { HttpError } from './access.ts';
import { logServerError, newErrorId } from './error-response.ts';
import { isUuid } from './validation.ts';

export const AUDIT_WRITE_FAILED_CODE = 'AUDIT_WRITE_FAILED';
export const AUDIT_WRITE_FAILED_MESSAGES = {
  generic: '監査ログを記録できないため、処理を中止しました。',
  mcp: '監査ログを記録できないため、データの返却を中止しました。',
  aiAssistant: '監査ログを記録できないため、外部AIへの送信を中止しました。',
} as const;

export type AuditOutcome = 'success' | 'denied' | 'failure';
export type Actor = { tenantId: string; userId?: string | null };
export type AuditEntry = {
  action: string; objectType?: string; objectId?: string | null; outcome?: AuditOutcome;
  detail?: Record<string, unknown>; actorLabel?: string;
};

export type DisclosureActor = { userId: string; tokenId?: string };
export type DisclosureToolTarget = {
  tool: string;
  kind: string;
  objectType: string;
  ids: string[];
  count: number;
  filterKinds: string[];
  status: 'ok' | 'error';
  truncated: boolean;
  total?: number;
  fetchedCount?: number;
  aggregateCount?: number;
  returnedCount?: number;
  attentionCount?: number;
  movesCount?: number;
  membersCount?: number;
  stageCount?: number;
  eventCount?: number;
  memberIds?: string[];
  limit?: number;
};
export type DisclosureTarget = {
  kind: string;
  objectType: string;
  ids: string[];
  count: number;
  total?: number;
  filterKinds?: string[];
  aggregateCount?: number;
  returnedCount?: number;
  attentionCount?: number;
  movesCount?: number;
  membersCount?: number;
  stageCount?: number;
  memberIds?: string[];
  limit?: number;
  messageCount?: number;
  userMessageCount?: number;
  assistantMessageCount?: number;
  toolCount?: number;
  roundToolCount?: number;
  roundCount?: number;
  roundIds?: string[];
  tools?: DisclosureToolTarget[];
};
export type McpDisclosureDestination = {
  kind: 'mcp_client';
  channel: 'mcp_http';
  client: string;
  clientKind: 'origin_http' | 'mcp_http';
  tokenId: string;
  origin?: string;
  hasClientHeader: boolean;
  hasUserAgent: boolean;
};
export type AiDisclosureDestination = {
  kind: 'ai_service';
  route: 'litellm' | 'provider';
  provider: string;
  providerId: string | null;
  endpoint: string;
  host: string;
  model: string;
  effort: string | null;
  apiStyle: 'chat' | 'responses';
};
export type DisclosureDestination = McpDisclosureDestination | AiDisclosureDestination;
export type PreDisclosureAuditInput = {
  action: string;
  objectType: string;
  objectId: string;
  actor: DisclosureActor;
  target: DisclosureTarget;
  purpose: string;
  destination: DisclosureDestination;
  extra?: Record<string, unknown>;
  failureMessage?: string;
  logContext?: string;
};

const hasText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** Keeps only valid lowercase UUIDs, deduplicated in insertion order (optionally capped at `max`). */
export function collectUniqueUuids(values: Iterable<unknown>, max?: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!isUuid(value)) continue;
    const normalized = value.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (max !== undefined && out.length >= max) break;
  }
  return out;
}

function validatePreDisclosureAudit(input: PreDisclosureAuditInput): void {
  if (!hasText(input.actor?.userId)) throw new Error('pre_disclosure_audit_missing_actor');
  if (input.destination?.kind === 'mcp_client' && !hasText(input.actor.tokenId)) {
    throw new Error('pre_disclosure_audit_missing_token_id');
  }
  if (!hasText(input.target?.kind)) throw new Error('pre_disclosure_audit_missing_target_kind');
  if (!Number.isInteger(input.target.count) || input.target.count < 0) throw new Error('pre_disclosure_audit_invalid_target_count');
  if (!Array.isArray(input.target.ids) || input.target.ids.some((id) => !isUuid(id))) {
    throw new Error('pre_disclosure_audit_invalid_target_ids');
  }
  if (input.target.memberIds !== undefined && (!Array.isArray(input.target.memberIds) || input.target.memberIds.some((id) => !isUuid(id)))) {
    throw new Error('pre_disclosure_audit_invalid_member_ids');
  }
  if (!hasText(input.purpose)) throw new Error('pre_disclosure_audit_missing_purpose');
  if (input.destination?.kind === 'mcp_client') {
    if (!hasText(input.destination.client) || !hasText(input.destination.clientKind) || !hasText(input.destination.tokenId) || !hasText(input.destination.channel)) {
      throw new Error('pre_disclosure_audit_missing_mcp_destination');
    }
    return;
  }
  if (input.destination?.kind === 'ai_service') {
    if (!hasText(input.destination.route) || !hasText(input.destination.provider) || !hasText(input.destination.endpoint) || !hasText(input.destination.host) || !hasText(input.destination.model) || !hasText(input.destination.apiStyle)) {
      throw new Error('pre_disclosure_audit_missing_ai_destination');
    }
    return;
  }
  throw new Error('pre_disclosure_audit_invalid_destination');
}

/**
 * Commits a mandatory pre-disclosure audit record in its own short write transaction before data leaves Rock.
 * Fails closed: if any required field is missing or the audit write fails, throws HTTP 503 AUDIT_WRITE_FAILED.
 */
export async function recordPreDisclosureAudit(db: Db, actorCtx: Actor, input: PreDisclosureAuditInput): Promise<void> {
  const failureMessage = input.failureMessage ?? AUDIT_WRITE_FAILED_MESSAGES.generic;
  const logContext = input.logContext ?? 'audit.pre_disclosure_write';
  try {
    validatePreDisclosureAudit(input);
    const actor: DisclosureActor = input.actor.tokenId
      ? { userId: input.actor.userId, tokenId: input.actor.tokenId }
      : { userId: input.actor.userId };
    const detail: Record<string, unknown> = {
      ...(input.extra ?? {}),
      actor,
      target: input.target,
      purpose: input.purpose,
      destination: input.destination,
    };
    await db.write((q) => recordAudit(q, actorCtx, {
      action: input.action,
      objectType: input.objectType,
      objectId: input.objectId,
      outcome: 'success',
      detail,
    }));
  } catch (e) {
    const errorId = newErrorId();
    logServerError(errorId, logContext, e, {
      action: input.action,
      objectType: input.objectType,
      ...(input.actor?.tokenId ? { tokenId: input.actor.tokenId } : {}),
    });
    throw new HttpError(503, failureMessage, AUDIT_WRITE_FAILED_CODE, errorId);
  }
}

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
