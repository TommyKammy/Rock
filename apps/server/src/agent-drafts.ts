// ADR-0008 Stage 3: server-side helpers for human review, revision, rejection/close,
// evidence visibility evaluation, and DTO projection of origin_kind = 'agent' drafts.
// Strictly separated from rule-proposal helpers so agent rows never enter rule-only functions.
import type { Q } from '@rock/db';
import { HttpError, type Ctx } from './access.ts';
import { check } from './authz.ts';
import {
  DEAL_CONTEXT_ACTIVITY_KINDS,
  type ContextSnapshot,
  computeDealContextSnapshot,
} from './deal-context-snapshot.ts';
import { isUuid } from './validation.ts';

export const AGENT_GENERATOR_KEYS = new Set(['source', 'schemaVersion', 'roleName']);
export const AGENT_EVIDENCE_KEYS = new Set(['contextId', 'readAt', 'fingerprint', 'returnedRefs', 'citedRefs']);
const DOC_REF_KEYS = new Set(['ref', 'id', 'version']);
const ACT_REF_KEYS = new Set(['ref', 'id', 'bodySha256']);
const SHA256_RE = /^[0-9a-f]{64}$/;
const DOC_REF_RE = /^note_document:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const ACT_REF_RE = /^deal_event:([1-9][0-9]*)$/;

export const AGENT_PREMISE_CHANGED_MESSAGE = '前提が変わりました。次の下書きをお待ちください。';

export type AgentGenerator = {
  source: 'agent';
  schemaVersion: 1;
  roleName: string;
};

export type AgentReturnedDocRef = { ref: string; id: string; version: number };
export type AgentReturnedActRef = { ref: string; id: number; bodySha256: string };
export type AgentReturnedRef = AgentReturnedDocRef | AgentReturnedActRef;

export type AgentEvidence = {
  contextId: string;
  readAt: string;
  fingerprint: string;
  returnedRefs: AgentReturnedRef[];
  citedRefs: string[];
};

export type AgentEvidenceRefDto = {
  ref: string;
  kind: 'note_document' | 'deal_event';
  id: string;
  cited: boolean;
  version?: number;
  title?: string;
  eventKind?: string;
  createdAt?: string;
};

export type AgentEvidenceEval = {
  visible: boolean;
  refs: AgentEvidenceRefDto[];
  reason: 'ok' | 'deal_read_denied' | 'purged' | 'invalid_evidence' | 'missing_or_archived';
};

export type AgentDraftDto = {
  id: string;
  dealId: string;
  dealName: string;
  accountName: string;
  effectKind: 'deal.update' | 'task.create';
  originKind: 'agent';
  status: 'open' | 'applied' | 'rejected' | 'expired' | 'conflict' | 'superseded';
  decisionReasonCode: 'HUMAN_REJECTED' | 'REGENERATED' | null;
  aiWorkerId: string;
  aiWorkerName: string;
  baseVersion: number;
  fieldNames: string[];
  baseValues: Record<string, unknown> | null;
  proposedValues: Record<string, unknown> | null;
  evidenceVisible: boolean;
  evidenceRefs: AgentEvidenceRefDto[];
  evidenceReadAt: string | null;
  fieldRestricted: boolean;
  premiseChanged: boolean;
  derivedFromId: string | null;
  humanEditedFields: string[];
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  payloadPurgedAt: string | null;
  isExpired: boolean;
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function iso(v: unknown): string {
  return new Date(v as string | Date).toISOString();
}

export function validateAgentGenerator(raw: unknown): { ok: true; value: AgentGenerator } | { ok: false } {
  if (!isPlainRecord(raw)) return { ok: false };
  const keys = Object.keys(raw);
  if (keys.length !== AGENT_GENERATOR_KEYS.size || keys.some((k) => !AGENT_GENERATOR_KEYS.has(k))) return { ok: false };
  if (raw.source !== 'agent') return { ok: false };
  if (raw.schemaVersion !== 1) return { ok: false };
  if (typeof raw.roleName !== 'string' || !raw.roleName.trim() || raw.roleName.length > 200) return { ok: false };
  return { ok: true, value: { source: 'agent', schemaVersion: 1, roleName: raw.roleName } };
}

export function validateAgentEvidence(raw: unknown): { ok: true; value: AgentEvidence } | { ok: false } {
  if (!isPlainRecord(raw)) return { ok: false };
  const keys = Object.keys(raw);
  if (keys.length !== AGENT_EVIDENCE_KEYS.size || keys.some((k) => !AGENT_EVIDENCE_KEYS.has(k))) return { ok: false };
  if (typeof raw.contextId !== 'string' || !isUuid(raw.contextId)) return { ok: false };
  if (typeof raw.readAt !== 'string' || !Number.isFinite(Date.parse(raw.readAt))) return { ok: false };
  if (typeof raw.fingerprint !== 'string' || !SHA256_RE.test(raw.fingerprint)) return { ok: false };
  if (!Array.isArray(raw.returnedRefs) || !Array.isArray(raw.citedRefs)) return { ok: false };

  const returnedRefs: AgentReturnedRef[] = [];
  const returnedSet = new Set<string>();
  for (const item of raw.returnedRefs) {
    if (!isPlainRecord(item) || typeof item.ref !== 'string') return { ok: false };
    const docMatch = DOC_REF_RE.exec(item.ref);
    if (docMatch) {
      const ik = Object.keys(item);
      if (ik.length !== DOC_REF_KEYS.size || ik.some((k) => !DOC_REF_KEYS.has(k))) return { ok: false };
      const id = docMatch[1]!.toLowerCase();
      if (typeof item.id !== 'string' || item.id.toLowerCase() !== id) return { ok: false };
      if (typeof item.version !== 'number' || !Number.isInteger(item.version) || item.version < 1) return { ok: false };
      const ref = `note_document:${id}`;
      if (returnedSet.has(ref)) return { ok: false };
      returnedSet.add(ref);
      returnedRefs.push({ ref, id, version: item.version });
      continue;
    }
    const actMatch = ACT_REF_RE.exec(item.ref);
    if (actMatch) {
      const ik = Object.keys(item);
      if (ik.length !== ACT_REF_KEYS.size || ik.some((k) => !ACT_REF_KEYS.has(k))) return { ok: false };
      const idNum = Number(actMatch[1]);
      if (typeof item.id !== 'number' || !Number.isSafeInteger(item.id) || item.id !== idNum) return { ok: false };
      if (typeof item.bodySha256 !== 'string' || !SHA256_RE.test(item.bodySha256)) return { ok: false };
      if (returnedSet.has(item.ref)) return { ok: false };
      returnedSet.add(item.ref);
      returnedRefs.push({ ref: item.ref, id: idNum, bodySha256: item.bodySha256 });
      continue;
    }
    return { ok: false };
  }

  const citedRefs: string[] = [];
  const seenCited = new Set<string>();
  for (const ref of raw.citedRefs) {
    if (typeof ref !== 'string') return { ok: false };
    const docMatch = DOC_REF_RE.exec(ref);
    const normalized = docMatch ? `note_document:${docMatch[1]!.toLowerCase()}` : ref;
    if (!returnedSet.has(normalized)) return { ok: false };
    if (!seenCited.has(normalized)) {
      seenCited.add(normalized);
      citedRefs.push(normalized);
    }
  }

  return {
    ok: true,
    value: {
      contextId: raw.contextId.toLowerCase(),
      readAt: raw.readAt,
      fingerprint: raw.fingerprint,
      returnedRefs,
      citedRefs,
    },
  };
}

/**
 * Checks whether every single ref recorded in evidence.returnedRefs (not only citedRefs)
 * is still visible on the target deal (unarchived note_document or allowed deal_event activity).
 * Never relies on ai_worker_context because context rows expire after 24h.
 */
export async function evaluateAgentDraftEvidence(
  q: Q,
  ctx: Ctx,
  dealId: string,
  row: Record<string, any>,
): Promise<AgentEvidenceEval> {
  if (!check(ctx, 'Deal', 'read').allow) {
    return { visible: false, refs: [], reason: 'deal_read_denied' };
  }
  if (row.payload_purged_at !== null && row.payload_purged_at !== undefined) {
    return { visible: false, refs: [], reason: 'purged' };
  }
  const parsed = validateAgentEvidence(row.evidence);
  if (!parsed.ok) {
    return { visible: false, refs: [], reason: 'invalid_evidence' };
  }
  const { returnedRefs, citedRefs } = parsed.value;
  const citedSet = new Set(citedRefs);
  const docIds = returnedRefs.filter((r): r is AgentReturnedDocRef => r.ref.startsWith('note_document:')).map((r) => r.id);
  const actIds = returnedRefs.filter((r): r is AgentReturnedActRef => r.ref.startsWith('deal_event:')).map((r) => r.id);

  const docMap = new Map<string, { id: string; title: string; version: number }>();
  if (docIds.length > 0) {
    const docRows = (await q(
      `select id, title, version
         from rock.note_document
        where tenant_id = $1 and deal_id = $2::uuid and id = any($3::uuid[]) and archived_at is null`,
      [ctx.tenantId, dealId, docIds],
    )).rows;
    for (const d of docRows) {
      docMap.set(String(d.id).toLowerCase(), {
        id: String(d.id).toLowerCase(),
        title: String(d.title ?? ''),
        version: Number(d.version),
      });
    }
  }

  const actMap = new Map<number, { id: number; kind: string; createdAt: string }>();
  if (actIds.length > 0) {
    const actRows = (await q(
      `select id, kind, created_at
         from rock.deal_event
        where tenant_id = $1 and deal_id = $2::uuid and id = any($3::bigint[]) and kind = any($4::text[])`,
      [ctx.tenantId, dealId, actIds, [...DEAL_CONTEXT_ACTIVITY_KINDS]],
    )).rows;
    for (const a of actRows) {
      actMap.set(Number(a.id), {
        id: Number(a.id),
        kind: String(a.kind),
        createdAt: iso(a.created_at),
      });
    }
  }

  const refs: AgentEvidenceRefDto[] = [];
  for (const r of returnedRefs) {
    if (r.ref.startsWith('note_document:')) {
      const docRef = r as AgentReturnedDocRef;
      const found = docMap.get(docRef.id);
      if (!found) return { visible: false, refs: [], reason: 'missing_or_archived' };
      refs.push({
        ref: r.ref,
        kind: 'note_document',
        id: docRef.id,
        cited: citedSet.has(r.ref),
        version: docRef.version,
        title: found.title,
      });
    } else {
      const actRef = r as AgentReturnedActRef;
      const found = actMap.get(actRef.id);
      if (!found) return { visible: false, refs: [], reason: 'missing_or_archived' };
      refs.push({
        ref: r.ref,
        kind: 'deal_event',
        id: String(actRef.id),
        cited: citedSet.has(r.ref),
        eventKind: found.kind,
        createdAt: found.createdAt,
      });
    }
  }
  return { visible: true, refs, reason: 'ok' };
}

export function isAgentPremiseChanged(row: Record<string, any>, snapshot: ContextSnapshot | null): boolean {
  if (!snapshot) return true;
  const ev = validateAgentEvidence(row.evidence);
  if (!ev.ok) return true;
  if (ev.value.fingerprint !== snapshot.fingerprint) return true;
  if (row.effect_kind === 'deal.update' && snapshot.deal.version !== Number(row.base_version)) return true;
  return false;
}

/**
 * Single mandatory DTO mapper for ALL origin_kind = 'agent' draft responses across every state
 * (list, detail, reject/close, revise, apply, and idempotent replay).
 * Requiring evidenceEval, premiseChanged, and nextStepRestricted prevents accidental omission.
 */
export function toAgentDraftDto(input: {
  row: Record<string, any>;
  evidenceEval: AgentEvidenceEval;
  premiseChanged: boolean;
  nextStepRestricted: boolean;
  aiWorkerName: string;
  dealName: string;
  accountName: string;
  nowMs: number;
}): AgentDraftDto {
  const { row, evidenceEval, premiseChanged, nextStepRestricted, aiWorkerName, dealName, accountName, nowMs } = input;
  const purged = row.payload_purged_at !== null && row.payload_purged_at !== undefined;
  const fieldRestricted = row.effect_kind === 'deal.update' && nextStepRestricted;
  const hidePayload = !evidenceEval.visible || purged || fieldRestricted;
  const evParsed = !purged && evidenceEval.visible ? validateAgentEvidence(row.evidence) : { ok: false as const };
  return {
    id: String(row.id),
    dealId: String(row.target_id),
    dealName,
    accountName,
    effectKind: row.effect_kind,
    originKind: 'agent',
    status: row.status,
    decisionReasonCode: row.decision_reason_code ?? null,
    aiWorkerId: String(row.ai_worker_id ?? ''),
    aiWorkerName,
    baseVersion: Number(row.base_version),
    fieldNames: [...(row.field_names ?? [])].map(String),
    baseValues: hidePayload ? null : (isPlainRecord(row.base_values) ? row.base_values : null),
    proposedValues: hidePayload ? null : (isPlainRecord(row.proposed_values) ? row.proposed_values : null),
    evidenceVisible: evidenceEval.visible && !purged,
    evidenceRefs: evidenceEval.visible && !purged ? evidenceEval.refs : [],
    evidenceReadAt: evParsed.ok ? evParsed.value.readAt : null,
    fieldRestricted,
    premiseChanged,
    derivedFromId: row.derived_from_id ? String(row.derived_from_id) : null,
    humanEditedFields: [...(row.human_edited_fields ?? [])].map(String),
    expiresAt: iso(row.expires_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    payloadPurgedAt: purged ? iso(row.payload_purged_at) : null,
    isExpired: row.status === 'open' && new Date(row.expires_at).getTime() <= nowMs,
  };
}

/** Locks the deal FOR UPDATE first, then checks strict current ownership (deal.owner_id === ctx.userId). */
export async function lockAgentDealForOwner(
  q: Q,
  tenantId: string,
  userId: string,
  dealId: string,
): Promise<{
  id: string; owner_id: string; version: number; stage: string;
  name: string; account_id: string; account_name: string;
  next_step: string; next_step_due_date: string | null;
}> {
  if (!isUuid(dealId)) throw new HttpError(404, '提案が見つかりません。');
  const deal = (await q(
    `select d.id, d.owner_id, d.version, d.stage, d.name, d.account_id,
            d.next_step, d.next_step_due_date::text as next_step_due_date,
            a.name as account_name
       from rock.deal d
       join rock.account a on a.id = d.account_id and a.tenant_id = d.tenant_id
      where d.tenant_id = $1 and d.id = $2::uuid and d.archived_at is null
      for update of d`,
    [tenantId, dealId],
  )).rows[0];
  if (!deal || String(deal.owner_id) !== userId) {
    throw new HttpError(404, '提案が見つかりません。');
  }
  return deal;
}

export async function readAiWorkerName(q: Q, tenantId: string, aiWorkerId: string | null | undefined): Promise<string> {
  if (!aiWorkerId) return 'AI担当者';
  const row = (await q(
    'select name from rock.ai_worker where tenant_id = $1 and id = $2::uuid',
    [tenantId, aiWorkerId],
  )).rows[0];
  return row?.name ? String(row.name) : 'AI担当者';
}

export async function loadAgentDraftMeta(q: Q, tenantId: string, dealId: string, aiWorkerId: string | null | undefined) {
  const dealRow = (await q(
    `select d.name as deal_name, a.name as account_name
       from rock.deal d
       join rock.account a on a.id = d.account_id and a.tenant_id = d.tenant_id
      where d.tenant_id = $1 and d.id = $2::uuid`,
    [tenantId, dealId],
  )).rows[0];
  const aiWorkerName = await readAiWorkerName(q, tenantId, aiWorkerId);
  return {
    dealName: dealRow?.deal_name ? String(dealRow.deal_name) : '',
    accountName: dealRow?.account_name ? String(dealRow.account_name) : '',
    aiWorkerName,
  };
}

export { computeDealContextSnapshot };
