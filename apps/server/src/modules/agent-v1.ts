// ADR-0008 Stage 2: Dedicated /api/agent/v1 API for the AI worker principal (4 routes only).
// Routes:
//   1. GET  /api/agent/v1/deals
//   2. GET  /api/agent/v1/deals/:id/context
//   3. POST /api/agent/v1/drafts
//   4. GET  /api/agent/v1/drafts/:id  and  GET /api/agent/v1/drafts (Idempotency-Key header)
// No apply, reject, revise, deal update, task create, or approval routes exist here.
import type { Context, Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { aiWorkerVisibleDealsCte, type AiWorkerPrincipal } from '../access.ts';
import { recordAudit, recordPreDisclosureAuditInTx, type Actor } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import { ERROR_ID_HEADER, newErrorId } from '../error-response.ts';
import { aiWorkerEnabled } from '../features.ts';
import {
  PROPOSAL_EXPIRY_DAYS,
  PROPOSAL_UNJUDGED_RETENTION_DAYS,
  canonicalJson,
  normalizeComparableText,
  sha256Hex,
  validateProposalValues,
} from '../proposal-rules.ts';
import { DEAL_CONTEXT_ACTIVITY_KINDS, extractDocumentText } from './retrieval.ts';
import {
  AuditWriteError,
  type AiWorkerGuardedContext,
  type AiWorkerTxResult,
  readNextStepDeniedForTenantInTx,
  runAiWorkerGuardedTx,
} from './ai-workers.ts';
import { isUuid } from '../validation.ts';

export const AGENT_V1_LIST_PAGE_MAX = 50;
export const AGENT_V1_DAILY_LIST_LIMIT = 200;
export const AGENT_V1_DAILY_CONTEXT_LIMIT = 200;
export const AGENT_V1_DAILY_SUBMIT_LIMIT = 30;
export const AGENT_V1_DAILY_STATUS_LIMIT = 200;
export const AGENT_V1_CONTEXT_MAX_DOCS = 50;
export const AGENT_V1_CONTEXT_MAX_ACTIVITIES = 100;
export const AGENT_V1_CONTEXT_TTL_HOURS = 24;
export const AGENT_V1_COOLDOWN_DAYS = 14;
export const AGENT_V1_PURPOSE = 'ai-worker-stalled-deal-draft-v1';

const DRAFT_SUBMIT_KEYS = new Set(['dealId', 'effectKind', 'proposedValues', 'contextId', 'citedRefs']);
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,200}$/;

function bearerToken(c: Context<AppEnv>): string | undefined {
  const raw = c.req.header('authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(raw.trim());
  return m ? m[1] : undefined;
}

function runIdHeader(c: Context<AppEnv>): string | null {
  const v = c.req.header('x-rock-run-id');
  return v ? v.trim() : null;
}

function sendResult<T>(c: Context<AppEnv>, result: AiWorkerTxResult<T>): Response {
  c.header('Cache-Control', 'no-store');
  if (result.ok) {
    return c.json(result.body, result.status as 200 | 201);
  }
  const errorId = result.errorId ?? newErrorId();
  c.header(ERROR_ID_HEADER, errorId);
  return c.json(
    { error: result.error, code: result.code, retryable: result.retryable, errorId },
    result.status as 400 | 401 | 403 | 404 | 409 | 410 | 422 | 429 | 503,
  );
}

function workerActor(principal: AiWorkerPrincipal): Actor {
  return {
    tenantId: principal.tenantId,
    userId: null,
    authMethod: 'ai_worker',
    tokenId: principal.tokenId,
    aiWorkerId: principal.aiWorkerId,
    runId: principal.runId,
  };
}

async function auditAiWorkerPreDisclosure(
  q: Q,
  gctx: AiWorkerGuardedContext,
  input: {
    action: string;
    objectType: string;
    objectId: string;
    targetKind: string;
    targetObjectType: string;
    ids: string[];
    count: number;
    route: string;
    activityIds?: number[];
    documentIds?: string[];
    contextId?: string;
    proposalStatus?: string;
  },
): Promise<void> {
  try {
    await recordPreDisclosureAuditInTx(q, workerActor(gctx.principal), {
      action: input.action,
      objectType: input.objectType,
      objectId: input.objectId,
      actorLabel: gctx.principal.name,
      actor: {
        aiWorkerId: gctx.principal.aiWorkerId,
        sponsorUserId: gctx.principal.activeSponsorUserId,
        tokenId: gctx.principal.tokenId,
        ...(gctx.principal.runId ? { runId: gctx.principal.runId } : {}),
      },
      target: {
        kind: input.targetKind,
        objectType: input.targetObjectType,
        ids: input.ids,
        count: input.count,
        ...(input.activityIds ? { activityIds: input.activityIds } : {}),
        ...(input.documentIds ? { documentIds: input.documentIds } : {}),
        ...(input.contextId ? { contextId: input.contextId } : {}),
        ...(input.proposalStatus ? { proposalStatus: input.proposalStatus } : {}),
      },
      purpose: AGENT_V1_PURPOSE,
      destination: {
        kind: 'ai_worker',
        channel: 'agent_v1',
        aiWorkerId: gctx.principal.aiWorkerId,
        tokenId: gctx.principal.tokenId,
        route: input.route,
      },
      logContext: 'agent_v1.pre_disclosure',
    });
  } catch (err) {
    throw new AuditWriteError(err);
  }
}

async function readDailyUsage(q: Q, tenantId: string, bucketKind: string, dayKey: string): Promise<number> {
  const row = (await q(
    `select used_count from rock.ai_worker_usage
      where tenant_id = $1 and bucket_kind = $2 and bucket_key = $3`,
    [tenantId, bucketKind, dayKey],
  )).rows[0];
  return row ? Number(row.used_count) : 0;
}

async function addDailyUsage(q: Q, tenantId: string, bucketKind: string, dayKey: string, delta: number, now: Date): Promise<number> {
  if (delta <= 0) return readDailyUsage(q, tenantId, bucketKind, dayKey);
  const row = (await q(
    `insert into rock.ai_worker_usage (tenant_id, bucket_kind, bucket_key, used_count, updated_at)
     values ($1, $2, $3, $4, $5::timestamptz)
     on conflict (tenant_id, bucket_kind, bucket_key) do update
       set used_count = rock.ai_worker_usage.used_count + $4,
           updated_at = $5::timestamptz
     returning used_count`,
    [tenantId, bucketKind, dayKey, delta, now.toISOString()],
  )).rows[0];
  return Number(row.used_count);
}

function isoDateOnly(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

function isoTs(v: unknown): string {
  return (v instanceof Date ? v : new Date(String(v))).toISOString();
}

type ContextSnapshot = {
  deal: {
    id: string;
    name: string;
    accountId: string;
    stage: string;
    closeDate: string;
    nextStep: string;
    nextStepDueDate: string | null;
    ownerId: string;
    version: number;
    lastContactAtText: string | null;
  };
  fingerprint: string;
  returnedDocs: Array<{ ref: string; id: string; version: number }>;
  returnedActivities: Array<{ ref: string; id: number; bodySha256: string }>;
  docPayloads: Array<{ ref: string; id: string; version: number; updatedAt: string; text: string }>;
  activityPayloads: Array<{ ref: string; id: number; kind: string; createdAt: string; body: string }>;
  docsTruncated: boolean;
  activitiesTruncated: boolean;
};

/**
 * ADR-0008 §2.6: reads the locked deal, ALL documents (including archived for fingerprint),
 * ALL 4-kind activities, and the latest owner-change event ID with DB microsecond precision.
 * Computes the deterministic SHA-256 fingerprint WITHOUT next_step or next_step_due_date.
 */
async function computeDealContextSnapshot(q: Q, tenantId: string, dealId: string): Promise<ContextSnapshot | null> {
  const deal = (await q(
    `select d.id, d.name, d.account_id, d.stage, d.close_date::text as close_date,
            d.next_step, d.next_step_due_date::text as next_step_due_date,
            d.owner_id, d.version,
            case when d.last_contact_at is null then null
                 else to_char(d.last_contact_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
            end as last_contact_at_us
       from rock.deal d
      where d.tenant_id = $1 and d.id = $2 and d.archived_at is null`,
    [tenantId, dealId],
  )).rows[0];
  if (!deal) return null;

  const lastOwnerRow = (await q(
    `select max(id)::text as last_id
       from rock.deal_event
      where tenant_id = $1 and deal_id = $2 and kind = 'owner'`,
    [tenantId, dealId],
  )).rows[0];
  const lastOwnerEventId = lastOwnerRow?.last_id ? String(lastOwnerRow.last_id) : null;

  // Fetch ALL documents (archived included) in deterministic id order for the fingerprint.
  const allDocs = (await q(
    `select n.id, n.version, n.doc, n.archived_at,
            to_char(n.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at_us
       from rock.note_document n
      where n.tenant_id = $1 and n.deal_id = $2
      order by n.id asc`,
    [tenantId, dealId],
  )).rows as Array<Record<string, any>>;

  // Fetch ALL 4-kind activities in deterministic id order for the fingerprint.
  const allActivities = (await q(
    `select e.id::text as id_text, e.kind, e.body,
            to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_us
       from rock.deal_event e
      where e.tenant_id = $1 and e.deal_id = $2 and e.kind = any($3::text[])
      order by e.id asc`,
    [tenantId, dealId, [...DEAL_CONTEXT_ACTIVITY_KINDS]],
  )).rows as Array<Record<string, any>>;

  const fingerprintMaterial = {
    v: 1,
    deal: {
      name: String(deal.name ?? ''),
      accountId: String(deal.account_id),
      stage: String(deal.stage),
      closeDate: isoDateOnly(deal.close_date) ?? '',
      ownerId: String(deal.owner_id),
      lastContactAt: deal.last_contact_at_us ? String(deal.last_contact_at_us) : null,
    },
    lastOwnerEventId,
    documents: allDocs.map((d) => ({
      id: String(d.id),
      version: Number(d.version),
      archived: d.archived_at !== null && d.archived_at !== undefined,
    })),
    activities: allActivities.map((a) => ({
      id: String(a.id_text),
      bodySha256: sha256Hex(String(a.body ?? '')),
    })),
  };
  const fingerprint = sha256Hex(canonicalJson(fingerprintMaterial));

  // Unarchived docs ordered newest-first for return (capped at 50).
  const activeDocs = allDocs
    .filter((d) => d.archived_at === null || d.archived_at === undefined)
    .sort((a, b) => {
      const cmp = String(b.updated_at_us).localeCompare(String(a.updated_at_us));
      return cmp !== 0 ? cmp : String(b.id).localeCompare(String(a.id));
    });
  const docsTruncated = activeDocs.length > AGENT_V1_CONTEXT_MAX_DOCS;
  const slicedDocs = activeDocs.slice(0, AGENT_V1_CONTEXT_MAX_DOCS);

  // Activities ordered newest-first for return (capped at 100).
  const newestActivities = [...allActivities].sort((a, b) => {
    const cmp = String(b.created_at_us).localeCompare(String(a.created_at_us));
    if (cmp !== 0) return cmp;
    return BigInt(b.id_text) > BigInt(a.id_text) ? 1 : BigInt(b.id_text) < BigInt(a.id_text) ? -1 : 0;
  });
  const activitiesTruncated = newestActivities.length > AGENT_V1_CONTEXT_MAX_ACTIVITIES;
  const slicedActivities = newestActivities.slice(0, AGENT_V1_CONTEXT_MAX_ACTIVITIES);

  return {
    deal: {
      id: String(deal.id),
      name: String(deal.name ?? ''),
      accountId: String(deal.account_id),
      stage: String(deal.stage),
      closeDate: isoDateOnly(deal.close_date) ?? '',
      nextStep: String(deal.next_step ?? ''),
      nextStepDueDate: isoDateOnly(deal.next_step_due_date),
      ownerId: String(deal.owner_id),
      version: Number(deal.version),
      lastContactAtText: deal.last_contact_at_us ? String(deal.last_contact_at_us) : null,
    },
    fingerprint,
    returnedDocs: slicedDocs.map((d) => ({
      ref: `note_document:${String(d.id)}`,
      id: String(d.id),
      version: Number(d.version),
    })),
    returnedActivities: slicedActivities.map((a) => ({
      ref: `deal_event:${String(a.id_text)}`,
      id: Number(a.id_text),
      bodySha256: sha256Hex(String(a.body ?? '')),
    })),
    docPayloads: slicedDocs.map((d) => ({
      ref: `note_document:${String(d.id)}`,
      id: String(d.id),
      version: Number(d.version),
      updatedAt: String(d.updated_at_us),
      text: extractDocumentText(d.doc),
    })),
    activityPayloads: slicedActivities.map((a) => ({
      ref: `deal_event:${String(a.id_text)}`,
      id: Number(a.id_text),
      kind: String(a.kind),
      createdAt: String(a.created_at_us),
      body: String(a.body ?? ''),
    })),
    docsTruncated,
    activitiesTruncated,
  };
}

async function isDealInScope(q: Q, principal: AiWorkerPrincipal, dealId: string, dbNowIso: string): Promise<boolean> {
  const row = (await q(
    `with ${aiWorkerVisibleDealsCte('$3::timestamptz')}
     select 1 from aw_v where id = $4::uuid`,
    [principal.tenantId, principal.aiWorkerId, dbNowIso, dealId],
  )).rows[0];
  return Boolean(row);
}

function parseCitedRefs(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (raw.length > AGENT_V1_CONTEXT_MAX_DOCS + AGENT_V1_CONTEXT_MAX_ACTIVITIES) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') return null;
    if (!/^(?:note_document:[0-9a-f-]{36}|deal_event:[1-9][0-9]*)$/i.test(item)) return null;
    const normalized = item.startsWith('note_document:')
      ? `note_document:${item.slice('note_document:'.length).toLowerCase()}`
      : item;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function parseDraftBody(raw: unknown): {
  ok: true;
  dealId: string;
  effectKind: 'deal.update' | 'task.create';
  proposedValues: Record<string, unknown>;
  contextId: string;
  citedRefs: string[];
} | { ok: false; status: number; code: string; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, status: 422, code: 'VALIDATION_ERROR', error: '入力は JSON オブジェクトで指定してください。' };
  }
  for (const k of Object.keys(raw)) {
    if (!DRAFT_SUBMIT_KEYS.has(k)) {
      return { ok: false, status: 422, code: 'UNKNOWN_FIELD', error: '許可されていない項目が含まれています。' };
    }
  }
  if (typeof raw.dealId !== 'string' || !isUuid(raw.dealId)) {
    return { ok: false, status: 422, code: 'VALIDATION_ERROR', error: 'dealId は UUID で指定してください。' };
  }
  if (raw.effectKind !== 'deal.update' && raw.effectKind !== 'task.create') {
    return { ok: false, status: 422, code: 'VALIDATION_ERROR', error: 'effectKind は deal.update または task.create を指定してください。' };
  }
  if (!isPlainObject(raw.proposedValues)) {
    return { ok: false, status: 422, code: 'VALIDATION_ERROR', error: 'proposedValues はオブジェクトで指定してください。' };
  }
  if (typeof raw.contextId !== 'string' || !isUuid(raw.contextId)) {
    return { ok: false, status: 422, code: 'VALIDATION_ERROR', error: 'contextId は UUID で指定してください。' };
  }
  const citedRefs = parseCitedRefs(raw.citedRefs);
  if (citedRefs === null) {
    return { ok: false, status: 422, code: 'INVALID_CITED_REF', error: 'citedRefs の形式が正しくありません。' };
  }
  return {
    ok: true,
    dealId: raw.dealId.toLowerCase(),
    effectKind: raw.effectKind,
    proposedValues: raw.proposedValues,
    contextId: raw.contextId.toLowerCase(),
    citedRefs,
  };
}

async function isExpiredAt(q: Q, expiresAt: Date | string, nowUs: string): Promise<boolean> {
  const tsText = expiresAt instanceof Date ? expiresAt.toISOString() : String(expiresAt);
  const r = (await q('select ($1::timestamptz <= $2::timestamptz) as expired', [tsText, nowUs])).rows[0] as { expired: boolean };
  return r.expired === true;
}

async function formatDraftStatus(q: Q, row: Record<string, any>, nowUs: string): Promise<{ draftId: string; status: string; reasonCode: string | null }> {
  const status = String(row.status);
  if (status === 'open' && await isExpiredAt(q, row.expires_at, nowUs)) {
    return { draftId: String(row.id), status: 'expired', reasonCode: 'EXPIRED' };
  }
  if (status === 'superseded') {
    return { draftId: String(row.id), status: 'superseded', reasonCode: 'HUMAN_REVISED' };
  }
  return {
    draftId: String(row.id),
    status,
    reasonCode: row.decision_reason_code ? String(row.decision_reason_code) : null,
  };
}

async function auditAgentProposalState(
  q: Q,
  gctx: AiWorkerGuardedContext,
  row: Record<string, any>,
  action: string,
  result: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  try {
    await recordAudit(q, workerActor(gctx.principal), {
      actorLabel: gctx.principal.name,
      action,
      objectType: 'ai_proposal',
      objectId: String(row.id),
      detail: {
        effectKind: row.effect_kind,
        fields: [...(row.field_names ?? [])],
        originKind: 'agent',
        sponsorUserId: gctx.principal.activeSponsorUserId,
        result,
        ...extra,
      },
    });
  } catch (err) {
    throw new AuditWriteError(err);
  }
}

export function mountAgentV1(app: Hono<AppEnv>, db: Db): void {
  const gate = async (c: Context<AppEnv>): Promise<Response | null> => {
    if (!aiWorkerEnabled()) {
      c.header('Cache-Control', 'no-store');
      const errorId = newErrorId();
      c.header(ERROR_ID_HEADER, errorId);
      return c.json({ error: '見つかりません。', code: 'NOT_FOUND', retryable: false, errorId }, 404);
    }
    return null;
  };

  // 1. GET /api/agent/v1/deals — list stalled open deals assigned to this AI worker.
  app.get('/agent/v1/deals', async (c) => {
    const blocked = await gate(c);
    if (blocked) return blocked;

    const rawCursor = c.req.query('cursor');
    const rawLimit = c.req.query('limit');
    const result = await runAiWorkerGuardedTx(db, {
      rawToken: bearerToken(c),
      runId: runIdHeader(c),
      action: 'list',
      method: 'GET',
      path: '/api/agent/v1/deals',
      requireStage2Or3: true,
      handler: async (q, gctx) => {
        if (rawCursor !== undefined && rawCursor !== '' && !isUuid(rawCursor)) {
          return gctx.denyWithAudit(422, 'VALIDATION_ERROR', 'cursor は UUID で指定してください。', false);
        }
        const reqLimit = rawLimit === undefined || rawLimit === '' ? AGENT_V1_LIST_PAGE_MAX : Number(rawLimit);
        if (!Number.isInteger(reqLimit) || reqLimit < 1 || reqLimit > AGENT_V1_LIST_PAGE_MAX) {
          return gctx.denyWithAudit(422, 'VALIDATION_ERROR', 'limit は 1〜50 の整数で指定してください。', false);
        }

        const used = await readDailyUsage(q, gctx.principal.tenantId, 'day_list', gctx.clock.dayKey);
        const remaining = AGENT_V1_DAILY_LIST_LIMIT - used;
        if (remaining <= 0) {
          return gctx.denyWithAudit(429, 'DAILY_LIMIT_REACHED', '本日の商談一覧の上限（のべ200件）に達しました。', true);
        }
        const fetchLimit = Math.min(reqLimit, remaining);
        const cursor = rawCursor && rawCursor.trim() ? rawCursor.trim().toLowerCase() : null;
        const rows = (await q(
          `with ${aiWorkerVisibleDealsCte('$3::timestamptz')}
           select id, name, stage, owner_id, quiet_days
             from aw_v
            ${cursor ? 'where id > $4::uuid' : ''}
            order by id asc
            limit $${cursor ? 5 : 4}`,
          cursor
            ? [gctx.principal.tenantId, gctx.principal.aiWorkerId, gctx.clock.nowUs, cursor, fetchLimit + 1]
            : [gctx.principal.tenantId, gctx.principal.aiWorkerId, gctx.clock.nowUs, fetchLimit + 1],
        )).rows as Array<Record<string, any>>;

        const hasMore = rows.length > fetchLimit;
        const pageRows = rows.slice(0, fetchLimit);
        const items = pageRows.map((r) => ({
          id: String(r.id),
          name: String(r.name),
          stage: String(r.stage),
          ownerId: String(r.owner_id),
          stalledDays: Number(r.quiet_days),
        }));
        const dealIds = items.map((r) => r.id);
        await addDailyUsage(q, gctx.principal.tenantId, 'day_list', gctx.clock.dayKey, items.length, gctx.clock.now);

        await auditAiWorkerPreDisclosure(q, gctx, {
          action: 'ai_worker.list',
          objectType: 'ai_worker',
          objectId: gctx.principal.aiWorkerId,
          targetKind: 'deal_list',
          targetObjectType: 'deal',
          ids: dealIds,
          count: items.length,
          route: '/api/agent/v1/deals',
        });

        const nextCursor = hasMore && items.length > 0 ? items[items.length - 1]!.id : null;
        return { ok: true, status: 200, body: { deals: items, hasMore, nextCursor } };
      },
    });
    return sendResult(c, result);
  });

  // 2. GET /api/agent/v1/deals/:id/context — read context and mint a 24-hour contextId + fingerprint.
  app.get('/agent/v1/deals/:id/context', async (c) => {
    const blocked = await gate(c);
    if (blocked) return blocked;

    const rawDealId = c.req.param('id') ?? '';
    const dealId = isUuid(rawDealId) ? rawDealId.toLowerCase() : null;
    const result = await runAiWorkerGuardedTx(db, {
      rawToken: bearerToken(c),
      runId: runIdHeader(c),
      action: 'context',
      method: 'GET',
      path: '/api/agent/v1/deals/:id/context',
      requireStage2Or3: true,
      lockTargets: async (q, principal) => {
        if (!dealId) return { dealLocked: false, nextStepRestricted: false };
        // Lock order: deal FOR UPDATE -> access_policy_override FOR SHARE, all BEFORE readDbClock() (ADR-0008 §2.6 / §2.9).
        const r = await q(
          `select d.id from rock.deal d
             join rock.ai_worker_assignment awa
               on awa.tenant_id = d.tenant_id and awa.ai_worker_id = $2 and awa.sales_user_id = d.owner_id
            where d.tenant_id = $1 and d.id = $3::uuid and d.archived_at is null
            for update of d`,
          [principal.tenantId, principal.aiWorkerId, dealId],
        );
        const dealLocked = Boolean(r.rows[0]);
        const nextStepRestricted = dealLocked ? await readNextStepDeniedForTenantInTx(q, principal.tenantId) : false;
        return { dealLocked, nextStepRestricted };
      },
      handler: async (q, gctx, locked) => {
        if (!dealId || !locked.dealLocked) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '商談が見つかりません。', false);
        }
        const inScope = await isDealInScope(q, gctx.principal, dealId, gctx.clock.nowUs);
        if (!inScope) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '商談が見つかりません。', false);
        }
        const used = await readDailyUsage(q, gctx.principal.tenantId, 'day_context', gctx.clock.dayKey);
        if (used >= AGENT_V1_DAILY_CONTEXT_LIMIT) {
          return gctx.denyWithAudit(429, 'DAILY_LIMIT_REACHED', '本日の商談経緯の取得上限（200回）に達しました。', true);
        }

        const nextStepRestricted = locked.nextStepRestricted;
        const snap = await computeDealContextSnapshot(q, gctx.principal.tenantId, dealId);
        if (!snap) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '商談が見つかりません。', false);
        }

        const insertedCtx = (await q(
          `insert into rock.ai_worker_context
             (tenant_id, ai_worker_id, deal_id, deal_owner_id, deal_version, read_at, expires_at,
              fingerprint, returned_docs, returned_activities, docs_truncated, activities_truncated)
           values ($1,$2,$3,$4,$5,$6::timestamptz,$6::timestamptz + make_interval(hours => $7::int),$8,$9::jsonb,$10::jsonb,$11,$12)
           returning id`,
          [
            gctx.principal.tenantId,
            gctx.principal.aiWorkerId,
            dealId,
            snap.deal.ownerId,
            snap.deal.version,
            gctx.clock.nowUs,
            AGENT_V1_CONTEXT_TTL_HOURS,
            snap.fingerprint,
            JSON.stringify(snap.returnedDocs),
            JSON.stringify(snap.returnedActivities),
            snap.docsTruncated,
            snap.activitiesTruncated,
          ],
        )).rows[0] as { id: string };
        const contextId = String(insertedCtx.id);

        await addDailyUsage(q, gctx.principal.tenantId, 'day_context', gctx.clock.dayKey, 1, gctx.clock.now);

        await auditAiWorkerPreDisclosure(q, gctx, {
          action: 'ai_worker.context',
          objectType: 'deal',
          objectId: dealId,
          targetKind: 'deal_context',
          targetObjectType: 'deal',
          ids: [dealId],
          count: 1 + snap.docPayloads.length + snap.activityPayloads.length,
          documentIds: snap.docPayloads.map((d) => d.id),
          activityIds: snap.activityPayloads.map((a) => a.id),
          contextId,
          route: '/api/agent/v1/deals/:id/context',
        });

        const dealDto: Record<string, unknown> = {
          name: snap.deal.name,
          stage: snap.deal.stage,
          closeDate: snap.deal.closeDate,
          nextStepRestricted,
        };
        if (!nextStepRestricted) {
          dealDto.nextStep = snap.deal.nextStep;
          dealDto.nextStepDueDate = snap.deal.nextStepDueDate;
        }

        // Response shape matches ADR-0008 §2.5 strictly (readAt, expiresAt, and doc version stay internal in DB).
        return {
          ok: true,
          status: 200,
          body: {
            contextId,
            deal: dealDto,
            documents: snap.docPayloads.map((d) => ({
              kind: 'note_document',
              id: d.id,
              updatedAt: d.updatedAt,
              text: d.text,
            })),
            activities: snap.activityPayloads.map((a) => ({
              kind: a.kind,
              id: a.id,
              createdAt: a.createdAt,
              body: a.body,
            })),
            truncated: {
              documents: snap.docsTruncated,
              activities: snap.activitiesTruncated,
            },
          },
        };
      },
    });
    return sendResult(c, result);
  });

  // 3. POST /api/agent/v1/drafts — save one draft proposal per call.
  app.post('/agent/v1/drafts', async (c) => {
    const blocked = await gate(c);
    if (blocked) return blocked;

    const rawIdemKey = (c.req.header('idempotency-key') ?? '').trim();
    let parsedRawBody: unknown = undefined;
    let jsonParseFailed = false;
    try {
      const txt = await c.req.text();
      parsedRawBody = txt.trim() ? JSON.parse(txt) : undefined;
    } catch {
      jsonParseFailed = true;
    }
    const parsedInput = jsonParseFailed ? null : parseDraftBody(parsedRawBody);
    const dealIdForLock = parsedInput && parsedInput.ok ? parsedInput.dealId : null;

    const result = await runAiWorkerGuardedTx(db, {
      rawToken: bearerToken(c),
      runId: runIdHeader(c),
      action: 'submit',
      method: 'POST',
      path: '/api/agent/v1/drafts',
      requireStage2Or3: true,
      lockTargets: async (q, principal) => {
        if (!dealIdForLock) return { proposals: [] as Record<string, any>[], dealLocked: false, nextStepRestricted: false };
        // Lock order (ADR-0008 §2.9 / §2.10): proposal rows (id ASC) -> deal row FOR UPDATE -> access_policy_override FOR SHARE,
        // all BEFORE readDbClock().
        const proposals = (await q(
          `select *,
                  to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as expires_at_us
             from rock.ai_change_proposal
            where tenant_id = $1 and target_id = $2::uuid and origin_kind = 'agent' and status = 'open'
            order by id asc
            for update`,
          [principal.tenantId, dealIdForLock],
        )).rows as Record<string, any>[];
        const dealRow = (await q(
          `select d.id from rock.deal d
             join rock.ai_worker_assignment awa
               on awa.tenant_id = d.tenant_id and awa.ai_worker_id = $2 and awa.sales_user_id = d.owner_id
            where d.tenant_id = $1 and d.id = $3::uuid and d.archived_at is null
            for update of d`,
          [principal.tenantId, principal.aiWorkerId, dealIdForLock],
        )).rows[0];
        const dealLocked = Boolean(dealRow);
        const nextStepRestricted = dealLocked ? await readNextStepDeniedForTenantInTx(q, principal.tenantId) : false;
        return { proposals, dealLocked, nextStepRestricted };
      },
      handler: async (q, gctx, locked) => {
        if (!rawIdemKey || !IDEMPOTENCY_KEY_RE.test(rawIdemKey)) {
          return gctx.denyWithAudit(422, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key ヘッダーを1〜200文字の印字可能ASCII文字で指定してください。', false);
        }
        if (jsonParseFailed) {
          return gctx.denyWithAudit(400, 'INVALID_JSON', '入力を読み取れません。', false);
        }
        if (!parsedInput || !parsedInput.ok) {
          return gctx.denyWithAudit(
            parsedInput ? parsedInput.status : 422,
            parsedInput ? parsedInput.code : 'VALIDATION_ERROR',
            parsedInput ? parsedInput.error : '入力が正しくありません。',
            false,
          );
        }
        if (!locked.dealLocked) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '商談が見つかりません。', false);
        }
        const inScope = await isDealInScope(q, gctx.principal, parsedInput.dealId, gctx.clock.nowUs);
        if (!inScope) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '商談が見つかりません。', false);
        }

        const idempotencyKeyHash = sha256Hex(rawIdemKey);
        const requestHash = sha256Hex(canonicalJson({
          dealId: parsedInput.dealId,
          effectKind: parsedInput.effectKind,
          proposedValues: parsedInput.proposedValues,
          contextId: parsedInput.contextId,
          citedRefs: [...parsedInput.citedRefs].sort(),
        }));

        // Step 2 (ADR-0008 §2.7): idempotency check BEFORE context expiry, fingerprint, or daily limit.
        const existingIdem = (await q(
          `select request_hash, proposal_id, deal_id, response_status, initial_proposal_status
             from rock.ai_worker_idempotency
            where tenant_id = $1 and ai_worker_id = $2 and operation = 'draft.submit' and idempotency_key_hash = $3`,
          [gctx.principal.tenantId, gctx.principal.aiWorkerId, idempotencyKeyHash],
        )).rows[0] as Record<string, any> | undefined;
        if (existingIdem) {
          if (String(existingIdem.request_hash) !== requestHash) {
            return gctx.denyWithAudit(409, 'IDEMPOTENCY_KEY_CONFLICT', '同じ Idempotency-Key で異なる内容の要求は受け付けられません。', false);
          }
          const proposalId = String(existingIdem.proposal_id);
          const initialStatus = String(existingIdem.initial_proposal_status);
          // On replay: emit ONLY pre-disclosure audit (never duplicate creation audit or daily usage).
          await auditAiWorkerPreDisclosure(q, gctx, {
            action: 'ai_worker.submit_replay',
            objectType: 'ai_proposal',
            objectId: proposalId,
            targetKind: 'draft_submit_replay',
            targetObjectType: 'deal',
            ids: [String(existingIdem.deal_id), proposalId],
            count: 1,
            proposalStatus: initialStatus,
            route: '/api/agent/v1/drafts',
          });
          return {
            ok: true,
            status: Number(existingIdem.response_status),
            body: { draftId: proposalId, status: initialStatus },
          };
        }

        // Step 3 (new submission only):
        // Deal.next_step read restriction was already locked & read BEFORE readDbClock() (ADR-0008 v1.2 / Q9 / §2.9).
        const nextStepRestricted = locked.nextStepRestricted;
        if (parsedInput.effectKind === 'deal.update' && nextStepRestricted) {
          return gctx.denyWithAudit(403, 'FIELD_NOT_AVAILABLE', 'このテナントでは次の一手の制限により商談更新の下書きを作成できません。', false);
        }

        // Validate proposedValues with the shared ADR-0007 validator.
        let normalizedValues: Record<string, unknown>;
        try {
          normalizedValues = validateProposalValues(parsedInput.effectKind, parsedInput.proposedValues, gctx.clock.todayIso);
        } catch (e: any) {
          return gctx.denyWithAudit(422, e?.code ?? 'INVALID_VALUE', e?.message ?? '提案値が正しくありません。', false);
        }
        const fieldNames = Object.keys(normalizedValues).sort();
        if (fieldNames.length === 0) {
          return gctx.denyWithAudit(422, 'INVALID_VALUE', '提案項目を1つ以上指定してください。', false);
        }

        // Load and verify contextId (belongs to this worker and deal, unexpired at DB microsecond precision).
        const ctxRow = (await q(
          `select id, deal_owner_id, deal_version, read_at, fingerprint, returned_docs, returned_activities,
                  (expires_at <= $5::timestamptz) as is_expired
             from rock.ai_worker_context
            where tenant_id = $1 and ai_worker_id = $2 and deal_id = $3::uuid and id = $4::uuid`,
          [gctx.principal.tenantId, gctx.principal.aiWorkerId, parsedInput.dealId, parsedInput.contextId, gctx.clock.nowUs],
        )).rows[0] as Record<string, any> | undefined;
        if (!ctxRow) {
          return gctx.denyWithAudit(404, 'CONTEXT_NOT_FOUND', '指定された経緯の番号が見つかりません。', false);
        }
        if (ctxRow.is_expired === true) {
          return gctx.denyWithAudit(410, 'CONTEXT_EXPIRED', '経緯の番号の有効期限が切れています。', false);
        }

        const returnedDocs = Array.isArray(ctxRow.returned_docs) ? ctxRow.returned_docs as Array<{ ref: string; id: string; version: number }> : [];
        const returnedActivities = Array.isArray(ctxRow.returned_activities) ? ctxRow.returned_activities as Array<{ ref: string; id: number; bodySha256: string }> : [];
        const allowedRefSet = new Set<string>([
          ...returnedDocs.map((d) => String(d.ref)),
          ...returnedActivities.map((a) => String(a.ref)),
        ]);
        for (const ref of parsedInput.citedRefs) {
          if (!allowedRefSet.has(ref)) {
            return gctx.denyWithAudit(422, 'INVALID_CITED_REF', '返却していない記録または別商談の記録は根拠に指定できません。', false);
          }
        }

        // Recompute deal snapshot & fingerprint under the already-held deal FOR UPDATE lock.
        const snap = await computeDealContextSnapshot(q, gctx.principal.tenantId, parsedInput.dealId);
        if (!snap) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '商談が見つかりません。', false);
        }

        // ADR-0008 §2.6: verify deal version (and owner) BEFORE deciding whether to replace an open draft!
        if (snap.deal.version !== Number(ctxRow.deal_version) || snap.deal.ownerId !== String(ctxRow.deal_owner_id)) {
          return gctx.denyWithAudit(409, 'STALE_CONTEXT', '経緯取得後に商談が更新されたため、下書きを保存できません。', false);
        }
        if (snap.fingerprint !== String(ctxRow.fingerprint)) {
          return gctx.denyWithAudit(409, 'CONTEXT_FINGERPRINT_MISMATCH', '経緯取得後に商談の関連情報が変更されたため、下書きを保存できません。', false);
        }

        // Check currently open agent drafts for this deal/effectKind (expire stale open rows first, microsecond precision).
        let openSameEffect: Record<string, any> | undefined;
        const activeOpenProposals: Record<string, any>[] = [];
        for (const p of locked.proposals) {
          const isExp = await isExpiredAt(q, p.expires_at_us ?? p.expires_at, gctx.clock.nowUs);
          if (isExp) {
            if (String(p.effect_kind) === parsedInput.effectKind) {
              const expRow = (await q(
                `update rock.ai_change_proposal
                    set status = 'expired', decided_at = clock_timestamp(), updated_at = clock_timestamp(),
                        retention_until = expires_at + make_interval(days => $3::int)
                  where tenant_id = $1 and id = $2 and status = 'open'
                  returning id, effect_kind, field_names`,
                [gctx.principal.tenantId, p.id, PROPOSAL_UNJUDGED_RETENTION_DAYS],
              )).rows[0];
              if (expRow) await auditAgentProposalState(q, gctx, expRow, 'ai_proposal.expired', 'expired');
            }
            continue;
          }
          activeOpenProposals.push(p);
          if (String(p.effect_kind) === parsedInput.effectKind) {
            openSameEffect = p;
          }
        }

        let replacedConflictRow: Record<string, any> | undefined;
        if (openSameEffect) {
          const isHumanRevised = openSameEffect.created_by !== null || openSameEffect.derived_from_id !== null;
          if (isHumanRevised) {
            return gctx.denyWithAudit(409, 'HUMAN_REVISION_EXISTS', '人が修正した下書きが開いているため、上書きできません。', false);
          }
          const openEv = isPlainObject(openSameEffect.evidence) ? openSameEffect.evidence : {};
          const samePremise = String(openEv.fingerprint ?? '') === snap.fingerprint
            && (parsedInput.effectKind !== 'deal.update' || Number(openSameEffect.base_version) === snap.deal.version);
          if (samePremise) {
            return gctx.denyWithAudit(409, 'DRAFT_ALREADY_OPEN', '同じ前提の下書きがすでに開いています。', false);
          }
          replacedConflictRow = openSameEffect;
        }

        // 14-day cooldown after human reject or apply — evaluated entirely in PostgreSQL microsecond precision.
        // Lifted only after 14 days elapsed OR when last_contact_at is strictly AFTER the decision timestamp.
        const cooldownRow = (await q(
          `select ($4::timestamptz < coalesce(applied_at, decided_at) + make_interval(days => $5::int)) as in_cooldown,
                  exists (
                    select 1 from rock.deal d
                     where d.tenant_id = $1 and d.id = $2::uuid
                       and d.last_contact_at is not null
                       and d.last_contact_at > coalesce(p.applied_at, p.decided_at)
                  ) as lifted
             from rock.ai_change_proposal p
            where p.tenant_id = $1 and p.target_id = $2::uuid and p.effect_kind = $3
              and p.origin_kind = 'agent' and p.status in ('rejected', 'applied')
              and coalesce(p.applied_at, p.decided_at) is not null
            order by coalesce(p.applied_at, p.decided_at) desc, p.id desc
            limit 1`,
          [gctx.principal.tenantId, parsedInput.dealId, parsedInput.effectKind, gctx.clock.nowUs, AGENT_V1_COOLDOWN_DAYS],
        )).rows[0] as { in_cooldown: boolean; lifted: boolean } | undefined;
        if (cooldownRow && cooldownRow.in_cooldown && !cooldownRow.lifted) {
          return gctx.denyWithAudit(409, 'DRAFT_COOLDOWN_ACTIVE', '直近の却下または確定から14日経過するか新しい顧客接触があるまで、同じ種別の下書きは保存できません。', false);
        }

        // D3 / D5 / D25 duplicate checks against the deal owner's tasks, current next_step, and open agent deal.update.
        if (parsedInput.effectKind === 'task.create') {
          const titleKey = normalizeComparableText(String(normalizedValues.title ?? ''));
          const ownerTasks = (await q(
            `select title from rock.task
              where tenant_id = $1 and deal_id = $2::uuid and assignee_id = $3::uuid
                and status = 'open' and archived_at is null`,
            [gctx.principal.tenantId, parsedInput.dealId, snap.deal.ownerId],
          )).rows as Array<{ title: string }>;
          if (ownerTasks.some((t) => normalizeComparableText(String(t.title ?? '')) === titleKey)) {
            return gctx.denyWithAudit(409, 'DUPLICATE_TASK', '同じ名前の未完了タスクがすでに存在します。', false);
          }
          if (!nextStepRestricted && snap.deal.nextStep && normalizeComparableText(snap.deal.nextStep) === titleKey) {
            return gctx.denyWithAudit(409, 'DUPLICATE_TASK', '現在の次の一手と同じ内容のタスクは作成できません。', false);
          }
          const openDealUpdate = activeOpenProposals.find((p) => String(p.effect_kind) === 'deal.update');
          if (openDealUpdate && isPlainObject(openDealUpdate.proposed_values) && typeof openDealUpdate.proposed_values.next_step === 'string') {
            if (!nextStepRestricted && normalizeComparableText(openDealUpdate.proposed_values.next_step) === titleKey) {
              return gctx.denyWithAudit(409, 'DUPLICATE_TASK', '提示中の次の一手と同じ内容のタスクは作成できません。', false);
            }
          }
        } else {
          // deal.update must change at least one requested field relative to current deal values.
          const sameNextStep = !Object.hasOwn(normalizedValues, 'next_step')
            || normalizeComparableText(String(normalizedValues.next_step ?? '')) === normalizeComparableText(snap.deal.nextStep);
          const sameDue = !Object.hasOwn(normalizedValues, 'next_step_due_date')
            || (normalizedValues.next_step_due_date ?? null) === (snap.deal.nextStepDueDate ?? null);
          if (sameNextStep && sameDue) {
            return gctx.denyWithAudit(422, 'NO_CHANGES', '現在の商談の値と同じ下書きは保存できません。', false);
          }
        }

        // Daily submit cap (new saves only; replays and denials do not count).
        const usedSubmit = await readDailyUsage(q, gctx.principal.tenantId, 'day_submit', gctx.clock.dayKey);
        if (usedSubmit >= AGENT_V1_DAILY_SUBMIT_LIMIT) {
          return gctx.denyWithAudit(429, 'DAILY_LIMIT_REACHED', '本日の下書き保存上限（30件）に達しました。', true);
        }

        // Close stale-premise AI draft as conflict BEFORE inserting the replacement (ADR-0008 §2.7).
        if (replacedConflictRow) {
          const closed = (await q(
            `update rock.ai_change_proposal
                set status = 'conflict', decided_at = clock_timestamp(), updated_at = clock_timestamp(),
                    retention_until = clock_timestamp() + make_interval(days => $3::int)
              where tenant_id = $1 and id = $2 and status = 'open'
              returning id, effect_kind, field_names`,
            [gctx.principal.tenantId, replacedConflictRow.id, PROPOSAL_UNJUDGED_RETENTION_DAYS],
          )).rows[0];
          if (closed) await auditAgentProposalState(q, gctx, closed, 'ai_proposal.conflict', 'conflict', { replacedBy: 'new_agent_draft' });
        }

        const baseValues: Record<string, unknown> = {};
        if (parsedInput.effectKind === 'deal.update') {
          if (Object.hasOwn(normalizedValues, 'next_step')) baseValues.next_step = snap.deal.nextStep;
          if (Object.hasOwn(normalizedValues, 'next_step_due_date')) baseValues.next_step_due_date = snap.deal.nextStepDueDate;
        }
        const evidence = {
          contextId: parsedInput.contextId,
          readAt: isoTs(ctxRow.read_at),
          fingerprint: snap.fingerprint,
          returnedRefs: [
            ...returnedDocs.map((d) => ({ ref: String(d.ref), id: String(d.id), version: Number(d.version) })),
            ...returnedActivities.map((a) => ({ ref: String(a.ref), id: Number(a.id), bodySha256: String(a.bodySha256) })),
          ],
          citedRefs: [...parsedInput.citedRefs].sort(),
        };
        const generator = {
          source: 'agent',
          schemaVersion: 1,
          roleName: gctx.principal.roleName,
        };
        const inserted = (await q(
          `insert into rock.ai_change_proposal
             (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values,
              evidence, field_names, generator, origin_kind, ai_worker_id, human_edited_fields, status, expires_at, created_by)
           values ($1,'deal',$2::uuid,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::text[],$9::jsonb,'agent',$10::uuid,'{}'::text[],'open',$11::timestamptz + make_interval(days => $12::int),null)
           returning id, effect_kind, field_names, status`,
          [
            gctx.principal.tenantId,
            parsedInput.dealId,
            parsedInput.effectKind,
            snap.deal.version,
            JSON.stringify(baseValues),
            JSON.stringify(normalizedValues),
            JSON.stringify(evidence),
            fieldNames,
            JSON.stringify(generator),
            gctx.principal.aiWorkerId,
            gctx.clock.nowUs,
            PROPOSAL_EXPIRY_DAYS,
          ],
        )).rows[0] as { id: string; effect_kind: string; field_names: string[]; status: string };
        const draftId = String(inserted.id);

        await q(
          `insert into rock.ai_worker_idempotency
             (tenant_id, ai_worker_id, operation, idempotency_key_hash, request_hash, proposal_id, deal_id, response_status, initial_proposal_status)
           values ($1,$2::uuid,'draft.submit',$3,$4,$5::uuid,$6::uuid,201,'open')`,
          [gctx.principal.tenantId, gctx.principal.aiWorkerId, idempotencyKeyHash, requestHash, draftId, parsedInput.dealId],
        );

        await addDailyUsage(q, gctx.principal.tenantId, 'day_submit', gctx.clock.dayKey, 1, gctx.clock.now);
        await auditAgentProposalState(q, gctx, inserted, 'ai_proposal.created', 'created', {
          contextId: parsedInput.contextId,
          ...(replacedConflictRow ? { replacedProposalId: String(replacedConflictRow.id) } : {}),
        });
        await auditAiWorkerPreDisclosure(q, gctx, {
          action: 'ai_worker.submit',
          objectType: 'ai_proposal',
          objectId: draftId,
          targetKind: 'draft_submit',
          targetObjectType: 'deal',
          ids: [parsedInput.dealId, draftId],
          count: 1,
          contextId: parsedInput.contextId,
          proposalStatus: 'open',
          route: '/api/agent/v1/drafts',
        });

        return { ok: true, status: 201, body: { draftId, status: 'open' } };
      },
    });
    return sendResult(c, result);
  });

  // 4a. GET /api/agent/v1/drafts/:id — status lookup by draft ID.
  app.get('/agent/v1/drafts/:id', async (c) => {
    const blocked = await gate(c);
    if (blocked) return blocked;

    const rawId = c.req.param('id') ?? '';
    const draftId = isUuid(rawId) ? rawId.toLowerCase() : null;
    const result = await runAiWorkerGuardedTx(db, {
      rawToken: bearerToken(c),
      runId: runIdHeader(c),
      action: 'status',
      method: 'GET',
      path: '/api/agent/v1/drafts/:id',
      requireStage2Or3: true,
      handler: async (q, gctx) => {
        if (!draftId) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '下書きが見つかりません。', false);
        }
        const used = await readDailyUsage(q, gctx.principal.tenantId, 'day_status', gctx.clock.dayKey);
        if (used >= AGENT_V1_DAILY_STATUS_LIMIT) {
          return gctx.denyWithAudit(429, 'DAILY_LIMIT_REACHED', '本日の下書き照会の上限（200回）に達しました。', true);
        }
        const row = (await q(
          `select p.id, p.target_id, p.status, p.decision_reason_code,
                  to_char(p.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as expires_at
             from rock.ai_change_proposal p
            where p.tenant_id = $1 and p.id = $2::uuid and p.origin_kind = 'agent'
              and p.ai_worker_id = $3::uuid and p.derived_from_id is null`,
          [gctx.principal.tenantId, draftId, gctx.principal.aiWorkerId],
        )).rows[0] as Record<string, any> | undefined;
        if (!row) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '下書きが見つかりません。', false);
        }
        const inScope = await isDealInScope(q, gctx.principal, String(row.target_id), gctx.clock.nowUs);
        if (!inScope) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '下書きが見つかりません。', false);
        }
        await addDailyUsage(q, gctx.principal.tenantId, 'day_status', gctx.clock.dayKey, 1, gctx.clock.now);
        const body = await formatDraftStatus(q, row, gctx.clock.nowUs);
        await auditAiWorkerPreDisclosure(q, gctx, {
          action: 'ai_worker.status',
          objectType: 'ai_proposal',
          objectId: body.draftId,
          targetKind: 'draft_status',
          targetObjectType: 'deal',
          ids: [String(row.target_id), body.draftId],
          count: 1,
          proposalStatus: body.status,
          route: '/api/agent/v1/drafts/:id',
        });
        return { ok: true, status: 200, body };
      },
    });
    return sendResult(c, result);
  });

  // 4b. GET /api/agent/v1/drafts — status lookup by Idempotency-Key header (never in URL).
  app.get('/agent/v1/drafts', async (c) => {
    const blocked = await gate(c);
    if (blocked) return blocked;

    const rawIdemKey = (c.req.header('idempotency-key') ?? '').trim();
    const result = await runAiWorkerGuardedTx(db, {
      rawToken: bearerToken(c),
      runId: runIdHeader(c),
      action: 'status',
      method: 'GET',
      path: '/api/agent/v1/drafts',
      requireStage2Or3: true,
      handler: async (q, gctx) => {
        if (!rawIdemKey || !IDEMPOTENCY_KEY_RE.test(rawIdemKey)) {
          return gctx.denyWithAudit(422, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key ヘッダーを指定してください。', false);
        }
        const used = await readDailyUsage(q, gctx.principal.tenantId, 'day_status', gctx.clock.dayKey);
        if (used >= AGENT_V1_DAILY_STATUS_LIMIT) {
          return gctx.denyWithAudit(429, 'DAILY_LIMIT_REACHED', '本日の下書き照会の上限（200回）に達しました。', true);
        }
        const idempotencyKeyHash = sha256Hex(rawIdemKey);
        const row = (await q(
          `select p.id, p.target_id, p.status, p.decision_reason_code,
                  to_char(p.expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as expires_at
             from rock.ai_worker_idempotency i
             join rock.ai_change_proposal p
               on p.tenant_id = i.tenant_id and p.id = i.proposal_id
            where i.tenant_id = $1 and i.ai_worker_id = $2::uuid
              and i.operation = 'draft.submit' and i.idempotency_key_hash = $3`,
          [gctx.principal.tenantId, gctx.principal.aiWorkerId, idempotencyKeyHash],
        )).rows[0] as Record<string, any> | undefined;
        if (!row) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '下書きが見つかりません。', false);
        }
        const inScope = await isDealInScope(q, gctx.principal, String(row.target_id), gctx.clock.nowUs);
        if (!inScope) {
          return gctx.denyWithAudit(404, 'NOT_FOUND', '下書きが見つかりません。', false);
        }
        await addDailyUsage(q, gctx.principal.tenantId, 'day_status', gctx.clock.dayKey, 1, gctx.clock.now);
        const body = await formatDraftStatus(q, row, gctx.clock.nowUs);
        await auditAiWorkerPreDisclosure(q, gctx, {
          action: 'ai_worker.status',
          objectType: 'ai_proposal',
          objectId: body.draftId,
          targetKind: 'draft_status',
          targetObjectType: 'deal',
          ids: [String(row.target_id), body.draftId],
          count: 1,
          proposalStatus: body.status,
          route: '/api/agent/v1/drafts',
        });
        return { ok: true, status: 200, body };
      },
    });
    return sendResult(c, result);
  });
}
