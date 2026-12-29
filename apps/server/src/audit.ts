import type { Context } from 'hono';
import type { Db, Q } from '@rock/db';
import { HttpError } from './access.ts';
import { logServerError, newErrorId } from './error-response.ts';
import { recordDeniedAuditWriteFailureMetric } from './ops-metrics.ts';
import { isUuid } from './validation.ts';

export type ExistenceTable =
  | 'deal' | 'account' | 'contact' | 'lead' | 'task' | 'quote' | 'quote_approval' | 'quote_approval_delivery'
  | 'note_document' | 'product' | 'app_user' | 'forecast_snapshot' | 'webhook_endpoint' | 'api_token';
export type ExistenceScope = 'same_tenant' | 'other_tenant' | 'none';
export type AuditOperation = 'read' | 'create' | 'update' | 'delete' | 'approve' | 'export' | 'auth' | 'other';
export type UnknownCredentialKind = 'cookie' | 'dev_header' | 'mcp_bearer' | 'scim_bearer' | 'monitor_bearer' | 'web_to_lead_token' | 'ai_worker_bearer';

let deniedWriteFailures = 0;
const unknownAuthAttempts: Record<UnknownCredentialKind, number> = {
  cookie: 0,
  dev_header: 0,
  mcp_bearer: 0,
  scim_bearer: 0,
  monitor_bearer: 0,
  web_to_lead_token: 0,
  ai_worker_bearer: 0,
};

/** Operational counters for audit-write alerts and unrecognized-credential attempts (in-process). */
export function getSecurityAuditMetrics() {
  return {
    deniedWriteFailures,
    unknownAuthAttempts: { ...unknownAuthAttempts },
  };
}

/** Emits a high-visibility operational alert when an audit write fails (never throws). */
export function emitAuditWriteAlert(errorId: string, context: string, extra: Record<string, unknown> = {}): void {
  deniedWriteFailures += 1;
  recordDeniedAuditWriteFailureMetric();
  console.error('[rock-audit-alert]', JSON.stringify({
    event: 'audit_write_failed',
    errorId,
    context,
    failures: deniedWriteFailures,
    ...extra,
  }));
}

/**
 * Operational log for requests carrying an unrecognized/invalid credential.
 * Intentionally does NOT write to rock.audit_event (prevents DB flooding) and NEVER logs raw secrets/tokens.
 */
export function recordUnknownAuthAttempt(kind: UnknownCredentialKind, method: string, path: string): void {
  unknownAuthAttempts[kind] += 1;
  const safePath = path.split('?')[0].slice(0, 120);
  console.warn('[rock-auth-log]', JSON.stringify({
    event: 'unknown_credential',
    kind,
    method: method.toUpperCase().slice(0, 12),
    path: safePath,
    count: unknownAuthAttempts[kind],
  }));
}

export const AUDIT_WRITE_FAILED_CODE = 'AUDIT_WRITE_FAILED';
export const AUDIT_WRITE_FAILED_MESSAGES = {
  generic: '監査ログを記録できないため、処理を中止しました。',
  mcp: '監査ログを記録できないため、データの返却を中止しました。',
  aiAssistant: '監査ログを記録できないため、外部AIへの送信を中止しました。',
} as const;

export type AuditOutcome = 'success' | 'denied' | 'failure';
export type AuthMethod = 'oidc' | 'saml' | 'dev' | 'api_token' | 'ai_worker';
export type Actor = { tenantId: string; userId?: string | null; authMethod?: AuthMethod; tokenId?: string; aiWorkerId?: string | null; runId?: string | null };
export type AuditEntry = {
  action: string; objectType?: string; objectId?: string | null; outcome?: AuditOutcome;
  detail?: Record<string, unknown>; actorLabel?: string;
};

export type DisclosureActor =
  | { userId: string; tokenId?: string }
  | { aiWorkerId: string; sponsorUserId: string; tokenId: string; runId?: string | null };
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
  /** ADR-0008 §2.11: integer deal_event IDs kept separate from UUID-only ids[]. */
  activityIds?: number[];
  documentIds?: string[];
  contextId?: string;
  proposalStatus?: string;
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
export type AiWorkerDisclosureDestination = {
  kind: 'ai_worker';
  channel: 'agent_v1';
  aiWorkerId: string;
  tokenId: string;
  route: string;
};
export type DisclosureDestination = McpDisclosureDestination | AiDisclosureDestination | AiWorkerDisclosureDestination;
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
  const isAiWorker = input.destination?.kind === 'ai_worker';
  if (isAiWorker) {
    const a = input.actor as { aiWorkerId?: string; sponsorUserId?: string; tokenId?: string };
    if (!hasText(a?.aiWorkerId) || !isUuid(a.aiWorkerId) || !hasText(a?.sponsorUserId) || !isUuid(a.sponsorUserId) || !hasText(a?.tokenId) || !isUuid(a.tokenId)) {
      throw new Error('pre_disclosure_audit_missing_ai_worker_actor');
    }
  } else {
    const a = input.actor as { userId?: string; tokenId?: string };
    if (!hasText(a?.userId)) throw new Error('pre_disclosure_audit_missing_actor');
    if (input.destination?.kind === 'mcp_client' && !hasText(a.tokenId)) {
      throw new Error('pre_disclosure_audit_missing_token_id');
    }
  }
  if (!hasText(input.target?.kind)) throw new Error('pre_disclosure_audit_missing_target_kind');
  if (!Number.isInteger(input.target.count) || input.target.count < 0) throw new Error('pre_disclosure_audit_invalid_target_count');
  if (!Array.isArray(input.target.ids) || input.target.ids.some((id) => !isUuid(id))) {
    throw new Error('pre_disclosure_audit_invalid_target_ids');
  }
  if (input.target.documentIds !== undefined && (!Array.isArray(input.target.documentIds) || input.target.documentIds.some((id) => !isUuid(id)))) {
    throw new Error('pre_disclosure_audit_invalid_document_ids');
  }
  if (input.target.activityIds !== undefined && (!Array.isArray(input.target.activityIds) || input.target.activityIds.some((id) => !Number.isSafeInteger(id) || id <= 0))) {
    throw new Error('pre_disclosure_audit_invalid_activity_ids');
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
  if (input.destination?.kind === 'ai_worker') {
    if (!hasText(input.destination.channel) || !hasText(input.destination.aiWorkerId) || !isUuid(input.destination.aiWorkerId) || !hasText(input.destination.tokenId) || !isUuid(input.destination.tokenId) || !hasText(input.destination.route)) {
      throw new Error('pre_disclosure_audit_missing_ai_worker_destination');
    }
    return;
  }
  throw new Error('pre_disclosure_audit_invalid_destination');
}

function buildPreDisclosureDetail(input: PreDisclosureAuditInput): Record<string, unknown> {
  let actor: DisclosureActor;
  if ('aiWorkerId' in input.actor) {
    actor = {
      aiWorkerId: input.actor.aiWorkerId,
      sponsorUserId: input.actor.sponsorUserId,
      tokenId: input.actor.tokenId,
      ...(input.actor.runId ? { runId: input.actor.runId } : {}),
    };
  } else {
    actor = input.actor.tokenId
      ? { userId: input.actor.userId, tokenId: input.actor.tokenId }
      : { userId: input.actor.userId };
  }
  return {
    ...(input.extra ?? {}),
    actor,
    target: input.target,
    purpose: input.purpose,
    destination: input.destination,
  };
}

/**
 * Writes a mandatory pre-disclosure audit record inside the caller's DB transaction.
 * Fails closed: any validation or DB error emits an alert and throws HTTP 503 AUDIT_WRITE_FAILED
 * so the surrounding transaction rolls back atomically.
 */
export async function recordPreDisclosureAuditInTx(q: Q, actorCtx: Actor, input: PreDisclosureAuditInput & { actorLabel?: string }): Promise<void> {
  const failureMessage = input.failureMessage ?? AUDIT_WRITE_FAILED_MESSAGES.generic;
  const logContext = input.logContext ?? 'audit.pre_disclosure_write_tx';
  try {
    validatePreDisclosureAudit(input);
    const detail = buildPreDisclosureDetail(input);
    await recordAudit(q, actorCtx, {
      action: input.action,
      objectType: input.objectType,
      objectId: input.objectId,
      outcome: 'success',
      actorLabel: input.actorLabel,
      detail,
    });
  } catch (e) {
    const errorId = newErrorId();
    logServerError(errorId, logContext, e, {
      action: input.action,
      objectType: input.objectType,
      ...(input.actor?.tokenId ? { tokenId: input.actor.tokenId } : {}),
    });
    emitAuditWriteAlert(errorId, logContext, {
      action: input.action,
      objectType: input.objectType,
    });
    throw new HttpError(503, failureMessage, AUDIT_WRITE_FAILED_CODE, errorId);
  }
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
    const detail = buildPreDisclosureDetail(input);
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
    emitAuditWriteAlert(errorId, logContext, {
      action: input.action,
      objectType: input.objectType,
    });
    throw new HttpError(503, failureMessage, AUDIT_WRITE_FAILED_CODE, errorId);
  }
}

const SECRET_AUDIT_KEYS = new Set(['token', 'rawToken', 'tokenHash', 'token_hash', 'tokenPrefix', 'token_prefix']);

function sanitizeAuditDetail(raw?: Record<string, unknown>): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (SECRET_AUDIT_KEYS.has(key)) continue;
      detail[key] = value;
    }
  }
  return detail;
}

/** Append one audit event. Call inside the same db.write transaction as the business change. */
export async function recordAudit(q: Q, actor: Actor, e: AuditEntry): Promise<void> {
  const detail = sanitizeAuditDetail(e.detail);
  const authMethod = actor.authMethod ?? null;
  const tokenId = (actor.authMethod === 'api_token' || actor.authMethod === 'ai_worker') && actor.tokenId && isUuid(actor.tokenId) ? actor.tokenId : null;
  const aiWorkerId = actor.aiWorkerId && isUuid(actor.aiWorkerId) ? actor.aiWorkerId : null;
  const runId = typeof actor.runId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(actor.runId) ? actor.runId : null;
  await q(
    `insert into rock.audit_event (tenant_id, actor_id, actor_label, action, object_type, object_id, outcome, detail, auth_method, token_id, ai_worker_id, run_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::uuid, $11::uuid, $12)`,
    [actor.tenantId, actor.userId ?? null, e.actorLabel ?? '', e.action, e.objectType ?? '', e.objectId ?? '', e.outcome ?? 'success', JSON.stringify(detail), authMethod, tokenId, aiWorkerId, runId],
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

/** Inserts multiple outbox events in a single UNNEST statement for bulk imports. */
export async function emitEventsBatch(q: Q, actor: Actor, events: DomainEvent[]): Promise<void> {
  if (events.length === 0) return;
  await q(
    `insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload)
     select $1::uuid, u.event_type, u.aggregate_type, u.aggregate_id, u.payload
     from unnest($2::text[], $3::text[], $4::text[], $5::jsonb[]) as u(event_type, aggregate_type, aggregate_id, payload)`,
    [
      actor.tenantId,
      events.map((e) => e.type),
      events.map((e) => e.aggregateType),
      events.map((e) => e.aggregateId),
      events.map((e) => JSON.stringify(e.payload ?? {})),
    ],
  );
}

const TARGET_BODY_KEYS = [
  'id', 'ids', 'dealId', 'accountId', 'contactId', 'leadId', 'ownerId', 'assigneeId', 'userId',
  'sourceUserId', 'targetUserId', 'primaryContactId', 'quoteId', 'approvalId', 'documentId',
  'snapshotId', 'fromId', 'toId', 'productId', 'webhookId', 'tokenId', 'providerId',
  'keepId', 'mergeIds', 'primaryId', 'duplicateIds', 'proposalId', 'replaceRevisionIds',
] as const;

/** Extracts deduplicated valid lowercase UUIDs from arbitrary values (never retains raw text). */
export function extractValidatedRequestIds(values: Iterable<unknown>, max = 16): string[] {
  return collectUniqueUuids(values, max);
}

/** Extracts validated UUIDs from route params, query strings, and known ID fields on a parsed JSON body. */
export function extractRequestTargetIds(c: Context, parsedBody?: unknown, max = 16): string[] {
  const candidates: unknown[] = [];
  try {
    const params = c.req.param();
    if (params && typeof params === 'object') candidates.push(...Object.values(params));
  } catch { /* ignore */ }
  try {
    const queries = c.req.query();
    if (queries && typeof queries === 'object') candidates.push(...Object.values(queries));
  } catch { /* ignore */ }
  if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
    const obj = parsedBody as Record<string, unknown>;
    for (const key of TARGET_BODY_KEYS) {
      const val = obj[key];
      if (Array.isArray(val)) candidates.push(...val);
      else if (val !== undefined) candidates.push(val);
    }
  }
  return collectUniqueUuids(candidates, max);
}

/**
 * Records a denial in its own transaction. A refusal throws and rolls the business transaction back,
 * so denied attempts must never share that transaction's connection.
 */
export async function recordDenied(db: Db, actor: Actor, action: string, objectType = '', objectId = '', detail: Record<string, unknown> = {}): Promise<void> {
  try {
    const sanitizedDetail = { ...detail };
    if (Array.isArray(sanitizedDetail.targetIds)) {
      const ids = collectUniqueUuids(sanitizedDetail.targetIds, 16);
      if (ids.length) sanitizedDetail.targetIds = ids;
      else delete sanitizedDetail.targetIds;
    }
    await db.write((q) => recordAudit(q, actor, { action, objectType, objectId, outcome: 'denied', detail: sanitizedDetail }));
  } catch (e) {
    const errorId = newErrorId();
    logServerError(errorId, 'audit.denied_write', e, { action, objectType });
    emitAuditWriteAlert(errorId, 'audit.denied_write', { action, objectType });
  }
}

/** Records a denial audit once, marks err.denialAudited = true so app.onError never duplicates it, and throws err. */
export async function throwDenied(
  db: Db,
  actor: Actor,
  meta: { action: string; objectType: string; objectId?: string; detail?: Record<string, unknown> },
  err: HttpError,
): Promise<never> {
  await recordDenied(db, actor, meta.action, meta.objectType, meta.objectId ?? '', meta.detail ?? {});
  err.denialAudited = true;
  throw err;
}

/** Checks whether a record exists in the same tenant or another tenant without exposing row contents. */
export async function checkExistenceForDenialAudit(
  db: Db,
  table: ExistenceTable,
  id: string,
  callerTenantId: string,
  includeArchived = false,
): Promise<ExistenceScope> {
  if (!isUuid(id) || !isUuid(callerTenantId)) return 'none';
  try {
    const res = await db.read((q) => q(
      'select rock.record_exists_for_denial_audit($1, $2::uuid, $3::uuid, $4) as state',
      [table, id, callerTenantId, includeArchived],
    ));
    const state = res.rows[0]?.state;
    if (state === 'same_tenant' || state === 'other_tenant') return state;
    return 'none';
  } catch (e) {
    logServerError(newErrorId(), 'audit.existence_check', e, { table });
    return 'none';
  }
}

/** Records a denial audit on a 404 lookup ONLY when the UUID actually exists (same or other tenant). */
export async function recordDeniedIfExists(
  db: Db,
  actor: Actor,
  opts: {
    table: ExistenceTable;
    id: string;
    action: string;
    objectType: string;
    operation: AuditOperation;
    includeArchived?: boolean;
    reason?: string;
    targetIds?: string[];
  },
): Promise<boolean> {
  const scope = await checkExistenceForDenialAudit(db, opts.table, opts.id, actor.tenantId, opts.includeArchived ?? false);
  if (scope === 'none') return false;
  const targetIds = collectUniqueUuids([opts.id, ...(opts.targetIds ?? [])], 16);
  await recordDenied(db, actor, opts.action, opts.objectType, opts.id.toLowerCase(), {
    reason: opts.reason ?? 'NOT_VISIBLE',
    operation: opts.operation,
    targetScope: scope,
    ...(targetIds.length ? { targetIds } : {}),
  });
  return true;
}

const DENIAL_CODES = new Set([
  'NO_GRANT', 'FIELD_NOT_ALLOWED', 'UNKNOWN_FIELD', 'INVALID_VALUE', 'STALE_CONTEXT', 'INACTIVE', 'ACCESSKIT_ERROR',
  'NOT_ADMIN', 'NOT_ASSIGNABLE', 'SELF_APPROVAL', 'NOT_APPROVER', 'DEAL_NOT_VISIBLE', 'APPROVAL_NOT_OPEN', 'STALE_CONTENT',
]);

export type DeniedAuditMeta = {
  action: string;
  objectType: string;
  objectId?: string;
  operation?: AuditOperation;
  targetIds?: string[];
  existenceCheck?: { table: ExistenceTable; id?: string; includeArchived?: boolean };
};

/** Runs a read operation; audits unauthorized 404 (when the record exists) and 403/denial-code errors. */
export async function readWithDeniedAudit<T>(db: Db, actor: Actor, meta: DeniedAuditMeta, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError && e.denialAudited) throw e;
    const code = (e as { code?: string }).code;
    if (e instanceof HttpError && e.status === 404 && meta.existenceCheck) {
      const targetId = meta.existenceCheck.id ?? meta.objectId ?? '';
      if (isUuid(targetId)) {
        await recordDeniedIfExists(db, actor, {
          table: meta.existenceCheck.table,
          id: targetId,
          action: meta.action,
          objectType: meta.objectType,
          operation: meta.operation ?? 'read',
          includeArchived: meta.existenceCheck.includeArchived,
          targetIds: meta.targetIds,
        });
        e.denialAudited = true;
      }
    } else if ((code && DENIAL_CODES.has(code)) || (e instanceof HttpError && e.status === 403)) {
      const targetIds = collectUniqueUuids([
        ...(meta.targetIds ?? []),
        ...(e instanceof HttpError && e.denialTargetIds ? e.denialTargetIds : []),
        ...(meta.objectId && isUuid(meta.objectId) ? [meta.objectId] : []),
      ], 16);
      await recordDenied(db, actor, meta.action, meta.objectType, meta.objectId && isUuid(meta.objectId) ? meta.objectId.toLowerCase() : (meta.objectId ?? ''), {
        reason: code ?? 'FORBIDDEN',
        ...(meta.operation ? { operation: meta.operation } : { operation: 'read' }),
        ...(targetIds.length ? { targetIds } : {}),
      });
      if (e instanceof HttpError) e.denialAudited = true;
    }
    throw e;
  }
}

/** Runs a write transaction; if AccessKit or authorization refuses it, the rollback is followed by a denial audit in its own transaction. */
export async function writeWithDeniedAudit<T>(db: Db, actor: Actor, meta: DeniedAuditMeta, fn: (q: Q) => Promise<T>): Promise<T> {
  try {
    return await db.write(fn);
  } catch (e) {
    if (e instanceof HttpError && e.denialAudited) throw e;
    const code = (e as { code?: string }).code;
    if (e instanceof HttpError && e.status === 404 && meta.existenceCheck) {
      const targetId = meta.existenceCheck.id ?? meta.objectId ?? '';
      if (isUuid(targetId)) {
        await recordDeniedIfExists(db, actor, {
          table: meta.existenceCheck.table,
          id: targetId,
          action: meta.action,
          objectType: meta.objectType,
          operation: meta.operation ?? 'update',
          includeArchived: meta.existenceCheck.includeArchived,
          targetIds: meta.targetIds,
        });
        e.denialAudited = true;
      }
    } else if ((code && DENIAL_CODES.has(code)) || (e instanceof HttpError && e.status === 403)) {
      const targetIds = collectUniqueUuids([
        ...(meta.targetIds ?? []),
        ...(e instanceof HttpError && e.denialTargetIds ? e.denialTargetIds : []),
        ...(meta.objectId && isUuid(meta.objectId) ? [meta.objectId] : []),
      ], 16);
      await recordDenied(db, actor, meta.action, meta.objectType, meta.objectId && isUuid(meta.objectId) ? meta.objectId.toLowerCase() : (meta.objectId ?? ''), {
        reason: code ?? 'FORBIDDEN',
        ...(meta.operation ? { operation: meta.operation } : {}),
        ...(targetIds.length ? { targetIds } : {}),
      });
      if (e instanceof HttpError) e.denialAudited = true;
    }
    throw e;
  }
}
