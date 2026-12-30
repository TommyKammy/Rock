// ADR-0007 WP1〜WP7: saved proposals — generation, preview, reject, human revision, tenant control, purge and the atomic apply pipeline.
// Generation/preview/reject/revision/purge never write business records directly; only applyProposal writes them, atomically inside one transaction via updateDealInTx/createTaskInTx.
import { type Context, Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, dealForUpdate, dealReadablePredicate, dealWritablePredicate } from '../access.ts';
import { updateDealInTx } from '../usecases.ts';
import { createTaskInTx } from './tasks.ts';
import { check } from '../authz.ts';
import { recordAudit, recordDenied } from '../audit.ts';
import { readRuntimeControlInTx, resolveDataPolicy } from '../data-policy.ts';
import { aiWorkerEnabled, p03ApplyEnabled, p03ProposalsEnabled } from '../features.ts';
import { readJson, requireId } from '../http.ts';
import { defaultErrorCode, jsonError } from '../error-response.ts';
import { enterProposalApply } from '../proposal-apply-entry.ts';
import { bool, isUuid, only } from '../validation.ts';
import {
  PROPOSAL_APPLIED_RETENTION_DAYS, PROPOSAL_DAILY_GENERATION_LIMIT, PROPOSAL_EXPIRY_DAYS, PROPOSAL_MAX_PER_GENERATION,
  PROPOSAL_RULE_SET, PROPOSAL_UNJUDGED_RETENTION_DAYS, TASK_KINDS, TASK_PRIORITIES, buildEvidence, buildGenerator,
  canonicalJson, generateRuleCandidates, isRealDay, normalizeComparableText, normalizeText, reasonLabels, sha256Hex, validateProposalValues,
} from '../proposal-rules.ts';
import {
  AGENT_PREMISE_CHANGED_MESSAGE,
  type AgentDraftDto,
  computeDealContextSnapshot,
  evaluateAgentDraftEvidence,
  isAgentPremiseChanged,
  loadAgentDraftMeta,
  lockAgentDealForOwner,
  readAiWorkerName,
  toAgentDraftDto,
  validateAgentEvidence,
  validateAgentGenerator,
} from '../agent-drafts.ts';
import { readNextStepDeniedForTenantInTx } from './ai-workers.ts';

const OPEN_STAGES = ['contact', 'discovery', 'proposal', 'negotiation'];
const TERMINAL_STATUSES = ['applied', 'rejected', 'expired', 'conflict'];
const REASON_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

export type ProposalDto = {
  id: string; dealId: string; effectKind: 'deal.update' | 'task.create'; originKind: 'rule';
  status: 'open' | 'applied' | 'rejected' | 'expired' | 'conflict' | 'superseded';
  decisionReasonCode: 'HUMAN_REJECTED' | 'REGENERATED' | null;
  baseVersion: number; fieldNames: string[]; baseValues: Record<string, unknown> | null; proposedValues: Record<string, unknown> | null;
  hiddenFields?: string[];
  reasons: string[]; derivedFromId: string | null; humanEditedFields: string[];
  expiresAt: string; createdAt: string; updatedAt: string; payloadPurgedAt: string | null; isExpired: boolean;
};

const DEAL_NEXT_STEP_FIELDS = ['next_step', 'next_step_due_date'] as const;

function dealReadableFieldSet(ctx: Ctx): ReadonlySet<string> {
  const d = check(ctx, 'Deal', 'read');
  return d.allow ? new Set(d.fields) : new Set();
}

function asPlainObject(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

function stripHiddenKeys(obj: Record<string, unknown> | null, hiddenSet: ReadonlySet<string>): Record<string, unknown> | null {
  if (!obj) return null;
  const copy: Record<string, unknown> = { ...obj };
  for (const key of hiddenSet) delete copy[key];
  return copy;
}

function iso(v: unknown): string { return new Date(v as string | Date).toISOString(); }
function dto(row: Record<string, any>, dealReadFields: ReadonlySet<string>, nowMs = Date.now()): ProposalDto {
  const generator = row.generator && typeof row.generator === 'object' ? row.generator as Record<string, any> : {};
  const fieldNames = [...(row.field_names ?? [])].map(String);
  const rawBase = asPlainObject(row.base_values);
  const rawProposed = asPlainObject(row.proposed_values);
  const hideNextStep = row.effect_kind === 'deal.update' && !dealReadFields.has('next_step');
  const hiddenFields = hideNextStep
    ? DEAL_NEXT_STEP_FIELDS.filter((f) => fieldNames.includes(f) || (rawBase !== null && Object.hasOwn(rawBase, f)) || (rawProposed !== null && Object.hasOwn(rawProposed, f)))
    : [];
  const hiddenSet = new Set<string>(hiddenFields);
  return {
    id: String(row.id), dealId: String(row.target_id), effectKind: row.effect_kind, originKind: row.origin_kind,
    status: row.status, decisionReasonCode: row.decision_reason_code ?? null,
    baseVersion: Number(row.base_version), fieldNames,
    baseValues: hiddenSet.size > 0 ? stripHiddenKeys(rawBase, hiddenSet) : rawBase,
    proposedValues: hiddenSet.size > 0 ? stripHiddenKeys(rawProposed, hiddenSet) : rawProposed,
    ...(hiddenFields.length > 0 ? { hiddenFields } : {}),
    reasons: reasonLabels(generator.ruleIds), derivedFromId: row.derived_from_id ?? null,
    humanEditedFields: [...(row.human_edited_fields ?? [])].map(String),
    expiresAt: iso(row.expires_at), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    payloadPurgedAt: row.payload_purged_at ? iso(row.payload_purged_at) : null,
    isExpired: row.status === 'open' && new Date(row.expires_at).getTime() <= nowMs,
  };
}

async function dbNowMs(q: Q): Promise<number> {
  const r = await q('select clock_timestamp() as now');
  return new Date(r.rows[0].now).getTime();
}

async function visibleDeal(q: Q, ctx: Ctx, id: string, opts: { requireOpen?: boolean } = {}) {
  if (!isUuid(id)) throw new HttpError(404, '商談が見つかりません。');
  const row = (await q(
    `select d.id, d.version, d.next_step, d.next_step_due_date::text as next_step_due_date, d.stage
       from rock.deal d
      where d.id = $3 and d.tenant_id = $1 and d.archived_at is null
        and ${dealReadablePredicate('d', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, '商談が見つかりません。');
  if (opts.requireOpen && !OPEN_STAGES.includes(row.stage)) throw new HttpError(409, '進行中の商談だけを提案の対象にできます。', 'DEAL_NOT_OPEN');
  return row as { id: string; version: number; next_step: string | null; next_step_due_date: string | null; stage: string };
}

async function lockOwnedProposal(q: Q, ctx: Ctx, id: string, opts: { requireWritable?: boolean } = {}): Promise<Record<string, any>> {
  if (!isUuid(id)) throw new HttpError(404, '提案が見つかりません。');
  const accessPredicate = opts.requireWritable
    ? dealWritablePredicate('d', '$1', '$2')
    : dealReadablePredicate('d', '$1', '$2');
  const row = (await q(
    `select p.* from rock.ai_change_proposal p
       join rock.deal d on d.id = p.target_id and d.tenant_id = p.tenant_id
      where p.id = $3 and p.tenant_id = $1 and p.created_by = $2 and p.origin_kind = 'rule' and d.archived_at is null
        and ${accessPredicate}
      for update of p`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, '提案が見つかりません。');
  return row;
}

const PROPOSAL_SELECT_COLS = `p.id, p.tenant_id, p.target_type, p.target_id, p.effect_kind, p.base_version,
  p.base_values, p.proposed_values, p.evidence, p.field_names, p.generator, p.origin_kind, p.ai_worker_id,
  p.derived_from_id, p.human_edited_fields, p.status, p.decision_reason_code, p.decided_by, p.decided_at,
  p.applied_at, p.applied_by, p.expires_at, p.payload_purged_at, p.retention_until, p.created_by, p.created_at, p.updated_at`;
const PROPOSAL_RETURN_COLS = `id, tenant_id, target_type, target_id, effect_kind, base_version,
  base_values, proposed_values, evidence, field_names, generator, origin_kind, ai_worker_id,
  derived_from_id, human_edited_fields, status, decision_reason_code, decided_by, decided_at,
  applied_at, applied_by, expires_at, payload_purged_at, retention_until, created_by, created_at, updated_at`;
const APPLY_SELECT_COLS = `proposal_id, applied_by, applied_at, base_version, result_version, result_ref, result, idempotency_key`;

async function readOwnedProposal(q: Q, ctx: Ctx, id: string): Promise<Record<string, any> | undefined> {
  if (!isUuid(id)) return undefined;
  return (await q(
    `select ${PROPOSAL_SELECT_COLS} from rock.ai_change_proposal p
       join rock.deal d on d.id = p.target_id and d.tenant_id = p.tenant_id
      where p.id = $3 and p.tenant_id = $1 and p.created_by = $2 and p.origin_kind = 'rule' and d.archived_at is null
        and ${dealReadablePredicate('d', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
}

async function auditProposalState(q: Q, ctx: Ctx, row: Record<string, any>, action: string, result: string, extra: Record<string, unknown> = {}): Promise<void> {
  await recordAudit(q, ctx, {
    action, objectType: 'ai_proposal', objectId: String(row.id),
    detail: { effectKind: row.effect_kind, fields: [...(row.field_names ?? [])], result, ...extra },
  });
}

async function expireProposal(q: Q, ctx: Ctx, row: Record<string, any>): Promise<void> {
  await q(
    `update rock.ai_change_proposal
        set status = 'expired', decided_at = clock_timestamp(), updated_at = clock_timestamp(),
            retention_until = expires_at + make_interval(days => $2::int)
      where tenant_id = $1 and id = $3 and status = 'open'`,
    [ctx.tenantId, PROPOSAL_UNJUDGED_RETENTION_DAYS, row.id],
  );
  await auditProposalState(q, ctx, row, 'ai_proposal.expired', 'expired');
}

export async function availability(db: Db, ctx: Ctx) {
  const available = p03ProposalsEnabled();
  // R8/N11: let the UI know whether the synthetic-only declaration is currently valid, without exposing its contents.
  const syntheticDeclarationValid = resolveDataPolicy(process.env, new Date()).effectiveMode === 'synthetic-only';
  const base = { available, tenantEnabled: false, syntheticDeclarationValid, applyEnabled: p03ApplyEnabled(), maxProposalsPerGeneration: PROPOSAL_MAX_PER_GENERATION, dailyGenerationLimit: PROPOSAL_DAILY_GENERATION_LIMIT };
  if (!available) return base;
  const row = await db.read((q) => q('select enabled from rock.ai_proposal_control where tenant_id = $1', [ctx.tenantId]));
  return { ...base, tenantEnabled: row.rows[0]?.enabled === true };
}

async function requireAdmin(db: Db, ctx: Ctx, action: string): Promise<void> {
  if (ctx.isAdmin) return;
  await recordDenied(db, ctx, action, 'ai_proposal_control', ctx.tenantId, { reason: 'NOT_ADMIN' });
  const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
  err.denialAudited = true;
  throw err;
}

export async function readControl(db: Db, ctx: Ctx) {
  await requireAdmin(db, ctx, 'ai_proposal.control_view');
  const row = await db.read((q) => q(
    `select enabled, updated_at, reason_code, stop_kind, stopped_at, stopped_by, incident_ref
       from rock.ai_proposal_control where tenant_id = $1`,
    [ctx.tenantId],
  ));
  const r = row.rows[0];
  return {
    enabled: r?.enabled === true,
    updatedAt: r ? iso(r.updated_at) : null,
    reasonCode: r?.reason_code ?? null,
    stopKind: r?.stop_kind ?? null,
    stoppedAt: r?.stopped_at ? iso(r.stopped_at) : null,
    stoppedBy: r?.stopped_by ?? null,
    incidentRef: r?.incident_ref ?? null,
  };
}

const INCIDENT_REF_RE = /^PO-INC-(\d{4})(\d{2})(\d{2})-(\d{2})$/;

/** D33/D42: format, real JST calendar day (not in the future), and sequence 01..99. Ledger truth is checked separately by uniqueness. */
export function isValidIncidentRef(value: unknown, todayJst: string): value is string {
  if (typeof value !== 'string') return false;
  const m = INCIDENT_REF_RE.exec(value);
  if (!m) return false;
  const date = m[1] + '-' + m[2] + '-' + m[3];
  const seq = Number(m[4]);
  if (!isRealDay(date) || date > todayJst) return false;
  return Number.isInteger(seq) && seq >= 1 && seq <= 99;
}

export async function updateControl(db: Db, ctx: Ctx, body: unknown) {
  await requireAdmin(db, ctx, 'ai_proposal.control_update');
  const b = only(body, ['enabled', 'reasonCode', 'stopKind', 'incidentRef', 'ledgerAcknowledged']);
  const enabled = bool(b.enabled, 'enabled');
  let reasonCode: string | null = null;
  if (b.reasonCode !== undefined && b.reasonCode !== null) {
    if (typeof b.reasonCode !== 'string' || !REASON_CODE_RE.test(b.reasonCode)) throw new HttpError(422, '理由コードは英大文字で始まる英大文字・数字・アンダースコア64文字以内で入力してください。', 'INVALID_VALUE');
    reasonCode = b.reasonCode;
  }
  let requestedStopKind: 'normal' | 'incident' = 'normal';
  if (b.stopKind !== undefined && b.stopKind !== null) {
    if (b.stopKind !== 'normal' && b.stopKind !== 'incident') throw new HttpError(422, '停止区分はnormalまたはincidentを指定してください。', 'INVALID_VALUE');
    requestedStopKind = b.stopKind;
  }
  if (enabled && b.stopKind !== undefined && b.stopKind !== null) throw new HttpError(422, '再開時は停止区分を指定できません。', 'INVALID_VALUE');
  if (b.incidentRef !== undefined && b.incidentRef !== null && typeof b.incidentRef !== 'string') throw new HttpError(422, 'PO承認番号は文字列で指定してください。', 'INVALID_VALUE');
  if (b.ledgerAcknowledged !== undefined && typeof b.ledgerAcknowledged !== 'boolean') throw new HttpError(422, '台帳確認の指定が正しくありません。', 'INVALID_VALUE');

  return db.write(async (q) => {
    const existing = (await q(
      `select enabled, stop_kind, stopped_by, incident_ref, reason_code, stopped_at
         from rock.ai_proposal_control where tenant_id = $1 for update`,
      [ctx.tenantId],
    )).rows[0];
    const currentEnabled = existing?.enabled === true;
    const currentStopKind: 'normal' | 'incident' | null = existing?.stop_kind ?? null;
    let nextEnabled = enabled;
    let nextStopKind: 'normal' | 'incident' | null = currentStopKind;
    let nextIncidentRef: string | null = existing?.incident_ref ?? null;
    let nextStoppedBy: string | null = existing?.stopped_by ?? null;
    let nextStoppedAt: string | null = existing?.stopped_at ?? null;

    if (!enabled) {
      if (!reasonCode) throw new HttpError(422, '停止・再開には理由コードが必要です。', 'INVALID_VALUE');
      // D33: an incident stop can never be downgraded to a normal stop; repeating the incident stop is idempotent.
      if (currentStopKind === 'incident' && currentEnabled === false) {
        if (requestedStopKind !== 'incident') throw new HttpError(409, '事故停止を通常停止へ変更することはできません。', 'INCIDENT_DOWNGRADE_NOT_ALLOWED');
        nextStopKind = 'incident';
      } else {
        nextStopKind = requestedStopKind;
        nextStoppedBy = ctx.userId;
        nextStoppedAt = null; // set by clock_timestamp() in SQL below
        nextIncidentRef = null;
      }
    } else {
      if (!currentEnabled) {
        // D14/D42: state changes (resume/enable) require a reason code; already-enabled idempotent requests may omit it.
        if (!reasonCode) throw new HttpError(422, '停止・再開には理由コードが必要です。', 'INVALID_VALUE');
      }
      if (currentEnabled === false && currentStopKind === 'incident') {
        // D28/D33/D36/D42: incident resume needs another admin, an explicit ledger acknowledgement and a fresh valid PO approval reference.
        if (existing?.stopped_by && existing.stopped_by === ctx.userId) {
          throw new HttpError(403, '事故停止後の再開は、停止した管理者とは別の指名管理者が行ってください。', 'INCIDENT_RESUME_DIFFERENT_ADMIN_REQUIRED');
        }
        if (b.ledgerAcknowledged !== true) throw new HttpError(422, 'PO事故台帳での承認者・承認日時の確認を入力してください。', 'LEDGER_ACKNOWLEDGEMENT_REQUIRED');
        // D33: the PO approval reference is matched strictly (no trimming or case folding).
        const rawRef = typeof b.incidentRef === 'string' ? b.incidentRef : '';
        if (!rawRef) throw new HttpError(422, '事故停止後の再開にはPO承認番号が必要です。', 'INCIDENT_APPROVAL_REQUIRED');
        const todayJst = String((await q(`select (clock_timestamp() at time zone 'Asia/Tokyo')::date::text as d`)).rows[0].d);
        if (!isValidIncidentRef(rawRef, todayJst)) throw new HttpError(422, 'PO承認番号はPO-INC-YYYYMMDD-NN形式の実在する過去または当日のJST日付（NNは01〜99）で指定してください。', 'INVALID_APPROVAL_REF');
        const insertedRef = await q(
          `insert into rock.ai_proposal_incident_ref (tenant_id, incident_ref, used_by)
           values ($1, $2, $3)
           on conflict (tenant_id, incident_ref) do nothing
           returning incident_ref`,
          [ctx.tenantId, rawRef, ctx.userId],
        );
        if (insertedRef.rowCount === 0) throw new HttpError(409, 'このPO承認番号はすでに使用されています。', 'INCIDENT_REF_ALREADY_USED');
        nextEnabled = true;
        nextStopKind = null;
        nextIncidentRef = rawRef;
      } else {
        // Normal resume/initial enable: clear stop metadata only; any prior incident_ref stays as historical metadata.
        nextEnabled = true;
        nextStopKind = null;
      }
    }

    const r = (await q(
      `insert into rock.ai_proposal_control as c
         (tenant_id, enabled, updated_by, updated_at, reason_code, stop_kind, stopped_at, stopped_by, incident_ref)
       values ($1, $2, $3, clock_timestamp(), $4, $5, case when $2 = false then clock_timestamp() else $6::timestamptz end, $7, $8)
       on conflict (tenant_id) do update set
         enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = clock_timestamp(), reason_code = excluded.reason_code,
         stop_kind = excluded.stop_kind,
         stopped_at = case when excluded.enabled = false then (case when c.enabled = false and c.stop_kind = 'incident' and excluded.stop_kind = 'incident' then c.stopped_at else clock_timestamp() end) else c.stopped_at end,
         stopped_by = excluded.stopped_by,
         incident_ref = excluded.incident_ref
       returning enabled, updated_at, reason_code, stop_kind, stopped_at, stopped_by, incident_ref`,
      [ctx.tenantId, nextEnabled, ctx.userId, reasonCode, nextStopKind, nextStoppedAt, nextStoppedBy, nextIncidentRef],
    )).rows[0];
    const detail: Record<string, unknown> = { reasonCode };
    if (r.stop_kind) detail.stopKind = r.stop_kind;
    if (r.stop_kind === 'incident' || (nextEnabled && nextIncidentRef && existing?.stop_kind === 'incident')) detail.incidentRef = r.incident_ref;
    await recordAudit(q, ctx, {
      action: r.enabled ? 'ai_proposal.control_enabled' : 'ai_proposal.control_disabled',
      objectType: 'ai_proposal_control', objectId: ctx.tenantId, detail,
    });
    return {
      enabled: r.enabled === true,
      updatedAt: iso(r.updated_at),
      reasonCode: r.reason_code ?? null,
      stopKind: r.stop_kind ?? null,
      stoppedAt: r.stopped_at ? iso(r.stopped_at) : null,
      stoppedBy: r.stopped_by ?? null,
      incidentRef: r.incident_ref ?? null,
    };
  });
}

export async function listDealProposals(db: Db, ctx: Ctx, dealId: string) {
  if (!isUuid(dealId)) throw new HttpError(404, '商談が見つかりません。');
  return db.read(async (q) => {
    const deal = (await q(
      `select d.id, d.version, d.next_step, d.next_step_due_date::text as next_step_due_date from rock.deal d
        where d.id = $3 and d.tenant_id = $1 and d.archived_at is null
          and ${dealReadablePredicate('d', '$1', '$2')}`,
      [ctx.tenantId, ctx.userId, dealId],
    )).rows[0];
    if (!deal) throw new HttpError(404, '商談が見つかりません。');
    const nowMs = await dbNowMs(q);
    const rows = (await q(
      `select ${PROPOSAL_SELECT_COLS} from rock.ai_change_proposal p
        where p.tenant_id = $1 and p.target_id = $3 and p.created_by = $2 and p.origin_kind = 'rule'
        order by p.created_at desc, p.id desc limit 50`,
      [ctx.tenantId, ctx.userId, dealId],
    )).rows;
    const dealReadFields = dealReadableFieldSet(ctx);
    const canReadNextStep = dealReadFields.has('next_step');
    return {
      dealId, version: Number(deal.version),
      // F2: current business values at read time. baseValues in each proposal is only the generation-time snapshot.
      currentValues: canReadNextStep
        ? { next_step: deal.next_step ?? '', next_step_due_date: deal.next_step_due_date ?? null }
        : {},
      ...(canReadNextStep ? {} : { hiddenCurrentFields: [...DEAL_NEXT_STEP_FIELDS] }),
      proposals: rows.map((r) => dto(r, dealReadFields, nowMs)),
    };
  });
}

export async function getProposal(db: Db, ctx: Ctx, id: string): Promise<ProposalDto | AgentDraftDto> {
  if (!isUuid(id)) throw new HttpError(404, '提案が見つかりません。');
  return db.read(async (q) => {
    const ruleRow = await readOwnedProposal(q, ctx, id);
    if (ruleRow) return dto(ruleRow, dealReadableFieldSet(ctx), await dbNowMs(q));
    const agentRow = (await q(
      `select ${PROPOSAL_SELECT_COLS}, d.owner_id as deal_owner_id, d.name as deal_name, a.name as account_name
         from rock.ai_change_proposal p
         join rock.deal d on d.id = p.target_id and d.tenant_id = p.tenant_id
         join rock.account a on a.id = d.account_id and a.tenant_id = d.tenant_id
        where p.id = $2 and p.tenant_id = $1 and p.origin_kind = 'agent'
          and d.owner_id = $3 and d.archived_at is null`,
      [ctx.tenantId, id, ctx.userId],
    )).rows[0];
    if (!agentRow) throw new HttpError(404, '提案が見つかりません。');
    const nowMs = await dbNowMs(q);
    const nextStepRestricted = await readNextStepDeniedForTenantInTx(q, ctx.tenantId, { lock: false });
    const snapshot = await computeDealContextSnapshot(q, ctx.tenantId, String(agentRow.target_id));
    const evidenceEval = await evaluateAgentDraftEvidence(q, ctx, String(agentRow.target_id), agentRow);
    const aiWorkerName = await readAiWorkerName(q, ctx.tenantId, agentRow.ai_worker_id);
    return toAgentDraftDto({
      row: agentRow,
      evidenceEval,
      premiseChanged: isAgentPremiseChanged(agentRow, snapshot),
      nextStepRestricted,
      aiWorkerName,
      dealName: String(agentRow.deal_name ?? ''),
      accountName: String(agentRow.account_name ?? ''),
      nowMs,
    });
  });
}

export async function listAgentDraftCounts(db: Db, ctx: Ctx): Promise<{ enabled: boolean; counts: Record<string, number> }> {
  if (!p03ProposalsEnabled()) return { enabled: false, counts: {} };
  return db.read(async (q) => {
    const rows = (await q(
      `select p.target_id, count(*)::int as cnt
         from rock.ai_change_proposal p
         join rock.deal d on d.id = p.target_id and d.tenant_id = p.tenant_id
        where p.tenant_id = $1 and p.origin_kind = 'agent' and p.status = 'open'
          and p.expires_at > clock_timestamp()
          and d.owner_id = $2 and d.archived_at is null
        group by p.target_id`,
      [ctx.tenantId, ctx.userId],
    )).rows;
    const counts: Record<string, number> = {};
    for (const r of rows) counts[String(r.target_id)] = Number(r.cnt);
    return { enabled: true, counts };
  });
}

export async function listDealAgentDrafts(db: Db, ctx: Ctx, dealId: string) {
  if (!isUuid(dealId)) throw new HttpError(404, '商談が見つかりません。');
  return db.read(async (q) => {
    const deal = (await q(
      `select d.id, d.name, d.version, d.stage, d.owner_id, d.next_step,
              d.next_step_due_date::text as next_step_due_date, a.name as account_name
         from rock.deal d
         join rock.account a on a.id = d.account_id and a.tenant_id = d.tenant_id
        where d.tenant_id = $1 and d.id = $2::uuid and d.archived_at is null and d.owner_id = $3`,
      [ctx.tenantId, dealId, ctx.userId],
    )).rows[0];
    if (!deal) throw new HttpError(404, '商談が見つかりません。');
    const nowMs = await dbNowMs(q);
    const nextStepRestricted = await readNextStepDeniedForTenantInTx(q, ctx.tenantId, { lock: false });
    // Always fetch every open draft (matching /agent-drafts/counts) plus at most 50 non-superseded history rows.
    const openRows = (await q(
      `select ${PROPOSAL_SELECT_COLS}
         from rock.ai_change_proposal p
        where p.tenant_id = $1 and p.target_id = $2::uuid and p.origin_kind = 'agent' and p.status = 'open'
        order by p.created_at desc, p.id desc`,
      [ctx.tenantId, dealId],
    )).rows;
    const historyRows = (await q(
      `select ${PROPOSAL_SELECT_COLS}
         from rock.ai_change_proposal p
        where p.tenant_id = $1 and p.target_id = $2::uuid and p.origin_kind = 'agent'
          and p.status not in ('open', 'superseded')
        order by p.created_at desc, p.id desc limit 50`,
      [ctx.tenantId, dealId],
    )).rows;
    const rows = [...openRows, ...historyRows];
    const snapshot = rows.length > 0 ? await computeDealContextSnapshot(q, ctx.tenantId, dealId) : null;
    const workerIds = [...new Set(rows.map((r) => String(r.ai_worker_id ?? '')).filter(Boolean))];
    const workerNames = new Map<string, string>();
    if (workerIds.length > 0) {
      const ws = (await q('select id, name from rock.ai_worker where tenant_id = $1 and id = any($2::uuid[])', [ctx.tenantId, workerIds])).rows;
      for (const w of ws) workerNames.set(String(w.id), String(w.name));
    }
    const drafts: AgentDraftDto[] = [];
    for (const r of rows) {
      const evidenceEval = await evaluateAgentDraftEvidence(q, ctx, dealId, r);
      drafts.push(toAgentDraftDto({
        row: r,
        evidenceEval,
        premiseChanged: isAgentPremiseChanged(r, snapshot),
        nextStepRestricted,
        aiWorkerName: workerNames.get(String(r.ai_worker_id ?? '')) ?? 'AI担当者',
        dealName: String(deal.name ?? ''),
        accountName: String(deal.account_name ?? ''),
        nowMs,
      }));
    }
    // Non-locking read of trial control state for UI action availability (server always re-checks under lock).
    const ctlRow = (await q('select enabled from rock.ai_proposal_control where tenant_id = $1', [ctx.tenantId])).rows[0];
    const workerCtl = (await q(
      'select stage, expires_at, stopped, stop_kind, ended_at from rock.ai_worker_control where tenant_id = $1 and singleton = true',
      [ctx.tenantId],
    )).rows[0];
    const envControl = await readRuntimeControlInTx(q, 'none');
    const envPolicy = resolveDataPolicy(process.env, new Date(nowMs));
    const extAiOn = envControl.externalAiOverride === true || (envControl.externalAiOverride !== false && envPolicy.externalAiEnvEnabled);
    let blockReason: string | null = null;
    if (!aiWorkerEnabled()) blockReason = 'AI_WORKER_TRIAL_FLAG_OFF';
    else if (!ctlRow?.enabled) blockReason = 'PROPOSALS_TENANT_DISABLED';
    else if (!envControl.exists) blockReason = 'ENV_CONTROL_MISSING';
    else if (envControl.runtimeStopped || envPolicy.effectiveMode !== 'synthetic-only' || extAiOn || envPolicy.mcpEnvEnabled) blockReason = 'AI_WORKER_TRIAL_ENV_BLOCKED';
    else if (!workerCtl) blockReason = 'AI_WORKER_TRIAL_NOT_INITIALIZED';
    else {
      if (workerCtl.ended_at) blockReason = 'AI_WORKER_TRIAL_ENDED';
      else if (workerCtl.stopped && workerCtl.stop_kind === 'incident') blockReason = 'AI_WORKER_INCIDENT_STOPPED';
      else if (workerCtl.stage !== '3') blockReason = 'AI_WORKER_TRIAL_STAGE_BLOCKED';
      else if (new Date(workerCtl.expires_at).getTime() <= nowMs) blockReason = 'AI_WORKER_TRIAL_EXPIRED';
    }
    const dealReadFields = dealReadableFieldSet(ctx);
    const showNextStep = dealReadFields.has('next_step') && !nextStepRestricted;
    return {
      dealId,
      dealName: String(deal.name ?? ''),
      accountName: String(deal.account_name ?? ''),
      version: Number(deal.version),
      currentValues: showNextStep
        ? { next_step: deal.next_step ?? '', next_step_due_date: deal.next_step_due_date ?? null }
        : {},
      ...(showNextStep ? {} : { hiddenCurrentFields: [...DEAL_NEXT_STEP_FIELDS] }),
      canRevise: blockReason === null,
      canApply: blockReason === null && p03ApplyEnabled(),
      blockReason,
      drafts,
    };
  });
}

export function parseProposalText(body: unknown): { text: string; replaceRevisionIds: string[] } {
  const b = only(body, ['text', 'replaceRevisionIds']);
  if (typeof b.text !== 'string') throw new HttpError(422, '議事録テキストを入力してください。', 'INVALID_VALUE');
  const text = b.text.trim();
  if (!text) throw new HttpError(422, '議事録テキストを入力してください。', 'INVALID_VALUE');
  if (text.length > 5000) throw new HttpError(422, '議事録テキストは5000文字以内にしてください。', 'INVALID_VALUE');
  let replaceRevisionIds: string[] = [];
  if (b.replaceRevisionIds !== undefined) {
    if (!Array.isArray(b.replaceRevisionIds) || b.replaceRevisionIds.length > 2) throw new HttpError(422, '置き換える人間修正版の指定が正しくありません。', 'INVALID_VALUE');
    for (const id of b.replaceRevisionIds) {
      if (typeof id !== 'string' || !isUuid(id)) throw new HttpError(422, '置き換える人間修正版の指定が正しくありません。', 'INVALID_VALUE');
      // R14: UUIDs are stored lowercase; normalize before duplicate checks and comparisons so uppercase input still matches.
      const normalizedId = id.toLowerCase();
      if (replaceRevisionIds.includes(normalizedId)) throw new HttpError(422, '置き換える人間修正版の指定が重複しています。', 'INVALID_VALUE');
      replaceRevisionIds.push(normalizedId);
    }
  }
  return { text, replaceRevisionIds };
}

function sameDraft(row: Record<string, any>, draft: { proposedValues: Record<string, unknown>; baseValues: Record<string, unknown>; baseVersion: number; evidence: Record<string, unknown>; generator: Record<string, unknown> }): boolean {
  return canonicalJson(row.proposed_values) === canonicalJson(draft.proposedValues)
    && canonicalJson(row.base_values) === canonicalJson(draft.baseValues)
    && Number(row.base_version) === draft.baseVersion
    && canonicalJson(row.evidence) === canonicalJson(draft.evidence)
    && canonicalJson(row.generator) === canonicalJson(draft.generator);
}

async function openProposalsFor(q: Q, ctx: Ctx, dealId: string, nowMs: number, dealReadFields: ReadonlySet<string>): Promise<ProposalDto[]> {
  const rows = (await q(
    `select ${PROPOSAL_SELECT_COLS} from rock.ai_change_proposal p
      where p.tenant_id = $1 and p.target_id = $3 and p.created_by = $2 and p.origin_kind = 'rule' and p.status = 'open'
      order by p.created_at asc, p.id asc limit 2`,
    [ctx.tenantId, ctx.userId, dealId],
  )).rows;
  return rows.map((r) => dto(r, dealReadFields, nowMs));
}

const PROPOSAL_DENIAL_CODES = new Set(['NO_GRANT', 'PROPOSALS_TENANT_DISABLED', 'SYNTHETIC_ONLY_REQUIRED']);

/** N11/D7: generation and revision require a valid synthetic-only declaration on every request; reads/rejects/purges stay available. */
function assertSyntheticProposalEnvironment(env: Record<string, string | undefined> = process.env, now: Date = new Date()): void {
  if (resolveDataPolicy(env, now).effectiveMode !== 'synthetic-only') {
    throw new HttpError(403, '合成データ専用宣言が有効な環境でのみ、提案の生成・修正を行えます。', 'SYNTHETIC_ONLY_REQUIRED');
  }
}

/** F5: permission/stopped denials roll the business tx back, so record the fixed-code denial audit in its own tx. */
async function auditProposalDenial<T>(db: Db, ctx: Ctx, meta: { action: string; objectType: string; objectId: string }, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = e instanceof HttpError ? e.code : undefined;
    if (code && PROPOSAL_DENIAL_CODES.has(code)) {
      await recordDenied(db, ctx, meta.action, meta.objectType, meta.objectId, { reason: code });
      if (e instanceof HttpError) e.denialAudited = true;
    }
    throw e;
  }
}

async function computeCandidateConflicts(
  q: Q,
  ctx: Ctx,
  deal: { id: string; version: number; next_step: string | null; next_step_due_date: string | null },
  text: string,
  replaceRevisionIds: string[],
  openProposalRows: Record<string, any>[],
  nowMs: number,
  today: string,
  canUpdateDeal: boolean,
  canCreateTask: boolean,
) {
  const lockedOpenByEffect = new Map(openProposalRows.map((r: any) => [String(r.effect_kind), r]));
  const canReadNextStep = dealReadableFieldSet(ctx).has('next_step');
  const openNextSteps = canReadNextStep
    ? (await q(
      `select proposed_values->>'next_step' as next_step from rock.ai_change_proposal
        where tenant_id = $1 and created_by = $2 and target_id = $3 and origin_kind = 'rule' and effect_kind = 'deal.update'
          and status = 'open' and expires_at > clock_timestamp()`,
      [ctx.tenantId, ctx.userId, deal.id],
    )).rows.map((r: any) => String(r.next_step ?? '')).filter(Boolean)
    : [];

  // Normalized text is used only in memory for rule extraction and its hash; it is never persisted.
  const normalizedText = normalizeText(text);
  const generatedCandidates = generateRuleCandidates({
    deal: {
      id: deal.id,
      version: Number(deal.version),
      next_step: canReadNextStep ? (deal.next_step ?? '') : '',
      next_step_due_date: canReadNextStep ? (deal.next_step_due_date ?? null) : null,
    },
    text: normalizedText, today, canUpdateDeal, canCreateTask, pendingNextSteps: openNextSteps,
  }).slice(0, PROPOSAL_MAX_PER_GENERATION);

  // D5/N5: compare existing unfinished task titles with the same NFKC + whitespace normalization used by the rules.
  const openTasks = (await q(
    `select title from rock.task t
      where t.tenant_id = $1 and t.deal_id = $2 and t.assignee_id = $3
        and t.status = 'open' and t.archived_at is null`,
    [ctx.tenantId, deal.id, ctx.userId],
  )).rows;
  const existingTaskKeys = new Set(openTasks.map((r: any) => normalizeComparableText(String(r.title ?? ''))));
  const candidates: typeof generatedCandidates = [];
  for (const candidate of generatedCandidates) {
    if (candidate.effectKind === 'task.create') {
      const titleKey = normalizeComparableText(String(candidate.proposedValues.title ?? ''));
      if (existingTaskKeys.has(titleKey)) continue;
    }
    candidates.push(candidate);
  }
  const evidence = buildEvidence(text, Number(deal.version));

  type Prepared = {
    candidate: (typeof candidates)[number];
    proposedValues: Record<string, unknown>;
    fieldNames: string[];
    baseValues: Record<string, unknown>;
    draft: { proposedValues: Record<string, unknown>; baseValues: Record<string, unknown>; baseVersion: number; evidence: Record<string, unknown>; generator: Record<string, unknown> };
    existingRow: Record<string, any> | undefined;
    previous: Record<string, any> | undefined;
  };
  const prepared: Prepared[] = [];
  const revisionConflicts: string[] = [];
  const replaceSet = new Set(replaceRevisionIds);
  for (const candidate of candidates) {
    const proposedValues = validateProposalValues(candidate.effectKind, candidate.proposedValues, today);
    const fieldNames = candidate.fieldNames;
    const baseValues = candidate.baseValues;
    const generator = buildGenerator(candidate.ruleIds);
    const draft = { proposedValues, baseValues, baseVersion: Number(deal.version), evidence, generator };
    const existingRow = lockedOpenByEffect.get(candidate.effectKind);
    const previous = existingRow && new Date(existingRow.expires_at).getTime() > nowMs ? existingRow : undefined;
    const isHumanRevision = !!previous && (previous.derived_from_id !== null || [...(previous.human_edited_fields ?? [])].length > 0);
    if (previous && isHumanRevision && !sameDraft(previous, draft) && !replaceSet.has(String(previous.id))) revisionConflicts.push(String(previous.id));
    prepared.push({ candidate, proposedValues, fieldNames, baseValues, draft, existingRow, previous });
  }
  return { candidates, evidence, prepared, revisionConflicts };
}

export async function previewProposalConflicts(db: Db, ctx: Ctx, dealId: string, body: unknown): Promise<{ conflictingRevisionIds: string[] }> {
  if (!isUuid(dealId)) throw new HttpError(404, '商談が見つかりません。');
  assertSyntheticProposalEnvironment();
  const { text, replaceRevisionIds } = parseProposalText(body);
  return db.read(async (q) => {
    const deal = await visibleDeal(q, ctx, dealId, { requireOpen: true });
    const dealDecision = check(ctx, 'Deal', 'update', { id: deal.id, version: Number(deal.version), tenant_id: ctx.tenantId });
    const canUpdateDeal = dealDecision.allow && dealDecision.fields.includes('next_step');
    const taskDecision = check(ctx, 'Task', 'create');
    const canCreateTask = taskDecision.allow && ['title', 'kind', 'priority', 'due_date', 'assignee_id', 'deal_id'].every((f) => taskDecision.fields.includes(f));
    if (!canUpdateDeal && !canCreateTask) throw new HttpError(403, '提案を作成する権限がありません。', 'NO_GRANT');
    const openRows = (await q(
      `select ${PROPOSAL_SELECT_COLS} from rock.ai_change_proposal p
        where p.tenant_id = $1 and p.created_by = $2 and p.target_id = $3 and p.origin_kind = 'rule' and p.status = 'open'
        order by p.id`,
      [ctx.tenantId, ctx.userId, dealId],
    )).rows;
    const today = (await q('select current_date::text as d')).rows[0].d as string;
    const nowMs = await dbNowMs(q);
    const { revisionConflicts } = await computeCandidateConflicts(
      q, ctx, deal, text, replaceRevisionIds, openRows, nowMs, today, canUpdateDeal, canCreateTask,
    );
    return { conflictingRevisionIds: revisionConflicts };
  });
}

export async function generateProposals(db: Db, ctx: Ctx, dealId: string, body: unknown) {
  if (!isUuid(dealId)) throw new HttpError(404, '商談が見つかりません。');
  return auditProposalDenial(db, ctx, { action: 'ai_proposal.generate', objectType: 'deal', objectId: dealId }, async () => {
    // N11: a valid synthetic-only declaration is required on every generation request (before parsing or opening a tx).
    assertSyntheticProposalEnvironment();
    const { text, replaceRevisionIds } = parseProposalText(body);
    return db.write(async (q) => {
      const deal = await visibleDeal(q, ctx, dealId, { requireOpen: true });
      const dealDecision = check(ctx, 'Deal', 'update', { id: deal.id, version: Number(deal.version), tenant_id: ctx.tenantId });
      const canUpdateDeal = dealDecision.allow && dealDecision.fields.includes('next_step');
      const taskDecision = check(ctx, 'Task', 'create');
      const canCreateTask = taskDecision.allow && ['title', 'kind', 'priority', 'due_date', 'assignee_id', 'deal_id'].every((f) => taskDecision.fields.includes(f));
      if (!canUpdateDeal && !canCreateTask) throw new HttpError(403, '提案を作成する権限がありません。', 'NO_GRANT');

      // Locking the tenant control row serializes generation operations for this tenant (and enforces the default-off switch).
      const ctl = (await q('select enabled from rock.ai_proposal_control where tenant_id = $1 for update', [ctx.tenantId])).rows[0];
      if (!ctl?.enabled) throw new HttpError(409, '提案機能はこのテナントでは停止中です。', 'PROPOSALS_TENANT_DISABLED');
      // M2/F9: pre-lock all existing open proposals for this creator/target in deterministic id order before inspecting or
      // locking individual proposal rows. Purge locks all tenant proposals in id order; locking in candidate order here
      // (deal.update then task.create) could deadlock when two open proposals have the opposite UUID order.
      const lockedOpenRows = (await q(
        `select * from rock.ai_change_proposal
          where tenant_id = $1 and created_by = $2 and target_id = $3 and origin_kind = 'rule' and status = 'open'
          order by id for update`,
        [ctx.tenantId, ctx.userId, dealId],
      )).rows;
      const lockedOpenByEffect = new Map(lockedOpenRows.map((r: any) => [String(r.effect_kind), r]));
      const today = (await q('select current_date::text as d')).rows[0].d as string;
      const nowMs = await dbNowMs(q);
      const used = Number((await q(
        `select count(*)::int as n from rock.audit_event
          where tenant_id = $1 and actor_id = $2 and action = 'ai_proposal.generated'
            and (occurred_at at time zone 'Asia/Tokyo')::date = $3::date`,
        [ctx.tenantId, ctx.userId, today],
      )).rows[0].n);
      if (used >= PROPOSAL_DAILY_GENERATION_LIMIT) throw new HttpError(429, '本日の提案生成の上限（' + PROPOSAL_DAILY_GENERATION_LIMIT + '回）に達しました。明日もう一度お試しください。', 'GENERATION_LIMIT_REACHED');

      const created: ProposalDto[] = []; const replaced: ProposalDto[] = []; const unchanged: ProposalDto[] = [];
      const { candidates, evidence, prepared, revisionConflicts } = await computeCandidateConflicts(
        q, ctx, deal, text, replaceRevisionIds, lockedOpenRows, nowMs, today, canUpdateDeal, canCreateTask,
      );
      if (revisionConflicts.length > 0) {
        throw new HttpError(409, '人間修正版があります。内容を確認してから、置き換える修正版を指定して再生成してください。', 'HUMAN_REVISION_EXISTS');
      }

      const dealReadFields = dealReadableFieldSet(ctx);
      for (const item of prepared) {
        if (item.previous && sameDraft(item.previous, item.draft)) {
          unchanged.push(dto(item.previous, dealReadFields, nowMs));
          continue;
        }
        let previousRow = item.existingRow;
        if (previousRow && !item.previous) {
          await expireProposal(q, ctx, previousRow);
          previousRow = undefined;
        }
        if (previousRow) {
          const humanEditedFields = [...(previousRow.human_edited_fields ?? [])].map(String);
          const upd = (await q(
            `update rock.ai_change_proposal
                set status = 'rejected', decision_reason_code = 'REGENERATED', decided_by = $3, decided_at = clock_timestamp(), updated_at = clock_timestamp(),
                    retention_until = clock_timestamp() + make_interval(days => $4::int)
              where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
            [ctx.tenantId, previousRow.id, ctx.userId, PROPOSAL_UNJUDGED_RETENTION_DAYS],
          )).rows[0];
          await auditProposalState(q, ctx, upd, 'ai_proposal.rejected', 'rejected', { decisionReasonCode: 'REGENERATED', humanEditedFields });
          replaced.push(dto(upd, dealReadFields, nowMs));
        }
        const inserted = (await q(
          `insert into rock.ai_change_proposal
            (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, human_edited_fields, status, expires_at, created_by)
           values ($1, 'deal', $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::text[], $9::jsonb, 'rule', '{}'::text[], 'open', clock_timestamp() + make_interval(days => $10::int), $11)
           returning ${PROPOSAL_RETURN_COLS}`,
          [ctx.tenantId, dealId, item.candidate.effectKind, Number(deal.version), JSON.stringify(item.baseValues), JSON.stringify(item.proposedValues), JSON.stringify(evidence), item.fieldNames, JSON.stringify(item.draft.generator), PROPOSAL_EXPIRY_DAYS, ctx.userId],
        )).rows[0];
        await recordAudit(q, ctx, { action: 'ai_proposal.created', objectType: 'ai_proposal', objectId: String(inserted.id), detail: { effectKind: item.candidate.effectKind, fields: item.fieldNames, originKind: 'rule', result: 'created' } });
        created.push(dto(inserted, dealReadFields, nowMs));
      }
      // N10: the generation-count audit belongs to the deal target, not an ai_proposal id.
      await recordAudit(q, ctx, { action: 'ai_proposal.generated', objectType: 'deal', objectId: dealId, detail: { fields: Array.from(new Set(candidates.flatMap((c) => c.fieldNames))), originKind: 'rule' } });
      return { result: { created, replaced, unchanged }, openProposals: await openProposalsFor(q, ctx, dealId, nowMs, dealReadFields) };
    });
  });
}

const RETRYABLE_PG_CODES = new Set(['40001', '40P01', '55P03', '57014']);

type TrialGateRow = {
  has_control?: boolean;
  stage?: string | null;
  expires_at?: string | Date | null;
  stopped?: boolean | null;
  stop_kind?: string | null;
  ended_at?: string | Date | null;
  db_now?: string | Date | null;
};

function rethrowAsRetryableIfConflict(e: unknown): never {
  if (e instanceof HttpError) throw e;
  const dbCode = e && typeof e === 'object' ? String((e as { code?: string }).code ?? '') : '';
  if (RETRYABLE_PG_CODES.has(dbCode)) {
    throw new HttpError(503, '他の操作と競合したため処理を完了できませんでした。状態は変更されていません。少し待ってから再試行してください。', 'APPLY_RETRY_REQUIRED');
  }
  throw e;
}

async function lockTrialControlsForProposal(
  q: Q,
  tenantId: string,
  opts: { requireProposalControl: boolean },
): Promise<{
  envControl: Awaited<ReturnType<typeof readRuntimeControlInTx>> | null;
  trialGate: TrialGateRow;
  assertTrialGateWindow: (evalNow: Date, isAgent: boolean) => void;
}> {
  let hasTrialControl = false;
  try {
    const hc = (await q('select rock.ai_worker_has_control() as e')).rows[0];
    if (!hc) {
      throw new HttpError(503, 'AI担当者試行の制御状態を確認できないため、処理を中止しました。', 'AI_WORKER_TRIAL_CHECK_FAILED');
    }
    hasTrialControl = hc.e === true;
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const pgCode = e && typeof e === 'object' ? String((e as { code?: string }).code ?? '') : '';
    if (RETRYABLE_PG_CODES.has(pgCode)) throw e;
    throw new HttpError(503, 'AI担当者試行の制御状態を確認できないため、処理を中止しました。', 'AI_WORKER_TRIAL_CHECK_FAILED');
  }
  // Lock order on trial DBs (ADR-0008 §2.10): ai_environment_control -> ai_proposal_control -> ai_worker_control -> proposal -> deal.
  const envControl = hasTrialControl ? await readRuntimeControlInTx(q, 'share') : null;
  if (opts.requireProposalControl) {
    const ctl = (await q('select enabled from rock.ai_proposal_control where tenant_id = $1 for share', [tenantId])).rows[0];
    if (!ctl?.enabled) throw new HttpError(409, '提案機能はこのテナントでは停止中です。', 'PROPOSALS_TENANT_DISABLED');
  }
  let trialGate: TrialGateRow | undefined;
  try {
    trialGate = (await q('select has_control, stage, expires_at, stopped, stop_kind, ended_at, db_now from rock.ai_worker_trial_gate_status()')).rows[0];
  } catch (e) {
    const pgCode = e && typeof e === 'object' ? String((e as { code?: string }).code ?? '') : '';
    if (RETRYABLE_PG_CODES.has(pgCode)) throw e;
    throw new HttpError(503, 'AI担当者試行の制御状態を確認できないため、処理を中止しました。', 'AI_WORKER_TRIAL_CHECK_FAILED');
  }
  if (!trialGate) {
    throw new HttpError(503, 'AI担当者試行の制御状態を確認できないため、処理を中止しました。', 'AI_WORKER_TRIAL_CHECK_FAILED');
  }
  if (trialGate.has_control === true && !envControl) {
    throw new HttpError(503, '他の操作と競合したため処理を完了できませんでした。少し待ってから再試行してください。', 'APPLY_RETRY_REQUIRED');
  }
  const assertTrialGateWindow = (evalNow: Date, isAgent: boolean): void => {
    if (trialGate?.has_control !== true) return;
    if (!aiWorkerEnabled()) {
      throw new HttpError(409, 'AI担当者試行の制御行があるDBでは、フラグOFFで処理できません。', 'AI_WORKER_TRIAL_FLAG_OFF');
    }
    if (!envControl || !envControl.exists) {
      throw new HttpError(503, '環境制御行（ai_environment_control）が存在しないため処理できません。', 'ENV_CONTROL_MISSING');
    }
    if (trialGate.ended_at !== null && trialGate.ended_at !== undefined) {
      throw new HttpError(409, '終了済みのAI担当者試行DBでは処理できません。', 'AI_WORKER_TRIAL_ENDED');
    }
    if (isAgent && trialGate.stopped === true && trialGate.stop_kind === 'incident') {
      throw new HttpError(409, 'AI担当者が事故停止中のため、この下書きは修正・確定できません。', 'AI_WORKER_INCIDENT_STOPPED');
    }
    if (trialGate.stage !== '3') {
      throw new HttpError(409, 'AI担当者試行DBでは段階3の間だけ処理できます。', 'AI_WORKER_TRIAL_STAGE_BLOCKED');
    }
    const expiresMs = trialGate.expires_at instanceof Date
      ? trialGate.expires_at.getTime()
      : (trialGate.expires_at ? Date.parse(String(trialGate.expires_at)) : NaN);
    if (!Number.isFinite(expiresMs) || expiresMs <= evalNow.getTime()) {
      throw new HttpError(409, 'AI担当者試行の有効期限が切れているため処理できません。', 'AI_WORKER_TRIAL_EXPIRED');
    }
    const envPolicy = resolveDataPolicy(process.env, evalNow);
    const externalAiEffective = envControl.externalAiOverride === true || envControl.externalAiOverride === false
      ? envControl.externalAiOverride
      : envPolicy.externalAiEnvEnabled;
    if (envControl.runtimeStopped || envPolicy.effectiveMode !== 'synthetic-only' || externalAiEffective || envPolicy.mcpEnvEnabled) {
      throw new HttpError(409, 'AI担当者試行の環境条件（合成データ宣言・緊急停止解除・外部AI/MCP無効）を満たさないため処理できません。', 'AI_WORKER_TRIAL_ENV_BLOCKED');
    }
  };
  return { envControl, trialGate, assertTrialGateWindow };
}

type Rejection = { ok: true; proposal: ProposalDto | AgentDraftDto; outcome?: 'rejected' | 'conflict' } | { ok: false; status: number; error: string; code: string };
export async function rejectProposal(db: Db, ctx: Ctx, id: string): Promise<Rejection> {
  if (!isUuid(id)) throw new HttpError(404, '提案が見つかりません。');
  try {
    return await db.write(async (q) => {
      // Lock the proposal row first (no control-row checks on reject so stopped trials can still close drafts).
      const rawRow = (await q(
        `select ${PROPOSAL_SELECT_COLS} from rock.ai_change_proposal p
          where p.tenant_id = $1 and p.id = $2::uuid
          for update of p`,
        [ctx.tenantId, id],
      )).rows[0];
      if (!rawRow) throw new HttpError(404, '提案が見つかりません。');

      if (rawRow.origin_kind === 'agent') {
        const deal = await lockAgentDealForOwner(q, ctx.tenantId, ctx.userId, String(rawRow.target_id));
        // Lock order (ADR-0008 §2.6 / §2.9): deal FOR UPDATE -> access_policy_override FOR SHARE -> DB clock.
        const nextStepRestricted = await readNextStepDeniedForTenantInTx(q, ctx.tenantId);
        if (rawRow.status !== 'open') throw new HttpError(409, 'この下書きはすでに判断済みです。', 'PROPOSAL_NOT_OPEN');
        const nowMs = await dbNowMs(q);
        if (new Date(rawRow.expires_at).getTime() <= nowMs) {
          await expireProposal(q, ctx, rawRow);
          return { ok: false as const, status: 410, error: '下書きの有効期限が切れています。', code: 'PROPOSAL_EXPIRED' };
        }
        const snapshot = await computeDealContextSnapshot(q, ctx.tenantId, String(deal.id));
        const evidenceEval = await evaluateAgentDraftEvidence(q, ctx, String(deal.id), rawRow);
        const premiseChanged = isAgentPremiseChanged(rawRow, snapshot);
        const fieldRestricted = rawRow.effect_kind === 'deal.update' && nextStepRestricted;
        const closeAsConflict = !evidenceEval.visible || premiseChanged || fieldRestricted;
        const targetStatus = closeAsConflict ? 'conflict' : 'rejected';
        const updated = (await q(
          `update rock.ai_change_proposal
              set status = $3, decision_reason_code = $4, decided_by = $5, decided_at = clock_timestamp(), updated_at = clock_timestamp(),
                  retention_until = clock_timestamp() + make_interval(days => $6::int)
            where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
          [ctx.tenantId, id, targetStatus, closeAsConflict ? null : 'HUMAN_REJECTED', ctx.userId, PROPOSAL_UNJUDGED_RETENTION_DAYS],
        )).rows[0];
        await auditProposalState(
          q, ctx, updated,
          closeAsConflict ? 'ai_proposal.conflict' : 'ai_proposal.rejected',
          targetStatus,
          closeAsConflict
            ? { originKind: 'agent', reason: !evidenceEval.visible ? 'EVIDENCE_UNAVAILABLE' : fieldRestricted ? 'FIELD_RESTRICTED' : 'PREMISE_CHANGED' }
            : { originKind: 'agent', decisionReasonCode: 'HUMAN_REJECTED' },
        );
        const aiWorkerName = await readAiWorkerName(q, ctx.tenantId, updated.ai_worker_id);
        return {
          ok: true as const,
          outcome: targetStatus,
          proposal: toAgentDraftDto({
            row: updated,
            evidenceEval,
            premiseChanged,
            nextStepRestricted,
            aiWorkerName,
            dealName: String(deal.name ?? ''),
            accountName: String(deal.account_name ?? ''),
            nowMs,
          }),
        };
      }

      const row = await lockOwnedProposal(q, ctx, id);
      if (row.status !== 'open') throw new HttpError(409, 'この提案はすでに判断済みです。', 'PROPOSAL_NOT_OPEN');
      const nowMs = await dbNowMs(q);
      if (new Date(row.expires_at).getTime() <= nowMs) {
        await expireProposal(q, ctx, row);
        return { ok: false as const, status: 410, error: '提案の有効期限が切れています。', code: 'PROPOSAL_EXPIRED' };
      }
      const updated = (await q(
        `update rock.ai_change_proposal
            set status = 'rejected', decision_reason_code = 'HUMAN_REJECTED', decided_by = $3, decided_at = clock_timestamp(), updated_at = clock_timestamp(),
                retention_until = clock_timestamp() + make_interval(days => $4::int)
          where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
        [ctx.tenantId, id, ctx.userId, PROPOSAL_UNJUDGED_RETENTION_DAYS],
      )).rows[0];
      await auditProposalState(q, ctx, updated, 'ai_proposal.rejected', 'rejected', { decisionReasonCode: 'HUMAN_REJECTED' });
      return { ok: true as const, proposal: dto(updated, dealReadableFieldSet(ctx), nowMs) };
    });
  } catch (e) {
    rethrowAsRetryableIfConflict(e);
  }
}

type Revision = { ok: true; proposal: ProposalDto | AgentDraftDto; supersededProposalId: string } | { ok: false; status: number; error: string; code: string };
export async function reviseProposal(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Revision> {
  if (!isUuid(id)) throw new HttpError(404, '提案が見つかりません。');
  const b = only(body, ['proposedValues']);
  if (!b.proposedValues || typeof b.proposedValues !== 'object' || Array.isArray(b.proposedValues)) throw new HttpError(422, '修正する提案値を指定してください。', 'INVALID_VALUE');
  return auditProposalDenial(db, ctx, { action: 'ai_proposal.revise', objectType: 'ai_proposal', objectId: id }, async () => {
    // N11: revision also requires a valid synthetic-only declaration on every request.
    assertSyntheticProposalEnvironment();
    try {
      return await db.write(async (q) => {
        // Peek origin_kind first without altering rule behavior.
        const peek = (await q(
          `select p.origin_kind, p.target_id, d.owner_id, d.archived_at
             from rock.ai_change_proposal p
             join rock.deal d on d.id = p.target_id and d.tenant_id = p.tenant_id
            where p.tenant_id = $1 and p.id = $2::uuid`,
          [ctx.tenantId, id],
        )).rows[0];
        if (!peek) throw new HttpError(404, '提案が見つかりません。');

        if (peek.origin_kind === 'agent') {
          if (peek.archived_at || String(peek.owner_id) !== ctx.userId) {
            throw new HttpError(404, '提案が見つかりません。');
          }
          // Lock order (ADR-0008 §2.10): env -> proposal_control -> worker_control -> proposal -> deal -> policy_override.
          const { trialGate, assertTrialGateWindow } = await lockTrialControlsForProposal(q, ctx.tenantId, { requireProposalControl: true });
          const parent = (await q(
            `select ${PROPOSAL_SELECT_COLS} from rock.ai_change_proposal p
              where p.tenant_id = $1 and p.id = $2::uuid and p.origin_kind = 'agent'
              for update of p`,
            [ctx.tenantId, id],
          )).rows[0];
          if (!parent) throw new HttpError(404, '提案が見つかりません。');
          const deal = await lockAgentDealForOwner(q, ctx.tenantId, ctx.userId, String(parent.target_id));
          // Lock order (ADR-0008 §2.6 / §2.9): deal FOR UPDATE -> access_policy_override FOR SHARE -> DB clock & expiry checks.
          const nextStepRestricted = await readNextStepDeniedForTenantInTx(q, ctx.tenantId);
          const nowMs = await dbNowMs(q);
          if (trialGate.has_control === true) assertTrialGateWindow(new Date(nowMs), true);
          if (parent.status !== 'open') throw new HttpError(409, 'この下書きはすでに判断済みのため修正できません。', 'PROPOSAL_NOT_OPEN');
          if (new Date(parent.expires_at).getTime() <= nowMs) {
            await expireProposal(q, ctx, parent);
            return { ok: false as const, status: 410, error: '下書きの有効期限が切れています。', code: 'PROPOSAL_EXPIRED' };
          }
          if (!OPEN_STAGES.includes(String(deal.stage))) throw new HttpError(409, '進行中の商談だけを対象にできます。', 'DEAL_NOT_OPEN');
          if (parent.effect_kind === 'deal.update') {
            const d = check(ctx, 'Deal', 'update', { id: deal.id, version: Number(deal.version), tenant_id: ctx.tenantId });
            if (!d.allow || !d.fields.includes('next_step')) throw new HttpError(403, '下書きを修正する権限がありません。', 'NO_GRANT');
          } else {
            const t = check(ctx, 'Task', 'create');
            if (!t.allow || !['title', 'kind', 'priority', 'due_date', 'assignee_id', 'deal_id'].every((f) => t.fields.includes(f))) throw new HttpError(403, '下書きを修正する権限がありません。', 'NO_GRANT');
          }
          if (!validateAgentGenerator(parent.generator).ok) {
            throw new HttpError(422, '下書きの生成元情報を検証できませんでした。', 'INVALID_VALUE');
          }
          if (!validateAgentEvidence(parent.evidence).ok) {
            throw new HttpError(422, '下書きの根拠を検証できませんでした。', 'INVALID_EVIDENCE');
          }
          const evidenceEval = await evaluateAgentDraftEvidence(q, ctx, String(deal.id), parent);
          if (!evidenceEval.visible) {
            throw new HttpError(409, '根拠を表示できないため、この下書きは修正できません。', 'EVIDENCE_UNAVAILABLE');
          }
          if (parent.effect_kind === 'deal.update' && nextStepRestricted) {
            throw new HttpError(409, 'この項目は閲覧が制限されているため修正できません。', 'FIELD_RESTRICTED');
          }
          const snapshot = await computeDealContextSnapshot(q, ctx.tenantId, String(deal.id));
          if (isAgentPremiseChanged(parent, snapshot)) {
            throw new HttpError(409, AGENT_PREMISE_CHANGED_MESSAGE, 'PREMISE_CHANGED');
          }

          const today = (await q('select current_date::text as d')).rows[0].d as string;
          const submitted = b.proposedValues as Record<string, unknown>;
          const parentKeys = [...(parent.field_names ?? [])].map(String).sort();
          const submittedKeys = Object.keys(submitted).sort();
          if (submittedKeys.length !== parentKeys.length || submittedKeys.some((k, i) => k !== parentKeys[i])) throw new HttpError(422, '修正版では元の下書き項目を増減できません。', 'INVALID_VALUE');
          const normalized = validateProposalValues(parent.effect_kind, submitted, today);
          const normalizedKeys = Object.keys(normalized).sort();
          if (normalizedKeys.length !== parentKeys.length || normalizedKeys.some((k, i) => k !== parentKeys[i])) throw new HttpError(422, '修正できない項目が含まれています。', 'INVALID_VALUE');
          const parentBase = parent.base_values && typeof parent.base_values === 'object' && !Array.isArray(parent.base_values) ? parent.base_values as Record<string, unknown> : {};
          const parentProposed = parent.proposed_values && typeof parent.proposed_values === 'object' && !Array.isArray(parent.proposed_values) ? parent.proposed_values as Record<string, unknown> : {};
          const baseKeys = parentKeys.filter((f) => Object.hasOwn(parentBase, f));
          // Allow inherited fields that already matched base_values; reject reverting a changed field to baseline or making all fields equal to baseline.
          const revertedToBase = baseKeys.filter((f) => {
            const matchesBase = canonicalJson(normalized[f]) === canonicalJson(parentBase[f]);
            const parentMatchedBase = Object.hasOwn(parentProposed, f) && canonicalJson(parentProposed[f]) === canonicalJson(parentBase[f]);
            return matchesBase && !parentMatchedBase;
          });
          if (revertedToBase.length > 0) throw new HttpError(422, '基準値と同じ値は指定できません。変更しない項目は元の値のままにしてください。', 'INVALID_VALUE');
          const allEqualToBase = baseKeys.length > 0 && baseKeys.every((f) => canonicalJson(normalized[f]) === canonicalJson(parentBase[f]));
          if (allEqualToBase) throw new HttpError(422, '基準値と同じ値は指定できません。少なくとも1項目は基準値と異なる値にしてください。', 'INVALID_VALUE');
          const changedNow = parentKeys.filter((f) => canonicalJson(normalized[f]) !== canonicalJson(parentProposed[f]));
          if (changedNow.length === 0) throw new HttpError(422, '変更された項目がありません。', 'NO_CHANGES');

          const previouslyEdited = new Set([...(parent.human_edited_fields ?? [])].map(String));
          const humanEditedFields = [...(parent.field_names ?? [])].map(String).filter((f) => previouslyEdited.has(f) || changedNow.includes(f));
          const superseded = (await q(
            `update rock.ai_change_proposal
                set status = 'superseded', decided_by = $3, decided_at = clock_timestamp(), updated_at = clock_timestamp()
              where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
            [ctx.tenantId, parent.id, ctx.userId],
          )).rows[0];
          await auditProposalState(q, ctx, superseded, 'ai_proposal.superseded', 'superseded', { originKind: 'agent' });
          // Copy evidence, generator, ai_worker_id, and expires_at verbatim in SQL (no extra keys, microsecond precision preserved).
          const inserted = (await q(
            `insert into rock.ai_change_proposal
              (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values,
               evidence, field_names, generator, origin_kind, ai_worker_id, derived_from_id, human_edited_fields, status, expires_at, created_by)
             select p.tenant_id, p.target_type, p.target_id, p.effect_kind, p.base_version, p.base_values, $3::jsonb,
                    p.evidence, p.field_names, p.generator, p.origin_kind, p.ai_worker_id, p.id, $4::text[], 'open', p.expires_at, $5
               from rock.ai_change_proposal p
              where p.tenant_id = $1 and p.id = $2
             returning ${PROPOSAL_RETURN_COLS}`,
            [ctx.tenantId, String(parent.id), JSON.stringify(normalized), humanEditedFields, ctx.userId],
          )).rows[0];
          await recordAudit(q, ctx, {
            action: 'ai_proposal.revised', objectType: 'ai_proposal', objectId: String(inserted.id),
            detail: { effectKind: parent.effect_kind, fields: parent.field_names, originKind: 'agent', result: 'revised', derivedFromId: String(parent.id), humanEditedFields },
          });
          const aiWorkerName = await readAiWorkerName(q, ctx.tenantId, inserted.ai_worker_id);
          return {
            ok: true as const,
            supersededProposalId: String(parent.id),
            proposal: toAgentDraftDto({
              row: inserted,
              evidenceEval,
              premiseChanged: false,
              nextStepRestricted,
              aiWorkerName,
              dealName: String(deal.name ?? ''),
              accountName: String(deal.account_name ?? ''),
              nowMs,
            }),
          };
        }

        // WP3 lock order for rule proposals: control row FOR SHARE -> proposal row FOR UPDATE.
        const visibleParent = await readOwnedProposal(q, ctx, id);
        if (!visibleParent) throw new HttpError(404, '提案が見つかりません。');
        const ctl = (await q('select enabled from rock.ai_proposal_control where tenant_id = $1 for share', [ctx.tenantId])).rows[0];
        if (!ctl?.enabled) throw new HttpError(409, '提案機能はこのテナントでは停止中です。', 'PROPOSALS_TENANT_DISABLED');
        const parent = await lockOwnedProposal(q, ctx, id);
        if (parent.status !== 'open') throw new HttpError(409, 'この提案はすでに判断済みのため修正できません。', 'PROPOSAL_NOT_OPEN');
        const nowMs = await dbNowMs(q);
        if (new Date(parent.expires_at).getTime() <= nowMs) {
          await expireProposal(q, ctx, parent);
          return { ok: false as const, status: 410, error: '提案の有効期限が切れています。', code: 'PROPOSAL_EXPIRED' };
        }
        const deal = await visibleDeal(q, ctx, parent.target_id, { requireOpen: true });
        const today = (await q('select current_date::text as d')).rows[0].d as string;
        if (parent.effect_kind === 'deal.update') {
          const d = check(ctx, 'Deal', 'update', { id: deal.id, version: Number(deal.version), tenant_id: ctx.tenantId });
          if (!d.allow || !d.fields.includes('next_step')) throw new HttpError(403, '提案を修正する権限がありません。', 'NO_GRANT');
        } else {
          const t = check(ctx, 'Task', 'create');
          if (!t.allow || !['title', 'kind', 'priority', 'due_date', 'assignee_id', 'deal_id'].every((f) => t.fields.includes(f))) throw new HttpError(403, '提案を修正する権限がありません。', 'NO_GRANT');
        }
        const submitted = b.proposedValues as Record<string, unknown>;
        const parentKeys = [...(parent.field_names ?? [])].map(String).sort();
        const submittedKeys = Object.keys(submitted).sort();
        if (submittedKeys.length !== parentKeys.length || submittedKeys.some((k, i) => k !== parentKeys[i])) throw new HttpError(422, '修正版では元の提案項目を増減できません。', 'INVALID_VALUE');
        const normalized = validateProposalValues(parent.effect_kind, submitted, today);
        const normalizedKeys = Object.keys(normalized).sort();
        if (normalizedKeys.length !== parentKeys.length || normalizedKeys.some((k, i) => k !== parentKeys[i])) throw new HttpError(422, '修正できない提案項目が含まれています。', 'INVALID_VALUE');
        const parentBase = parent.base_values && typeof parent.base_values === 'object' && !Array.isArray(parent.base_values) ? parent.base_values as Record<string, unknown> : {};
        const equalToBase = parentKeys.filter((f) => Object.hasOwn(parentBase, f) && canonicalJson(normalized[f]) === canonicalJson(parentBase[f]));
        if (equalToBase.length > 0) throw new HttpError(422, '基準値と同じ値は提案できません。変更しない項目は元の提案値のままにしてください。', 'INVALID_VALUE');
        const parentProposed = parent.proposed_values && typeof parent.proposed_values === 'object' && !Array.isArray(parent.proposed_values) ? parent.proposed_values as Record<string, unknown> : {};
        const changedNow = parentKeys.filter((f) => canonicalJson(normalized[f]) !== canonicalJson(parentProposed[f]));
        if (changedNow.length === 0) throw new HttpError(422, '変更された項目がありません。', 'NO_CHANGES');
        const previouslyEdited = new Set([...(parent.human_edited_fields ?? [])].map(String));
        const humanEditedFields = [...(parent.field_names ?? [])].map(String).filter((f) => previouslyEdited.has(f) || changedNow.includes(f));
        const inheritedEvidence = { ...(parent.evidence ?? {}), inheritedFromProposalId: String(parent.id), originalEvidenceDigest: sha256Hex(canonicalJson(parent.evidence ?? {})), basis: 'original_proposal_evidence' };
        const superseded = (await q(
          `update rock.ai_change_proposal set status = 'superseded', decided_by = $3, decided_at = clock_timestamp(), updated_at = clock_timestamp()
           where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
          [ctx.tenantId, parent.id, ctx.userId],
        )).rows[0];
        await auditProposalState(q, ctx, superseded, 'ai_proposal.superseded', 'superseded');
        const inserted = (await q(
          `insert into rock.ai_change_proposal
            (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, derived_from_id, human_edited_fields, status, expires_at, created_by)
           select $1, 'deal', $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::text[], $9::jsonb, 'rule', p.id, $11::text[], 'open', p.expires_at, $12
             from rock.ai_change_proposal p
            where p.tenant_id = $1 and p.id = $10
           returning ${PROPOSAL_RETURN_COLS}`,
          [ctx.tenantId, parent.target_id, parent.effect_kind, Number(parent.base_version), JSON.stringify(parent.base_values), JSON.stringify(normalized), JSON.stringify(inheritedEvidence), parent.field_names, JSON.stringify(parent.generator), String(parent.id), humanEditedFields, ctx.userId],
        )).rows[0];
        await recordAudit(q, ctx, {
          action: 'ai_proposal.revised', objectType: 'ai_proposal', objectId: String(inserted.id),
          detail: { effectKind: parent.effect_kind, fields: parent.field_names, originKind: 'rule', result: 'revised', derivedFromId: String(parent.id), humanEditedFields },
        });
        return { ok: true as const, proposal: dto(inserted, dealReadableFieldSet(ctx), nowMs), supersededProposalId: String(parent.id) };
      });
    } catch (e) {
      rethrowAsRetryableIfConflict(e);
    }
  });
}

export async function purgeProposals(db: Db, ctx: Ctx): Promise<{ expired: number; purged: number }> {
  return db.write(async (q) => {
    // F9/WP3: lock every candidate row in a deterministic id order so concurrent purges cannot deadlock.
    const rows = (await q('select id, status, effect_kind, field_names, derived_from_id, expires_at, retention_until, payload_purged_at from rock.ai_change_proposal where tenant_id = $1 order by id for update', [ctx.tenantId])).rows;
    const nowMs = await dbNowMs(q);
    let expired = 0; let purged = 0;
    for (const row of rows) {
      if (row.status === 'open' && new Date(row.expires_at).getTime() <= nowMs) {
        const upd = (await q(
          `update rock.ai_change_proposal
              set status = 'expired', decided_at = clock_timestamp(), updated_at = clock_timestamp(),
                  retention_until = expires_at + make_interval(days => $2::int)
            where tenant_id = $1 and id = $3 and status = 'open' returning retention_until`,
          [ctx.tenantId, PROPOSAL_UNJUDGED_RETENTION_DAYS, row.id],
        )).rows[0];
        if (upd) {
          row.status = 'expired'; row.retention_until = upd.retention_until; expired += 1;
          await auditProposalState(q, ctx, row, 'ai_proposal.expired', 'expired');
        }
      }
    }
    const childrenByParent = new Map<string, Record<string, any>[]>();
    for (const r of rows) {
      if (!r.derived_from_id) continue;
      const key = String(r.derived_from_id);
      childrenByParent.set(key, [...(childrenByParent.get(key) ?? []), r]);
    }
    const leafOf = (row: Record<string, any>): Record<string, any> | null => {
      let cur = row; const seen = new Set<string>();
      for (;;) {
        if (seen.has(String(cur.id))) return null;
        seen.add(String(cur.id));
        const children = childrenByParent.get(String(cur.id)) ?? [];
        if (children.length === 0) return cur;
        if (children.length > 1) return null; // ambiguous lineage is never purged automatically
        cur = children[0];
      }
    };
    for (const row of rows) {
      if (row.payload_purged_at) continue;
      let due = false;
      if (TERMINAL_STATUSES.includes(row.status)) {
        due = row.retention_until != null && new Date(row.retention_until).getTime() <= nowMs;
      } else if (row.status === 'superseded') {
        const leaf = leafOf(row);
        due = Boolean(leaf && TERMINAL_STATUSES.includes(leaf.status) && leaf.retention_until != null && new Date(leaf.retention_until).getTime() <= nowMs);
      }
      if (!due) continue;
      const upd = (await q(
        `update rock.ai_change_proposal
            set base_values = null, proposed_values = null, evidence = null, payload_purged_at = clock_timestamp(), updated_at = clock_timestamp()
          where tenant_id = $1 and id = $2 and payload_purged_at is null returning id`,
        [ctx.tenantId, row.id],
      ));
      if (upd.rowCount) {
        purged += 1;
        // ADR-0008 §2.7: purge AI worker idempotency records together with their proposal payload.
        await q('delete from rock.ai_worker_idempotency where tenant_id = $1 and proposal_id = $2', [ctx.tenantId, row.id]);
        row.payload_purged_at = new Date(nowMs).toISOString();
        await auditProposalState(q, ctx, row, 'ai_proposal.purged', 'purged');
      }
    }
    // ADR-0008 §2.7: remove expired AI worker context records (bodies are never stored).
    await q('delete from rock.ai_worker_context where tenant_id = $1 and expires_at <= $2::timestamptz', [ctx.tenantId, new Date(nowMs).toISOString()]);
    return { expired, purged };
  });
}

// ---- WP5: atomic human apply (ADR-0007 2.6, D5, D13, D30, D32)
type ApplyResult = { ok: true; body: Record<string, unknown> } | { ok: false; status: number; error: string; code: string };

const APPLY_EVIDENCE_KEYS = new Set(['inputSha256', 'inputChars', 'sourceDealVersion', 'inheritedFromProposalId', 'originalEvidenceDigest', 'basis']);

function applyDateText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

function assertApplyPermissions(ctx: Ctx, row: Record<string, any>): void {
  if (row.effect_kind === 'deal.update') {
    const d = check(ctx, 'Deal', 'update', { id: row.target_id, version: Number(row.base_version), tenant_id: ctx.tenantId });
    if (!d.allow || !d.fields.includes('next_step')) throw new HttpError(403, '提案を適用する権限がありません。', 'NO_GRANT');
  } else if (row.effect_kind === 'task.create') {
    const t = check(ctx, 'Task', 'create');
    if (!t.allow || !['title', 'kind', 'priority', 'due_date', 'assignee_id', 'deal_id'].every((field) => t.fields.includes(field))) throw new HttpError(403, '提案を適用する権限がありません。', 'NO_GRANT');
  } else {
    throw new HttpError(422, '提案の効果種別が正しくありません。', 'INVALID_VALUE');
  }
}

function normalizeApplyInternalError(e: unknown): unknown {
  if (e instanceof HttpError && !e.code) {
    const code = e.status === 403 ? 'NO_GRANT' : e.status === 422 ? 'INVALID_VALUE' : e.status === 409 ? 'conflict' : 'APPLY_FAILED';
    return new HttpError(e.status, e.message, code);
  }
  return e;
}

async function markApplyConflict(q: Q, ctx: Ctx, row: Record<string, any>): Promise<ApplyResult> {
  const updated = (await q(
    `update rock.ai_change_proposal
        set status = 'conflict', decided_by = $3, decided_at = clock_timestamp(), updated_at = clock_timestamp(),
            retention_until = clock_timestamp() + make_interval(days => $4::int)
      where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
    [ctx.tenantId, row.id, ctx.userId, PROPOSAL_UNJUDGED_RETENTION_DAYS],
  )).rows[0];
  if (!updated) throw new Error('proposal conflict transition failed');
  await auditProposalState(q, ctx, updated, 'ai_proposal.conflict', 'conflict');
  return { ok: false, status: 409, error: '提案を適用できません。対象の版・値・状態が変わったか、期限日が過去になりました。再生成してください。', code: 'conflict' };
}

function applyResponse(row: Record<string, any>, applyRow: Record<string, any>, resultPayload: Record<string, unknown>, replay: boolean, dealReadFields: ReadonlySet<string>, nowMs: number): Record<string, unknown> {
  const safeResult: Record<string, unknown> = {
    effectKind: typeof resultPayload.effectKind === 'string' ? resultPayload.effectKind : String(row.effect_kind),
    status: typeof resultPayload.status === 'string' ? resultPayload.status : 'applied',
    resultVersion: resultPayload.resultVersion === null || resultPayload.resultVersion === undefined ? null : Number(resultPayload.resultVersion),
    resultRef: resultPayload.resultRef === null || resultPayload.resultRef === undefined ? null : String(resultPayload.resultRef),
  };
  return {
    applied: true, status: 'applied', proposalId: String(row.id), effectKind: row.effect_kind,
    appliedAt: iso(applyRow.applied_at), appliedBy: String(applyRow.applied_by),
    resultVersion: applyRow.result_version === null || applyRow.result_version === undefined ? null : Number(applyRow.result_version),
    resultRef: applyRow.result_ref ?? null, result: safeResult, idempotentReplay: replay,
    proposal: dto(row, dealReadFields, nowMs),
  };
}

/**
 * WP5 apply pipeline. The caller has already passed enterProposalApply (flags, SSO session, exact Origin,
 * legacy OFF, synthetic declaration). Within one DB transaction: control row FOR SHARE -> proposal FOR UPDATE ->
 * idempotency record -> expiry -> stage/permission check (before D32/value/conflict so unauthorized users cannot terminalize a proposal) ->
 * D32 rule version -> evidence/payload revalidation -> deal FOR UPDATE -> version/value CAS + D5 ->
 * updateDealInTx/createTaskInTx -> apply ledger -> applied proposal -> success audit. Business rows, apply record and
 * success audit commit or roll back together. Conflicts/expiry commit only the proposal terminal state + audit.
 */
export async function applyProposal(db: Db, ctx: Ctx, id: string, rawBody: unknown): Promise<ApplyResult> {
  const safeId = isUuid(id) ? id.toLowerCase() : '';
  const denial = async (code: string) => { await recordDenied(db, ctx, 'ai_proposal.apply', 'ai_proposal', safeId, { reason: code }); };
  try {
    if (!isUuid(id)) throw new HttpError(404, '提案が見つかりません。');
    const idLower = id.toLowerCase();
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) throw new HttpError(422, '適用には冪等キーを指定してください。', 'INVALID_VALUE');
    const body = rawBody as Record<string, unknown>;
    if (Object.keys(body).some((k) => k !== 'idempotencyKey')) throw new HttpError(422, '適用リクエストには冪等キーだけを指定できます（提案値の上書き等は受け付けません）。', 'INVALID_VALUE');
    if (typeof body.idempotencyKey !== 'string') throw new HttpError(422, '冪等キーを指定してください。', 'INVALID_VALUE');
    const idempotencyKey = body.idempotencyKey.trim();
    if (!idempotencyKey || idempotencyKey.length > 200) throw new HttpError(422, '冪等キーは1〜200文字で指定してください。', 'INVALID_VALUE');

    const outcome = await db.write(async (q) => {
      const { trialGate, assertTrialGateWindow } = await lockTrialControlsForProposal(q, ctx.tenantId, { requireProposalControl: true });
      // Lock the proposal row FOR UPDATE before branching strictly on origin_kind.
      const peekRow = (await q(
        `select ${PROPOSAL_SELECT_COLS} from rock.ai_change_proposal p
          where p.id = $2 and p.tenant_id = $1
          for update of p`,
        [ctx.tenantId, idLower],
      )).rows[0];
      if (!peekRow) throw new HttpError(404, '提案が見つかりません。');

      if (peekRow.origin_kind === 'agent') {
        const deal = await lockAgentDealForOwner(q, ctx.tenantId, ctx.userId, String(peekRow.target_id));
        // Lock order (ADR-0008 §2.6 / §2.9): deal FOR UPDATE -> access_policy_override FOR SHARE -> DB clock & expiry checks.
        const nextStepRestricted = await readNextStepDeniedForTenantInTx(q, ctx.tenantId);
        const postLockNowMs = await dbNowMs(q);
        if (trialGate.has_control === true) assertTrialGateWindow(new Date(postLockNowMs), true);

        const existingApply = (await q(
          `select ${APPLY_SELECT_COLS} from rock.ai_proposal_apply where tenant_id = $1 and idempotency_key = $2`,
          [ctx.tenantId, idempotencyKey],
        )).rows[0];
        if (existingApply) {
          if (String(existingApply.proposal_id).toLowerCase() !== idLower) {
            throw new HttpError(409, 'この冪等キーは別の提案の適用に使用されています。', 'IDEMPOTENCY_KEY_CONFLICT');
          }
          // Replay is only returned to the original applier who is still the current deal owner (ADR-0008 §2.8).
          if (String(existingApply.applied_by) !== ctx.userId) {
            throw new HttpError(404, '提案が見つかりません。');
          }
          assertApplyPermissions(ctx, peekRow);
          // Replays never compare fingerprints, but always re-evaluate evidence visibility so archived docs hide payload/refs.
          const replayEvidence = await evaluateAgentDraftEvidence(q, ctx, String(deal.id), peekRow);
          const replayWorkerName = await readAiWorkerName(q, ctx.tenantId, peekRow.ai_worker_id);
          const resultPayload = existingApply.result && typeof existingApply.result === 'object' && !Array.isArray(existingApply.result) ? existingApply.result as Record<string, unknown> : {};
          const safeResult: Record<string, unknown> = {
            effectKind: typeof resultPayload.effectKind === 'string' ? resultPayload.effectKind : String(peekRow.effect_kind),
            status: typeof resultPayload.status === 'string' ? resultPayload.status : 'applied',
            resultVersion: resultPayload.resultVersion === null || resultPayload.resultVersion === undefined ? null : Number(resultPayload.resultVersion),
            resultRef: resultPayload.resultRef === null || resultPayload.resultRef === undefined ? null : String(resultPayload.resultRef),
          };
          return {
            ok: true as const,
            body: {
              applied: true, status: 'applied', proposalId: String(peekRow.id), effectKind: peekRow.effect_kind,
              appliedAt: iso(existingApply.applied_at), appliedBy: String(existingApply.applied_by),
              resultVersion: existingApply.result_version === null || existingApply.result_version === undefined ? null : Number(existingApply.result_version),
              resultRef: existingApply.result_ref ?? null, result: safeResult, idempotentReplay: true,
              proposal: toAgentDraftDto({
                row: peekRow,
                evidenceEval: replayEvidence,
                premiseChanged: false,
                nextStepRestricted,
                aiWorkerName: replayWorkerName,
                dealName: String(deal.name ?? ''),
                accountName: String(deal.account_name ?? ''),
                nowMs: postLockNowMs,
              }),
            },
          };
        }

        if (peekRow.status === 'applied') throw new HttpError(409, 'この下書きはすでに適用済みです。別の冪等キーでの再適用はできません。', 'PROPOSAL_ALREADY_APPLIED');
        if (peekRow.status !== 'open') throw new HttpError(409, 'この下書きはすでに判断済みのため適用できません。', 'PROPOSAL_NOT_OPEN');
        // Re-check 7-day draft expiry using DB clock AFTER locking the deal.
        if (new Date(peekRow.expires_at).getTime() <= postLockNowMs) {
          await expireProposal(q, ctx, peekRow);
          return { ok: false as const, status: 410, error: '下書きの有効期限が切れています。', code: 'PROPOSAL_EXPIRED' };
        }
        assertApplyPermissions(ctx, peekRow);
        if (!validateAgentGenerator(peekRow.generator).ok) {
          throw new HttpError(422, '下書きの生成元情報を検証できませんでした。', 'INVALID_VALUE');
        }
        if (!validateAgentEvidence(peekRow.evidence).ok) {
          throw new HttpError(422, '下書きの根拠を検証できませんでした。', 'INVALID_EVIDENCE');
        }
        const today = String((await q('select current_date::text as d')).rows[0].d);
        const normalized = validateProposalValues(peekRow.effect_kind, peekRow.proposed_values, today, { allowPastDates: true });
        const normalizedKeys = Object.keys(normalized).sort();
        const declaredKeys = [...(peekRow.field_names ?? [])].map(String).sort();
        if (normalizedKeys.length !== declaredKeys.length || normalizedKeys.some((k, i) => k !== declaredKeys[i])) {
          throw new HttpError(422, '下書きの項目が保存時の内容と一致しません。', 'INVALID_VALUE');
        }
        const base = peekRow.base_values && typeof peekRow.base_values === 'object' && !Array.isArray(peekRow.base_values) ? peekRow.base_values as Record<string, unknown> : null;
        if (!base) throw new HttpError(422, '下書きの基準値を検証できませんでした。', 'INVALID_VALUE');
        if (peekRow.effect_kind === 'deal.update') {
          const baseKeys = Object.keys(base).sort();
          if (baseKeys.length !== declaredKeys.length || baseKeys.some((k, i) => k !== declaredKeys[i])) {
            throw new HttpError(422, '下書きの基準値と対象項目が一致しません。', 'INVALID_VALUE');
          }
          for (const field of declaredKeys) {
            if (field === 'next_step' && typeof base.next_step !== 'string') throw new HttpError(422, '下書きの基準値の型が正しくありません。', 'INVALID_VALUE');
            if (field === 'next_step_due_date' && base.next_step_due_date !== null && (typeof base.next_step_due_date !== 'string' || !isRealDay(base.next_step_due_date))) {
              throw new HttpError(422, '下書きの基準値の型が正しくありません。', 'INVALID_VALUE');
            }
          }
        } else if (Object.keys(base).length !== 0) {
          throw new HttpError(422, '下書きの基準値が正しくありません。', 'INVALID_VALUE');
        }

        const evidenceEval = await evaluateAgentDraftEvidence(q, ctx, String(deal.id), peekRow);
        if (!evidenceEval.visible) {
          throw new HttpError(409, '根拠を表示できないため、この下書きは確定できません。', 'EVIDENCE_UNAVAILABLE');
        }
        if (peekRow.effect_kind === 'deal.update' && nextStepRestricted) {
          throw new HttpError(409, 'この項目は閲覧が制限されているため確定できません。', 'FIELD_RESTRICTED');
        }

        const markAgentConflict = async (reason: string): Promise<ApplyResult> => {
          const updated = (await q(
            `update rock.ai_change_proposal
                set status = 'conflict', decided_by = $3, decided_at = clock_timestamp(), updated_at = clock_timestamp(),
                    retention_until = clock_timestamp() + make_interval(days => $4::int)
              where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
            [ctx.tenantId, peekRow.id, ctx.userId, PROPOSAL_UNJUDGED_RETENTION_DAYS],
          )).rows[0];
          if (!updated) throw new Error('agent draft conflict transition failed');
          await auditProposalState(q, ctx, updated, 'ai_proposal.conflict', 'conflict', { originKind: 'agent', reason });
          return { ok: false, status: 409, error: AGENT_PREMISE_CHANGED_MESSAGE, code: 'conflict' };
        };

        const due = peekRow.effect_kind === 'deal.update' ? normalized.next_step_due_date : normalized.due_date;
        if (typeof due === 'string' && due < today) return await markAgentConflict('PAST_DUE_DATE');
        if (!OPEN_STAGES.includes(String(deal.stage))) return await markAgentConflict('DEAL_NOT_OPEN');
        const snapshot = await computeDealContextSnapshot(q, ctx.tenantId, String(deal.id));
        if (isAgentPremiseChanged(peekRow, snapshot)) return await markAgentConflict('PREMISE_CHANGED');

        if (peekRow.effect_kind === 'deal.update') {
          if (Number(deal.version) !== Number(peekRow.base_version)) return await markAgentConflict('STALE_DEAL_VERSION');
          for (const field of declaredKeys) {
            if (field === 'next_step') {
              if (normalizeComparableText(String(deal.next_step ?? '')) !== normalizeComparableText(String(base.next_step ?? ''))) return await markAgentConflict('BASE_VALUE_CHANGED');
            } else if (field === 'next_step_due_date') {
              if (applyDateText(deal.next_step_due_date) !== applyDateText(base.next_step_due_date)) return await markAgentConflict('BASE_VALUE_CHANGED');
            } else {
              throw new HttpError(422, '下書きの項目が保存時の内容と一致しません。', 'INVALID_VALUE');
            }
          }
        } else {
          const existingTasks = (await q(
            `select title from rock.task where tenant_id = $1 and deal_id = $2 and assignee_id = $3 and status = 'open' and archived_at is null`,
            [ctx.tenantId, peekRow.target_id, ctx.userId],
          )).rows;
          const wanted = normalizeComparableText(String(normalized.title));
          if (existingTasks.some((t: any) => normalizeComparableText(String(t.title ?? '')) === wanted)) return await markAgentConflict('DUPLICATE_TASK');
        }

        let resultVersion: number | null = null;
        let resultRef: string | null = null;
        if (peekRow.effect_kind === 'deal.update') {
          const patch: Record<string, unknown> = { version: Number(peekRow.base_version) };
          if (Object.hasOwn(normalized, 'next_step')) patch.nextStep = normalized.next_step;
          if (Object.hasOwn(normalized, 'next_step_due_date')) patch.nextStepDueDate = normalized.next_step_due_date;
          try {
            const updatedDeal = await updateDealInTx(q, ctx, String(deal.id), patch) as Record<string, any>;
            resultVersion = Number(updatedDeal.version);
          } catch (e) {
            if (e instanceof HttpError && e.code === 'STALE_DEAL_VERSION') return await markAgentConflict('STALE_DEAL_VERSION');
            throw normalizeApplyInternalError(e);
          }
        } else {
          const taskPayload: Record<string, unknown> = { title: normalized.title, kind: normalized.kind ?? 'todo', priority: normalized.priority ?? 'normal', assigneeId: ctx.userId, dealId: peekRow.target_id };
          if (Object.hasOwn(normalized, 'due_date')) taskPayload.dueDate = normalized.due_date;
          try {
            const createdTask = await createTaskInTx(q, ctx, taskPayload);
            resultRef = String(createdTask.id);
          } catch (e) {
            throw normalizeApplyInternalError(e);
          }
        }

        const humanEditedFields = [...(peekRow.human_edited_fields ?? [])].map(String);
        const eventBody = humanEditedFields.length > 0 ? 'AI下書きを確定（担当者による修正あり）' : 'AI下書きを確定（修正なし）';
        // Dedicated 'ai_draft' event recorded in the same tx with created_at = now() (matches applied_at).
        // Contains no draft values or evidence text.
        await q(
          `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, created_at)
           values ($1, $2::uuid, $3::uuid, 'ai_draft', $4, now())`,
          [ctx.tenantId, String(deal.id), ctx.userId, eventBody],
        );

        const resultPayload: Record<string, unknown> = { effectKind: peekRow.effect_kind, status: 'applied', resultVersion, resultRef };
        const applyRow = (await q(
          `insert into rock.ai_proposal_apply
             (tenant_id, proposal_id, applied_by, applied_at, base_version, result_version, result_ref, result, idempotency_key, human_edited_fields, stale_evidence_applied)
           values ($1, $2, $3, now(), $4, $5, $6, $7::jsonb, $8, $9::text[], false)
           returning ${APPLY_SELECT_COLS}`,
          [ctx.tenantId, peekRow.id, ctx.userId, Number(peekRow.base_version), resultVersion, resultRef, JSON.stringify(resultPayload), idempotencyKey, humanEditedFields],
        )).rows[0];
        const appliedRow = (await q(
          `update rock.ai_change_proposal
              set status = 'applied', decided_by = $3, decided_at = clock_timestamp(), applied_at = now(), applied_by = $3, updated_at = clock_timestamp(),
                  retention_until = now() + make_interval(days => $4::int)
            where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
          [ctx.tenantId, peekRow.id, ctx.userId, PROPOSAL_APPLIED_RETENTION_DAYS],
        )).rows[0];
        if (!appliedRow) throw new Error('agent draft applied transition failed');
        await auditProposalState(q, ctx, appliedRow, 'ai_proposal.applied', 'applied', {
          originKind: 'agent', humanEditedFields, resultVersion, resultRef,
        });
        const aiWorkerName = await readAiWorkerName(q, ctx.tenantId, appliedRow.ai_worker_id);
        return {
          ok: true as const,
          body: {
            applied: true, status: 'applied', proposalId: String(appliedRow.id), effectKind: appliedRow.effect_kind,
            appliedAt: iso(applyRow.applied_at), appliedBy: String(applyRow.applied_by),
            resultVersion: applyRow.result_version === null || applyRow.result_version === undefined ? null : Number(applyRow.result_version),
            resultRef: applyRow.result_ref ?? null, result: resultPayload, idempotentReplay: false,
            proposal: toAgentDraftDto({
              row: appliedRow,
              evidenceEval,
              premiseChanged: false,
              nextStepRestricted,
              aiWorkerName,
              dealName: String(deal.name ?? ''),
              accountName: String(deal.account_name ?? ''),
              nowMs: postLockNowMs,
            }),
          },
        };
      }

      if (trialGate.has_control === true) {
        const gateNow = trialGate.db_now instanceof Date
          ? trialGate.db_now
          : (trialGate.db_now ? new Date(String(trialGate.db_now)) : new Date());
        assertTrialGateWindow(gateNow, false);
      }
      // 2. Proposal row FOR UPDATE, creator-only and target-deal write-visibility/archived check (rule only).
      const row = await lockOwnedProposal(q, ctx, idLower, { requireWritable: true });
      const nowMs = await dbNowMs(q);
      // 3. Idempotency: existing key on the same proposal is a replay; same key on another proposal is a conflict.
      const existingApply = (await q(`select ${APPLY_SELECT_COLS} from rock.ai_proposal_apply where tenant_id = $1 and idempotency_key = $2`, [ctx.tenantId, idempotencyKey])).rows[0];
      if (existingApply) {
        if (String(existingApply.proposal_id).toLowerCase() !== idLower) throw new HttpError(409, 'この冪等キーは別の提案の適用に使用されています。', 'IDEMPOTENCY_KEY_CONFLICT');
        // Re-read DB clock AFTER existingApply lookup on trial DBs (ADR-0008 R2-01 / P2-03).
        const replayNowMs = trialGate.has_control === true ? await dbNowMs(q) : nowMs;
        if (trialGate.has_control === true) assertTrialGateWindow(new Date(replayNowMs), false);
        assertApplyPermissions(ctx, row);
        const resultPayload = existingApply.result && typeof existingApply.result === 'object' && !Array.isArray(existingApply.result) ? existingApply.result as Record<string, unknown> : {};
        return { ok: true as const, body: applyResponse(row, existingApply, resultPayload, true, dealReadableFieldSet(ctx), replayNowMs) };
      }
      if (row.status === 'applied') throw new HttpError(409, 'この提案はすでに適用済みです。別の冪等キーでの再適用はできません。', 'PROPOSAL_ALREADY_APPLIED');
      if (row.status !== 'open') throw new HttpError(409, 'この提案はすでに判断済みのため適用できません。', 'PROPOSAL_NOT_OPEN');
      // 4. Expiry uses the DB clock after locks; commit expired + retention + audit, then return 410.
      if (new Date(row.expires_at).getTime() <= nowMs) {
        await expireProposal(q, ctx, row);
        return { ok: false as const, status: 410, error: '提案の有効期限が切れています。', code: 'PROPOSAL_EXPIRED' };
      }
      // M4: permission is checked immediately after expiry and before any conflict transition or payload validation.
      // A user without apply permission must receive 403 and leave the proposal open (even for a past due date or closed deal).
      assertApplyPermissions(ctx, row);
      // D32: ruleVersion must be 3 AND every ruleId must belong to v3 (buildGenerator always writes 3, so check IDs too).
      const generator = row.generator && typeof row.generator === 'object' && !Array.isArray(row.generator) ? row.generator as Record<string, unknown> : {};
      const ruleIds = Array.isArray(generator.ruleIds) ? generator.ruleIds : [];
      if (generator.ruleVersion !== 3 || ruleIds.length === 0 || !ruleIds.every((rid) => typeof rid === 'string' && rid.endsWith('_v3'))) {
        throw new HttpError(409, 'この提案は旧ルール版で生成されています。再生成した提案を適用してください。', 'UNSUPPORTED_RULE_VERSION');
      }
      // D13: stage 2a evidence allow-list; any unknown/extra key (or non-object) is rejected without changing the proposal.
      const evidence = row.evidence;
      if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) throw new HttpError(422, '提案の根拠を検証できませんでした。', 'INVALID_EVIDENCE');
      if (Object.keys(evidence as Record<string, unknown>).some((k) => !APPLY_EVIDENCE_KEYS.has(k))) throw new HttpError(422, '提案の根拠に未許可の項目が含まれています。', 'INVALID_EVIDENCE');
      // 5. Payload allow-list/type/length and due-date revalidation. A real past due date is a CAS-style conflict (409 conflict),
      //    while malformed/oversized/unknown fields remain 422 INVALID_VALUE without changing state.
      const today = String((await q('select current_date::text as d')).rows[0].d);
      const rawProposed = row.proposed_values;
      // L5: validate the complete static payload shape/types/allow-list before any conflict transition.
      // A malformed proposal must return 422 INVALID_VALUE and stay open, even if one of its dates happens to be in the past or a base field is missing.
      const normalized = validateProposalValues(row.effect_kind, rawProposed, today, { allowPastDates: true });
      const normalizedKeys = Object.keys(normalized).sort();
      const declaredKeys = [...(row.field_names ?? [])].map(String).sort();
      if (normalizedKeys.length !== declaredKeys.length || normalizedKeys.some((k, i) => k !== declaredKeys[i])) throw new HttpError(422, '提案の項目が保存時の内容と一致しません。', 'INVALID_VALUE');
      const base = row.base_values && typeof row.base_values === 'object' && !Array.isArray(row.base_values) ? row.base_values as Record<string, unknown> : null;
      if (!base) throw new HttpError(422, '提案の基準値を検証できませんでした。', 'INVALID_VALUE');
      if (row.effect_kind === 'deal.update') {
        const baseKeys = Object.keys(base).sort();
        if (baseKeys.length !== declaredKeys.length || baseKeys.some((k, i) => k !== declaredKeys[i])) {
          throw new HttpError(422, '提案の基準値と対象項目が一致しません。', 'INVALID_VALUE');
        }
        for (const field of declaredKeys) {
          if (field === 'next_step' && typeof base.next_step !== 'string') throw new HttpError(422, '提案の基準値の型が正しくありません。', 'INVALID_VALUE');
          if (field === 'next_step_due_date' && base.next_step_due_date !== null && (typeof base.next_step_due_date !== 'string' || !isRealDay(base.next_step_due_date))) {
            throw new HttpError(422, '提案の基準値の型が正しくありません。', 'INVALID_VALUE');
          }
        }
      } else if (Object.keys(base).length !== 0) {
        throw new HttpError(422, '提案の基準値が正しくありません。', 'INVALID_VALUE');
      }
      // Only after full static validation: a valid real date that is now past is a CAS-style conflict.
      const due = row.effect_kind === 'deal.update' ? normalized.next_step_due_date : normalized.due_date;
      if (typeof due === 'string' && due < today) return await markApplyConflict(q, ctx, row);
      // 6. Lock the target deal FOR UPDATE (after control/proposal), then check stage and CAS (permission was checked above).
      const deal = await dealForUpdate(q, ctx, String(row.target_id));
      // ADR-0008 §2.9 / §2.10 (P1-03 / P2-03): re-check trial expiry and synthetic declaration using DB clock_timestamp()
      // AFTER acquiring every lock on trial DBs (non-trial DBs skip extra clock round-trip).
      if (trialGate.has_control === true) {
        const postDealNowMs = await dbNowMs(q);
        assertTrialGateWindow(new Date(postDealNowMs), false);
      }
      if (!OPEN_STAGES.includes(String(deal.stage))) return await markApplyConflict(q, ctx, row);
      if (row.effect_kind === 'deal.update') {
        if (Number(deal.version) !== Number(row.base_version)) return await markApplyConflict(q, ctx, row);
        for (const field of declaredKeys) {
          if (field === 'next_step') {
            if (normalizeComparableText(String(deal.next_step ?? '')) !== normalizeComparableText(String(base.next_step ?? ''))) return await markApplyConflict(q, ctx, row);
          } else if (field === 'next_step_due_date') {
            if (applyDateText(deal.next_step_due_date) !== applyDateText(base.next_step_due_date)) return await markApplyConflict(q, ctx, row);
          } else {
            throw new HttpError(422, '提案の項目が保存時の内容と一致しません。', 'INVALID_VALUE');
          }
        }
      } else {
        // D5: after locking the deal, compare this assignee's open unarchived tasks in this deal using the shared normalizer.
        const existingTasks = (await q(
          `select title from rock.task where tenant_id = $1 and deal_id = $2 and assignee_id = $3 and status = 'open' and archived_at is null`,
          [ctx.tenantId, row.target_id, ctx.userId],
        )).rows;
        const wanted = normalizeComparableText(String(normalized.title));
        if (existingTasks.some((t: any) => normalizeComparableText(String(t.title ?? '')) === wanted)) return await markApplyConflict(q, ctx, row);
      }
      // 7. Execute the existing business command in this transaction, sharing all validation/history/audit/outbox logic.
      let resultVersion: number | null = null;
      let resultRef: string | null = null;
      if (row.effect_kind === 'deal.update') {
        const patch: Record<string, unknown> = { version: Number(row.base_version) };
        if (Object.hasOwn(normalized, 'next_step')) patch.nextStep = normalized.next_step;
        if (Object.hasOwn(normalized, 'next_step_due_date')) patch.nextStepDueDate = normalized.next_step_due_date;
        try {
          const updatedDeal = await updateDealInTx(q, ctx, String(deal.id), patch) as Record<string, any>;
          resultVersion = Number(updatedDeal.version);
        } catch (e) {
          if (e instanceof HttpError && e.code === 'STALE_DEAL_VERSION') return await markApplyConflict(q, ctx, row);
          throw normalizeApplyInternalError(e);
        }
      } else {
        const taskPayload: Record<string, unknown> = { title: normalized.title, kind: normalized.kind ?? 'todo', priority: normalized.priority ?? 'normal', assigneeId: ctx.userId, dealId: row.target_id };
        if (Object.hasOwn(normalized, 'due_date')) taskPayload.dueDate = normalized.due_date;
        try {
          const createdTask = await createTaskInTx(q, ctx, taskPayload);
          resultRef = String(createdTask.id);
        } catch (e) {
          throw normalizeApplyInternalError(e);
        }
      }
      // 8. Apply ledger + terminal proposal state + success audit all in the same transaction. applied_at is transaction now().
      const resultPayload: Record<string, unknown> = { effectKind: row.effect_kind, status: 'applied', resultVersion, resultRef };
      const applyRow = (await q(
        `insert into rock.ai_proposal_apply
           (tenant_id, proposal_id, applied_by, applied_at, base_version, result_version, result_ref, result, idempotency_key, human_edited_fields, stale_evidence_applied)
         values ($1, $2, $3, now(), $4, $5, $6, $7::jsonb, $8, $9::text[], false)
         returning ${APPLY_SELECT_COLS}`,
        [ctx.tenantId, row.id, ctx.userId, Number(row.base_version), resultVersion, resultRef, JSON.stringify(resultPayload), idempotencyKey, [...(row.human_edited_fields ?? [])].map(String)],
      )).rows[0];
      const appliedRow = (await q(
        `update rock.ai_change_proposal
            set status = 'applied', decided_by = $3, decided_at = clock_timestamp(), applied_at = now(), applied_by = $3, updated_at = clock_timestamp(),
                retention_until = now() + make_interval(days => $4::int)
          where tenant_id = $1 and id = $2 and status = 'open' returning ${PROPOSAL_RETURN_COLS}`,
        [ctx.tenantId, row.id, ctx.userId, PROPOSAL_APPLIED_RETENTION_DAYS],
      )).rows[0];
      if (!appliedRow) throw new Error('proposal applied transition failed');
      await auditProposalState(q, ctx, appliedRow, 'ai_proposal.applied', 'applied', { resultVersion, resultRef });
      return { ok: true as const, body: applyResponse(appliedRow, applyRow, resultPayload, false, dealReadableFieldSet(ctx), nowMs) };
    });
    if (!outcome.ok) await denial(outcome.code);
    return outcome;
  } catch (e) {
    if (e instanceof HttpError) {
      if (e.code) await denial(e.code);
      throw e;
    }
    const dbCode = e && typeof e === 'object' ? (e as { code?: string }).code : undefined;
    const constraint = e && typeof e === 'object' ? String((e as { constraint?: string }).constraint ?? '') : '';
    // L2: surface lock/serialization timeouts as a stable retryable error with a denial audit, never a bare 500.
    if (dbCode && ['40001', '40P01', '55P03', '57014'].includes(dbCode)) {
      const code = 'APPLY_RETRY_REQUIRED';
      try { await denial(code); } catch { /* best effort: the fixed 503 response must not be masked by audit trouble */ }
      throw new HttpError(503, '他の操作と競合したため適用を完了できませんでした。提案は変更されていません。少し待ってから再試行してください。', code);
    }
    if (dbCode === '23505') {
      const code = constraint.includes('idempotency_key') ? 'IDEMPOTENCY_KEY_CONFLICT' : constraint.includes('pkey') ? 'PROPOSAL_ALREADY_APPLIED' : 'APPLY_CONFLICT';
      await denial(code);
      throw new HttpError(409, code === 'IDEMPOTENCY_KEY_CONFLICT' ? 'この冪等キーは別の提案の適用に使用されています。' : 'この提案はすでに適用済みです。', code);
    }
    throw e;
  }
}

async function readOptionalJson(c: Context<AppEnv>): Promise<unknown> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new HttpError(400, '入力を読み取れません。'); }
}

function proposalRoute(fn: (c: Context<AppEnv>) => Promise<Response>) {
  return async (c: Context<AppEnv>) => {
    try { return await fn(c); } catch (e) {
      if (e instanceof HttpError) {
        const code = e.code || defaultErrorCode(e.status);
        return jsonError(c, e.status, e.message, code, { errorId: e.errorId, cause: e, alreadyLogged: Boolean(e.errorId), preserveMessage: true });
      }
      throw e;
    }
  };
}

export function mountProposals(app: Hono<AppEnv>, db: Db): void {
  const gated = (fn: (c: Context<AppEnv>) => Promise<Response>) => proposalRoute(async (c) => {
    if (!p03ProposalsEnabled()) throw new HttpError(404, '見つかりません。');
    return fn(c);
  });

  // Availability is intentionally available even when the deploy flag is off, so the UI can stay hidden without errors.
  app.get('/proposals/availability', proposalRoute(async (c) => c.json(await availability(db, c.var.ctx))));
  app.get('/agent-drafts/counts', proposalRoute(async (c) => c.json(await listAgentDraftCounts(db, c.var.ctx))));

  app.get('/deals/:id/proposals', gated(async (c) => c.json(await listDealProposals(db, c.var.ctx, requireId(c.req.param('id') ?? '', '商談が見つかりません。')))));
  app.get('/deals/:id/agent-drafts', gated(async (c) => c.json(await listDealAgentDrafts(db, c.var.ctx, requireId(c.req.param('id') ?? '', '商談が見つかりません。')))));
  app.post('/deals/:id/proposals/conflicts', gated(async (c) => c.json(await previewProposalConflicts(db, c.var.ctx, requireId(c.req.param('id') ?? '', '商談が見つかりません。'), await readJson(c)))));
  app.post('/deals/:id/proposals', gated(async (c) => c.json(await generateProposals(db, c.var.ctx, requireId(c.req.param('id') ?? '', '商談が見つかりません。'), await readJson(c)), 201)));

  app.get('/proposal-control', gated(async (c) => c.json(await readControl(db, c.var.ctx))));
  app.put('/proposal-control', gated(async (c) => c.json(await updateControl(db, c.var.ctx, await readJson(c)))));
  // ADR-0007 WP4/WP5/D35/D41: apply is mounted OUTSIDE gated so flag-OFF returns the fixed 409 (with denial audit), not 404.
  // Entry guards run before reading the body/ID; passing them enters the atomic apply pipeline in the same module.
  app.post('/proposals/:id/apply', proposalRoute(async (c) => {
    await enterProposalApply(db, c);
    const body = await readJson(c);
    const r = await applyProposal(db, c.var.ctx, c.req.param('id') ?? '', body);
    if (!r.ok) return jsonError(c, r.status, r.error, r.code);
    return c.json(r.body);
  }));

  app.post('/proposals/purge', gated(async (c) => {
    await requireAdmin(db, c.var.ctx, 'ai_proposal.purge');
    const b = only(await readJson(c), ['confirm']);
    if (b.confirm !== true) throw new HttpError(422, 'パージを実行するには confirm: true を指定してください。', 'INVALID_VALUE');
    return c.json(await purgeProposals(db, c.var.ctx));
  }));

  app.post('/proposals/:id/reject', gated(async (c) => {
    only(await readOptionalJson(c), []);
    const r = await rejectProposal(db, c.var.ctx, requireId(c.req.param('id') ?? '', '提案が見つかりません。'));
    if (!r.ok) return jsonError(c, r.status, r.error, r.code);
    return c.json(r.outcome ? { proposal: r.proposal, outcome: r.outcome } : { proposal: r.proposal });
  }));
  app.post('/proposals/:id/revision', gated(async (c) => {
    const r = await reviseProposal(db, c.var.ctx, requireId(c.req.param('id') ?? '', '提案が見つかりません。'), await readJson(c));
    if (!r.ok) return jsonError(c, r.status, r.error, r.code);
    return c.json({ proposal: r.proposal, supersededProposalId: r.supersededProposalId }, 201);
  }));
  app.get('/proposals/:id', gated(async (c) => c.json(await getProposal(db, c.var.ctx, requireId(c.req.param('id') ?? '', '提案が見つかりません。')))));
}
