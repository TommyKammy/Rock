// ADR-0008 Stage 1 & 2: AI worker separate principal, admin management APIs,
// single-transaction lock-ordered request guard, DB-direct next_step restriction reader, and scope helper.
// Does NOT create rock.app_user rows and does NOT call AccessKit.
// Reads rock.access_policy_override directly from DB ONLY to check Deal.next_step read restriction (ADR-0008 v1.2 / Q9).
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { type Db, type Q, runWithTenant } from '@rock/db';
import { AI_WORKER_VISIBLE_DEALS, type AiWorkerPrincipal, type Ctx, HttpError, assertAdmin } from '../access.ts';
import {
  AUDIT_WRITE_FAILED_CODE,
  AUDIT_WRITE_FAILED_MESSAGES,
  emitAuditWriteAlert,
  recordAudit,
  recordDenied,
  recordUnknownAuthAttempt,
} from '../audit.ts';
import { type PolicyEnv, readRuntimeControlInTx, resolveDataPolicy } from '../data-policy.ts';
import type { AppEnv } from '../env.ts';
import { logServerError, newErrorId } from '../error-response.ts';
import { aiWorkerEnabled, p03ProposalsEnabled } from '../features.ts';
import { readJson } from '../http.ts';
import { isValidIncidentRef } from './proposals.ts';
import { AI_WORKER_TOKEN_PREFIX, constantTimeEqual, newOpaqueToken, sha256Hex } from '../request-auth.ts';
import { bool, isUuid, only, text, uuid } from '../validation.ts';

export const AI_WORKER_ROLE = 'stalled_deal_drafter' as const;
export const AI_WORKER_MAX_REGISTRATION_DAYS = 90;
export const AI_WORKER_MAX_TOKEN_DAYS = 30;
export const AI_WORKER_MINUTE_LIMIT = 60;
export const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const TOKEN_FORMAT_RE = /^rock_aw_[A-Za-z0-9_-]{32,}$/;
const FORBIDDEN_TRIAL_DBS = new Set(['rock_mvp_test_g2_20261225']);
const RETRYABLE_PG_CODES = new Set(['40001', '40P01', '55P03', '57014']);

export class AuditWriteError extends Error {
  readonly cause: unknown;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'AuditWriteError';
    this.cause = cause;
  }
}

/** Shared DB safety check for all AI worker host CLIs. */
export function assertTrialTargetDbName(env: Record<string, string | undefined>): string {
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください（既定値へは接続しません）。');
  if (!/^rock_mvp_test_[a-z0-9_]+$/.test(dbName)) {
    throw new Error(`対象 DB 名 ${dbName} は rock_mvp_test_<slug> 形式である必要があります。`);
  }
  if (FORBIDDEN_TRIAL_DBS.has(dbName)) {
    throw new Error(`対象 DB ${dbName}（G2-local 等）では AI 担当者試行 CLI を実行できません。`);
  }
  return dbName;
}

/** Exact millisecond conversion (never Date.parse(String(Date)), which truncates sub-second ms). */
export function toEpochMs(v: Date | string): number {
  return v instanceof Date ? v.getTime() : Date.parse(v);
}

/** Reads a single DB clock_timestamp() and derives Date/ms, microsecond UTC text, JST date, and JST minute bucket from it. */
export async function readDbClock(q: Q): Promise<{ now: Date; nowMs: number; nowUs: string; minuteKey: string; dayKey: string; todayIso: string }> {
  const row = (await q(
    `select ts,
            to_char(ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as now_us,
            to_char(ts at time zone 'Asia/Tokyo', 'YYYYMMDDHH24MI') as minute_key,
            to_char(ts at time zone 'Asia/Tokyo', 'YYYYMMDD') as day_key,
            to_char(ts at time zone 'Asia/Tokyo', 'YYYY-MM-DD') as today_iso
       from (select clock_timestamp() as ts) t`,
  )).rows[0] as { ts: Date | string; now_us: string; minute_key: string; day_key: string; today_iso: string };
  const now = row.ts instanceof Date ? row.ts : new Date(row.ts);
  return {
    now,
    nowMs: now.getTime(),
    nowUs: String(row.now_us),
    minuteKey: String(row.minute_key),
    dayKey: String(row.day_key),
    todayIso: String(row.today_iso),
  };
}

/**
 * Matches proposals.ts effective enabled/stopped semantics (ADR-0008 Q2 Option A):
 * requires ROCK_P0_3_PROPOSALS_ENABLED=true AND an explicit rock.ai_proposal_control row with enabled=true.
 */
export function evaluateProposalControlState(
  env: PolicyEnv,
  propCtl: { enabled?: boolean } | undefined,
): { enabled: true; code: null } | { enabled: false; code: 'PROPOSALS_FEATURE_DISABLED' | 'PROPOSALS_TENANT_DISABLED' } {
  if (!p03ProposalsEnabled(env)) {
    return { enabled: false, code: 'PROPOSALS_FEATURE_DISABLED' };
  }
  if (!propCtl || propCtl.enabled !== true) {
    return { enabled: false, code: 'PROPOSALS_TENANT_DISABLED' };
  }
  return { enabled: true, code: null };
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * ADR-0008 v1.2 / Q9: reads rock.access_policy_override directly inside the caller's DB transaction
 * (never uses the in-process authz.ts cache). Returns true if either `rep` or `manager` denies Deal.next_step.
 * Fails closed (throws 503) if the row cannot be read or has an invalid shape.
 */
export async function readNextStepDeniedForTenantInTx(
  q: Q,
  tenantId: string,
  opts: { lock?: boolean } = {},
): Promise<boolean> {
  const lockSql = opts.lock === false ? '' : ' for share';
  let row: { overrides?: unknown } | undefined;
  try {
    row = (await q(
      `select overrides from rock.access_policy_override where tenant_id = $1${lockSql}`,
      [tenantId],
    )).rows[0];
  } catch (e) {
    if (e && typeof e === 'object' && RETRYABLE_PG_CODES.has(String((e as { code?: string }).code ?? ''))) throw e;
    throw new HttpError(503, '動的権限ポリシーを確認できないため処理を中止しました。', 'POLICY_STORE_UNAVAILABLE');
  }
  if (!row) return false;
  const overrides = row.overrides;
  if (!isPlainRecord(overrides)) {
    throw new HttpError(503, '動的権限ポリシーの形式が正しくないため処理を中止しました。', 'POLICY_STORE_UNAVAILABLE');
  }
  for (const role of ['rep', 'manager'] as const) {
    const roleVal = overrides[role];
    if (roleVal === undefined) continue;
    if (!isPlainRecord(roleVal)) {
      throw new HttpError(503, '動的権限ポリシーの形式が正しくないため処理を中止しました。', 'POLICY_STORE_UNAVAILABLE');
    }
    const denyFields = roleVal.denyFields;
    if (denyFields === undefined) continue;
    if (!isPlainRecord(denyFields)) {
      throw new HttpError(503, '動的権限ポリシーの形式が正しくないため処理を中止しました。', 'POLICY_STORE_UNAVAILABLE');
    }
    const dealFields = denyFields.Deal;
    if (dealFields === undefined) continue;
    if (!Array.isArray(dealFields) || dealFields.some((x) => typeof x !== 'string')) {
      throw new HttpError(503, '動的権限ポリシーの形式が正しくないため処理を中止しました。', 'POLICY_STORE_UNAVAILABLE');
    }
    if (dealFields.includes('next_step')) return true;
  }
  return false;
}

export type AiWorkerStopKind = 'normal' | 'incident';
export type AiWorkerGuardAction = 'list' | 'context' | 'submit' | 'status' | 'stage1_probe';

export type AiWorkerDenial = {
  ok: false;
  status: number;
  code: string;
  error: string;
  retryable: boolean;
  errorId?: string;
};

export type AiWorkerGuardResult =
  | { ok: true; principal: AiWorkerPrincipal; dbNow: string; minuteUsed: number }
  | AiWorkerDenial;

export type AiWorkerGuardedContext = {
  principal: AiWorkerPrincipal;
  clock: { now: Date; nowMs: number; nowUs: string; minuteKey: string; dayKey: string; todayIso: string };
  minuteUsed: number;
  stage: '1' | '2' | '3' | 'awaiting_report';
  denyWithAudit: (status: number, code: string, error: string, retryable: boolean, extraDetail?: Record<string, unknown>) => Promise<AiWorkerDenial>;
};

export type AiWorkerTxResult<T> =
  | { ok: true; status: number; body: T }
  | AiWorkerDenial;

export type AiWorkerControlDto = {
  tenantId: string;
  stage: '1' | '2' | '3' | 'awaiting_report';
  expiresAt: string;
  stopped: boolean;
  stopKind: AiWorkerStopKind | null;
  stoppedAt: string | null;
  stoppedBy: string | null;
  stoppedByLabel: string | null;
  stopReason: string | null;
  resumedAt: string | null;
  resumedBy: string | null;
  resumeReason: string | null;
  incidentRef: string | null;
  endedAt: string | null;
  endedBy: string | null;
  endReason: string | null;
};

export type AiWorkerDto = {
  id: string;
  tenantId: string;
  name: string;
  roleName: typeof AI_WORKER_ROLE;
  sponsorUserId: string;
  fallbackSponsorUserId: string | null;
  status: 'active' | 'revoked';
  version: number;
  registeredExpiresAt: string;
  tokenId: string | null;
  tokenExpiresAt: string | null;
  tokenRevokedAt: string | null;
  hasActiveToken: boolean;
  assignments: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = new Date(v as string | Date);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function parseIsoTimestamp(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !ISO_TS_RE.test(raw.trim())) {
    throw new HttpError(422, `${label}はタイムゾーン付き ISO-8601 形式で指定してください。`, 'VALIDATION_ERROR');
  }
  const ms = Date.parse(raw.trim());
  if (!Number.isFinite(ms)) {
    throw new HttpError(422, `${label}の日時が正しくありません。`, 'VALIDATION_ERROR');
  }
  return new Date(ms).toISOString();
}

function normalizeRunId(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !RUN_ID_RE.test(raw)) return null;
  return raw;
}

function controlDto(row: Record<string, any>): AiWorkerControlDto {
  return {
    tenantId: String(row.tenant_id),
    stage: row.stage,
    expiresAt: iso(row.expires_at)!,
    stopped: row.stopped === true,
    stopKind: row.stop_kind ?? null,
    stoppedAt: iso(row.stopped_at),
    stoppedBy: row.stopped_by ? String(row.stopped_by) : null,
    stoppedByLabel: row.stopped_by_label ? String(row.stopped_by_label) : null,
    stopReason: row.stop_reason ? String(row.stop_reason) : null,
    resumedAt: iso(row.resumed_at),
    resumedBy: row.resumed_by ? String(row.resumed_by) : null,
    resumeReason: row.resume_reason ? String(row.resume_reason) : null,
    incidentRef: row.incident_ref ? String(row.incident_ref) : null,
    endedAt: iso(row.ended_at),
    endedBy: row.ended_by ? String(row.ended_by) : null,
    endReason: row.end_reason ? String(row.end_reason) : null,
  };
}

function workerDto(row: Record<string, any>, assignments: string[], nowMs: number): AiWorkerDto {
  const tokenExp = iso(row.token_expires_at);
  const tokenRev = iso(row.token_revoked_at);
  const hasActiveToken = Boolean(row.token_id && row.token_hash && !tokenRev && tokenExp && Date.parse(tokenExp) > nowMs);
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    name: String(row.name),
    roleName: AI_WORKER_ROLE,
    sponsorUserId: String(row.sponsor_user_id),
    fallbackSponsorUserId: row.fallback_sponsor_user_id ? String(row.fallback_sponsor_user_id) : null,
    status: row.status === 'active' ? 'active' : 'revoked',
    version: Number(row.version ?? 1),
    registeredExpiresAt: iso(row.registered_expires_at)!,
    tokenId: row.token_id ? String(row.token_id) : null,
    tokenExpiresAt: tokenExp,
    tokenRevokedAt: tokenRev,
    hasActiveToken,
    assignments,
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

const WORKER_COLS = `id, tenant_id, name, role_name, sponsor_user_id, fallback_sponsor_user_id, status, version,
  registered_expires_at, to_char(registered_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as registered_expires_at_us,
  token_id, token_hash, token_expires_at, to_char(token_expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as token_expires_at_us,
  token_revoked_at, created_by, created_at, updated_at`;

const CONTROL_COLS = `singleton, tenant_id, stage, expires_at,
  to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as expires_at_us,
  stopped, stop_kind, stopped_at, stopped_by,
  stopped_by_label, stop_reason, resumed_at, resumed_by, resume_reason, incident_ref, ended_at, ended_by, end_reason`;

async function loadActiveUser(q: Q, tenantId: string, userId: string): Promise<{ id: string; active: boolean } | null> {
  const r = (await q(
    'select id, active from rock.app_user where tenant_id = $1 and id = $2',
    [tenantId, userId],
  )).rows[0];
  return r ? { id: String(r.id), active: r.active === true } : null;
}

async function resolveActiveSponsorIdLocked(
  q: Q,
  tenantId: string,
  sponsorId: string,
  fallbackSponsorId: string | null,
): Promise<string | null> {
  const ids = [...new Set([sponsorId, ...(fallbackSponsorId ? [fallbackSponsorId] : [])])].sort();
  const rows = (await q(
    `select id, active from rock.app_user
      where tenant_id = $1 and id = any($2::uuid[])
      order by id asc
      for share`,
    [tenantId, ids],
  )).rows as { id: string; active: boolean }[];
  const activeById = new Map(rows.map((r) => [String(r.id), r.active === true]));
  if (activeById.get(sponsorId)) return sponsorId;
  if (fallbackSponsorId && activeById.get(fallbackSponsorId)) return fallbackSponsorId;
  return null;
}

async function resolveActiveSponsorId(q: Q, tenantId: string, sponsorId: string, fallbackSponsorId: string | null): Promise<string | null> {
  return resolveActiveSponsorIdLocked(q, tenantId, sponsorId, fallbackSponsorId);
}

async function lockControlRow(q: Q, tenantId: string): Promise<Record<string, any>> {
  const row = (await q(
    `select ${CONTROL_COLS} from rock.ai_worker_control where singleton = true and tenant_id = $1 for update`,
    [tenantId],
  )).rows[0];
  if (!row) {
    throw new HttpError(409, 'AI担当者試行の制御行が初期化されていません。先に ai-worker:init CLI を実行してください。', 'AI_WORKER_TRIAL_NOT_INITIALIZED');
  }
  return row;
}

async function incrementMinuteBucket(q: Q, tenantId: string, bucketKey: string, now: Date): Promise<{ key: string; used: number }> {
  const used = Number((await q(
    `insert into rock.ai_worker_usage (tenant_id, bucket_kind, bucket_key, used_count, updated_at)
     values ($1, 'minute', $2, 1, $3::timestamptz)
     on conflict (tenant_id, bucket_kind, bucket_key) do update
       set used_count = rock.ai_worker_usage.used_count + 1,
           updated_at = $3::timestamptz
     returning used_count`,
    [tenantId, bucketKey, now.toISOString()],
  )).rows[0].used_count);
  return { key: bucketKey, used };
}

/**
 * ADR-0008 §2.1 / §2.3 / §2.9 / §2.10 / §2.11:
 * Single-transaction AI worker guard and business operation runner.
 * - Lock order: ai_environment_control -> ai_proposal_control -> ai_worker_control -> ai_worker ->
 *   sponsors -> tenant -> (optional caller beforeClockLock for proposals/deal) -> readDbClock().
 * - Evaluates every limit and expiry using DB clock_timestamp() AFTER all locks are acquired.
 * - Returns authenticated denials as values so minute counter and denied audit commit cleanly.
 */
export async function runAiWorkerGuardedTx<T, L = void>(
  db: Db,
  input: {
    rawToken: string | undefined;
    runId?: string | null;
    action: AiWorkerGuardAction;
    method: string;
    path: string;
    env?: PolicyEnv;
    requireStage2Or3?: boolean;
    /** Optional hook invoked AFTER auth/control/tenant locks and BEFORE readDbClock() to lock proposal/deal rows in strict ADR order. */
    lockTargets?: (q: Q, principal: AiWorkerPrincipal) => Promise<L>;
    handler: (q: Q, gctx: AiWorkerGuardedContext, locked: L) => Promise<AiWorkerTxResult<T>>;
  },
): Promise<AiWorkerTxResult<T>> {
  const env = input.env ?? process.env;
  const action = input.action;
  const method = input.method;
  const path = input.path;

  const tenantId = (env.ROCK_TENANT_ID ?? '').trim();
  if (!isUuid(tenantId)) {
    return { ok: false, status: 503, code: 'AI_WORKER_CONFIG_INVALID', error: '試行テナント（ROCK_TENANT_ID）が設定されていません。', retryable: false };
  }
  const rawToken = typeof input.rawToken === 'string' ? input.rawToken.trim() : '';
  if (!TOKEN_FORMAT_RE.test(rawToken)) {
    recordUnknownAuthAttempt('ai_worker_bearer', method, path);
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'AI担当者用トークンが正しくありません。', retryable: false };
  }
  const runId = normalizeRunId(input.runId);
  const candidateHash = sha256Hex(rawToken);
  const useDb = db.app ?? db;

  try {
    return await runWithTenant(tenantId, () => useDb.write(async (q): Promise<AiWorkerTxResult<T>> => {
      // Non-locking MVCC snapshot read BEFORE acquiring locks (ADR-0008 Q1 Option A).
      const preSnap = (await q(
        `select id, version, token_id from rock.ai_worker where tenant_id = $1 and status = 'active'`,
        [tenantId],
      )).rows[0] as { id: string; version: number; token_id: string | null } | undefined;
      const preLockWorker = preSnap
        ? { id: String(preSnap.id), version: Number(preSnap.version), tokenId: preSnap.token_id ? String(preSnap.token_id) : null }
        : null;

      // Lock order 1: ai_environment_control FOR SHARE
      const envControl = await readRuntimeControlInTx(q, 'share');
      // Lock order 2: ai_proposal_control FOR SHARE
      const propCtl = (await q(
        'select enabled, stop_kind from rock.ai_proposal_control where tenant_id = $1 for share',
        [tenantId],
      )).rows[0] as { enabled?: boolean; stop_kind?: string | null } | undefined;
      // Lock order 3: ai_worker_control FOR UPDATE (serializes AI requests and minute counter)
      const ctl = (await q(
        `select ${CONTROL_COLS} from rock.ai_worker_control where singleton = true and tenant_id = $1 for update`,
        [tenantId],
      )).rows[0] as Record<string, any> | undefined;
      // Lock order 4: active ai_worker FOR SHARE
      const worker = (await q(
        `select ${WORKER_COLS} from rock.ai_worker where tenant_id = $1 and status = 'active' for share`,
        [tenantId],
      )).rows[0] as Record<string, any> | undefined;
      // Lock order 5: primary + fallback sponsors locked in deterministic id order
      const activeSponsorId = worker
        ? await resolveActiveSponsorIdLocked(
            q,
            tenantId,
            String(worker.sponsor_user_id),
            worker.fallback_sponsor_user_id ? String(worker.fallback_sponsor_user_id) : null,
          )
        : null;
      // Lock order 6: FK-compatible tenant lock
      await q('select id from rock.tenant where id = $1 for key share', [tenantId]);

      // Verify token against the active worker row before locking business targets or counting usage.
      if (!worker || !worker.token_hash || !worker.token_id || worker.token_revoked_at !== null) {
        recordUnknownAuthAttempt('ai_worker_bearer', method, path);
        return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'AI担当者用トークンが無効または取り消されています。', retryable: false };
      }
      if (!constantTimeEqual(String(worker.token_hash), candidateHash)) {
        recordUnknownAuthAttempt('ai_worker_bearer', method, path);
        return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'AI担当者用トークンが正しくありません。', retryable: false };
      }

      const workerId = String(worker.id);
      const tokenId = String(worker.token_id);
      const sponsorId = String(worker.sponsor_user_id);

      const principal: AiWorkerPrincipal = {
        kind: 'ai_worker',
        tenantId,
        aiWorkerId: workerId,
        name: String(worker.name),
        roleName: AI_WORKER_ROLE,
        sponsorUserId: sponsorId,
        activeSponsorUserId: activeSponsorId ?? sponsorId,
        tokenId,
        runId,
      };

      // Lock order 7: caller-supplied proposal/deal locks (before reading the DB clock).
      const locked = input.lockTargets ? await input.lockTargets(q, principal) : (undefined as unknown as L);

      // Single DB wall-clock timestamp AFTER ALL locks have been acquired (ADR-0008 §2.9 / §2.10).
      const clock = await readDbClock(q);
      const dbNow = clock.now;

      // Evaluate trial/registration/token expiry strictly at PostgreSQL microsecond precision.
      const expiryFlags = (await q(
        `select
           ($2::timestamptz <= $1::timestamptz) as trial_expired,
           ($3::timestamptz <= $1::timestamptz) as reg_expired,
           ($4::timestamptz <= $1::timestamptz) as tok_expired`,
        [
          clock.nowUs,
          ctl?.expires_at_us ? String(ctl.expires_at_us) : null,
          worker.registered_expires_at_us ? String(worker.registered_expires_at_us) : null,
          worker.token_expires_at_us ? String(worker.token_expires_at_us) : null,
        ],
      )).rows[0] as { trial_expired: boolean | null; reg_expired: boolean | null; tok_expired: boolean | null };

      // Authenticated from here on: count minute usage and audit every denial inside the SAME transaction.
      const minute = await incrementMinuteBucket(q, tenantId, clock.minuteKey, dbNow);
      const writeAuditOrFail = async (entry: Parameters<typeof recordAudit>[2]): Promise<void> => {
        try {
          await recordAudit(q, {
            tenantId,
            userId: null,
            authMethod: 'ai_worker',
            tokenId,
            aiWorkerId: workerId,
            runId,
          }, entry);
        } catch (auditErr) {
          throw new AuditWriteError(auditErr);
        }
      };
      const denyWithAudit = async (
        status: number,
        code: string,
        error: string,
        retryable: boolean,
        extraDetail: Record<string, unknown> = {},
      ): Promise<AiWorkerDenial> => {
        await writeAuditOrFail({
          actorLabel: String(worker.name),
          action: `ai_worker.${action}`,
          objectType: 'ai_worker',
          objectId: workerId,
          outcome: 'denied',
          detail: { reason: code, sponsorUserId: activeSponsorId ?? sponsorId, minuteKey: minute.key, minuteUsed: minute.used, ...extraDetail },
        });
        return { ok: false, status, code, error, retryable };
      };

      if (minute.used > AI_WORKER_MINUTE_LIMIT) {
        return denyWithAudit(429, 'RATE_LIMITED', '1分あたりの上限回数（60回）に達しました。', true);
      }
      if (!aiWorkerEnabled(env)) {
        return denyWithAudit(403, 'AI_WORKER_DISABLED', 'AI担当者の試行フラグが無効です。', false);
      }
      if (!ctl) {
        return denyWithAudit(403, 'AI_WORKER_TRIAL_NOT_INITIALIZED', '試行の制御行が見つかりません。', false);
      }
      if (ctl.ended_at !== null) {
        return denyWithAudit(403, 'AI_WORKER_TRIAL_ENDED', '試行はすでに終了しています。', false);
      }
      if (ctl.stage === 'awaiting_report') {
        return denyWithAudit(403, 'AI_WORKER_AWAITING_REPORT', '試行は報告待ちのため停止中です。', false);
      }
      if (input.requireStage2Or3 && ctl.stage !== '2' && ctl.stage !== '3') {
        return denyWithAudit(403, 'AI_WORKER_STAGE_NOT_OPEN', '現在の試行段階ではこの操作を利用できません。', false);
      }
      if (expiryFlags.trial_expired === true) {
        return denyWithAudit(403, 'AI_WORKER_TRIAL_EXPIRED', '試行の有効期限が切れています。', false);
      }
      if (!envControl.exists) {
        return denyWithAudit(503, 'ENV_CONTROL_MISSING', '環境制御行（ai_environment_control）が存在しないためAI担当者は実行できません。', false);
      }
      if (envControl.runtimeStopped) {
        return denyWithAudit(403, 'EMERGENCY_STOPPED', '環境単位の緊急停止が有効です。', false);
      }
      const policy = resolveDataPolicy(env, dbNow);
      if (policy.effectiveMode !== 'synthetic-only') {
        return denyWithAudit(403, 'SYNTHETIC_DECLARATION_INVALID', '有効な合成データ専用宣言がありません。', false);
      }
      const externalAiEffective = envControl.externalAiOverride === true || envControl.externalAiOverride === false
        ? envControl.externalAiOverride
        : policy.externalAiEnvEnabled;
      if (externalAiEffective) {
        return denyWithAudit(403, 'EXTERNAL_AI_MUST_BE_OFF', '外部AI送信が有効なためAI担当者は実行できません。', false);
      }
      if (policy.mcpEnvEnabled) {
        return denyWithAudit(403, 'MCP_MUST_BE_OFF', 'MCPが有効なためAI担当者は実行できません。', false);
      }
      const propState = evaluateProposalControlState(env, propCtl);
      if (!propState.enabled) {
        return denyWithAudit(403, propState.code, '提案機能が有効でないか停止中のためAI担当者は実行できません。', false);
      }
      if (ctl.stopped === true) {
        return denyWithAudit(403, ctl.stop_kind === 'incident' ? 'AI_WORKER_INCIDENT_STOPPED' : 'AI_WORKER_STOPPED', 'AI担当者は停止中です。', false);
      }
      if (expiryFlags.reg_expired === true) {
        return denyWithAudit(401, 'AI_WORKER_REGISTRATION_EXPIRED', 'AI担当者の登録期限が切れています。', false);
      }
      if (expiryFlags.tok_expired === true) {
        return denyWithAudit(401, 'AI_WORKER_TOKEN_EXPIRED', 'AI担当者用トークンの期限が切れています。', false);
      }
      if (!activeSponsorId) {
        return denyWithAudit(403, 'SPONSOR_INACTIVE', '有効な責任者（および代替責任者）がいません。', false);
      }
      // Reject requests that waited across a registration or token update (e.g. sponsor change A -> B).
      if (preLockWorker && (
        workerId !== preLockWorker.id
        || Number(worker.version) !== preLockWorker.version
        || (preLockWorker.tokenId !== null && tokenId !== preLockWorker.tokenId)
      )) {
        return denyWithAudit(409, 'AI_WORKER_REGISTRATION_CHANGED', 'AI担当者の登録内容（責任者等）が変更されたため、変更前の要求を拒否しました。', true);
      }

      const gctx: AiWorkerGuardedContext = {
        principal,
        clock,
        minuteUsed: minute.used,
        stage: ctl.stage,
        denyWithAudit,
      };
      return await input.handler(q, gctx, locked);
    }));
  } catch (e: any) {
    if (e instanceof AuditWriteError) {
      // Reuse the errorId and avoid double-alerting if recordPreDisclosureAuditInTx already logged & alerted.
      if (e.cause instanceof HttpError && e.cause.code === AUDIT_WRITE_FAILED_CODE && e.cause.errorId) {
        return { ok: false, status: 503, code: AUDIT_WRITE_FAILED_CODE, error: e.cause.message || AUDIT_WRITE_FAILED_MESSAGES.generic, retryable: true, errorId: e.cause.errorId };
      }
      const errorId = newErrorId();
      logServerError(errorId, 'ai_worker.guard.audit', e.cause, { action });
      emitAuditWriteAlert(errorId, 'ai_worker.guard', { action });
      return { ok: false, status: 503, code: AUDIT_WRITE_FAILED_CODE, error: AUDIT_WRITE_FAILED_MESSAGES.generic, retryable: true, errorId };
    }
    if (e instanceof HttpError) {
      const errorId = e.errorId ?? newErrorId();
      if (!e.errorId) logServerError(errorId, 'ai_worker.guard.http', e, { action, code: e.code });
      const retryable = e.status === 503 || e.status === 429;
      return { ok: false, status: e.status, code: e.code ?? 'AI_WORKER_ERROR', error: e.message, retryable, errorId };
    }
    const errorId = newErrorId();
    const pgCode = String(e?.code ?? '');
    logServerError(errorId, 'ai_worker.guard', e, { action, pgCode });
    if (RETRYABLE_PG_CODES.has(pgCode)) {
      return { ok: false, status: 503, code: 'AI_WORKER_RETRY_REQUIRED', error: '他の操作と競合したため処理を完了できませんでした。少し待ってから再試行してください。', retryable: true, errorId };
    }
    return { ok: false, status: 503, code: 'AI_WORKER_CONTROL_UNAVAILABLE', error: '制御状態を確認できないため処理を中止しました。', retryable: true, errorId };
  }
}

/**
 * Compatibility wrapper used by Stage 1 tests: runs runAiWorkerGuardedTx and records one success audit.
 */
export async function authenticateAndGuardAiWorkerRequest(
  db: Db,
  input: {
    rawToken: string | undefined;
    runId?: string | null;
    action?: AiWorkerGuardAction;
    method?: string;
    path?: string;
    env?: PolicyEnv;
  },
): Promise<AiWorkerGuardResult> {
  const action = input.action ?? 'stage1_probe';
  const res = await runAiWorkerGuardedTx<{ principal: AiWorkerPrincipal; dbNow: string; minuteUsed: number }>(db, {
    rawToken: input.rawToken,
    runId: input.runId,
    action,
    method: input.method ?? 'POST',
    path: input.path ?? '/api/agent/v1',
    env: input.env,
    handler: async (q, gctx) => {
      try {
        await recordAudit(q, {
          tenantId: gctx.principal.tenantId,
          userId: null,
          authMethod: 'ai_worker',
          tokenId: gctx.principal.tokenId,
          aiWorkerId: gctx.principal.aiWorkerId,
          runId: gctx.principal.runId,
        }, {
          actorLabel: gctx.principal.name,
          action: `ai_worker.${action}`,
          objectType: 'ai_worker',
          objectId: gctx.principal.aiWorkerId,
          outcome: 'success',
          detail: { sponsorUserId: gctx.principal.activeSponsorUserId, minuteKey: gctx.clock.minuteKey, minuteUsed: gctx.minuteUsed },
        });
      } catch (auditErr) {
        throw new AuditWriteError(auditErr);
      }
      return {
        ok: true,
        status: 200,
        body: { principal: gctx.principal, dbNow: gctx.clock.now.toISOString(), minuteUsed: gctx.minuteUsed },
      };
    },
  });
  if (!res.ok) return res;
  return { ok: true, ...res.body };
}

/**
 * ADR-0008 §2.4: Stage 1 helper returning only deal IDs within the AI worker's fixed scope
 * (assigned sales reps, open, stalled per shared dealStallCondition, unarchived).
 */
export async function listAiWorkerScopedDealIds(db: Db, principal: AiWorkerPrincipal): Promise<string[]> {
  const useDb = db.app ?? db;
  return runWithTenant(principal.tenantId, () => useDb.read(async (q) => {
    const rows = (await q(
      `with ${AI_WORKER_VISIBLE_DEALS}
       select id from aw_v order by id asc`,
      [principal.tenantId, principal.aiWorkerId],
    )).rows;
    return rows.map((r) => String(r.id));
  }));
}

async function fetchAssignments(q: Q, tenantId: string, workerId: string): Promise<string[]> {
  const rows = (await q(
    'select sales_user_id from rock.ai_worker_assignment where tenant_id = $1 and ai_worker_id = $2 order by sales_user_id asc',
    [tenantId, workerId],
  )).rows;
  return rows.map((r) => String(r.sales_user_id));
}

async function requireAdminWithAudit(db: Db, ctx: Ctx, action: string, objectId = ''): Promise<void> {
  try {
    assertAdmin(ctx);
  } catch (e) {
    if (e instanceof HttpError) {
      await recordDenied(db, ctx, action, 'ai_worker', objectId, { reason: e.code ?? 'NOT_ADMIN' });
      e.denialAudited = true;
    }
    throw e;
  }
}

export function mountAiWorkers(app: Hono<AppEnv>, db: Db): void {
  const ensureFlag = () => {
    if (!aiWorkerEnabled()) throw new HttpError(404, '見つかりません。', 'NOT_FOUND');
  };

  app.get('/admin/ai-worker', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.read');
    const data = await db.read(async (q) => {
      const ctl = (await q(
        `select ${CONTROL_COLS} from rock.ai_worker_control where singleton = true and tenant_id = $1`,
        [ctx.tenantId],
      )).rows[0] as Record<string, any> | undefined;
      const worker = (await q(
        `select ${WORKER_COLS} from rock.ai_worker where tenant_id = $1 and status = 'active'`,
        [ctx.tenantId],
      )).rows[0] as Record<string, any> | undefined;
      const assignments = worker ? await fetchAssignments(q, ctx.tenantId, String(worker.id)) : [];
      const { nowMs } = await readDbClock(q);
      return {
        control: ctl ? controlDto(ctl) : null,
        worker: worker ? workerDto(worker, assignments, nowMs) : null,
      };
    });
    return c.json(data);
  });

  app.post('/admin/ai-worker', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.create');
    const b = only(await readJson(c), ['name', 'sponsorUserId', 'fallbackSponsorUserId', 'registeredExpiresAt']);
    const name = text(b.name, 'AI担当者名', 80, true).trim();
    const sponsorUserId = uuid(b.sponsorUserId, '責任者');
    const fallbackSponsorUserId = b.fallbackSponsorUserId === undefined || b.fallbackSponsorUserId === null || b.fallbackSponsorUserId === ''
      ? null
      : uuid(b.fallbackSponsorUserId, '代替責任者');
    const regExpiresIso = parseIsoTimestamp(b.registeredExpiresAt, '登録の期限');

    try {
      const created = await db.write(async (q) => {
        await lockControlRow(q, ctx.tenantId);
        const { nowMs } = await readDbClock(q);
        const regMs = Date.parse(regExpiresIso);
        if (regMs <= nowMs) throw new HttpError(422, '登録の期限は現在時刻より後を指定してください。', 'VALIDATION_ERROR');
        if (regMs > nowMs + AI_WORKER_MAX_REGISTRATION_DAYS * DAY_MS) {
          throw new HttpError(422, `登録の期限は最長${AI_WORKER_MAX_REGISTRATION_DAYS}日までです。`, 'VALIDATION_ERROR');
        }
        const sponsor = await loadActiveUser(q, ctx.tenantId, sponsorUserId);
        if (!sponsor?.active) throw new HttpError(422, '責任者はこのテナントの有効な利用者にしてください。', 'VALIDATION_ERROR');
        if (fallbackSponsorUserId) {
          const fb = await loadActiveUser(q, ctx.tenantId, fallbackSponsorUserId);
          if (!fb?.active) throw new HttpError(422, '代替責任者はこのテナントの有効な利用者にしてください。', 'VALIDATION_ERROR');
        }
        const existing = (await q("select id from rock.ai_worker where tenant_id = $1 and status = 'active' for update", [ctx.tenantId])).rows[0];
        if (existing) throw new HttpError(409, '有効なAI担当者はすでに登録されています。', 'AI_WORKER_ALREADY_EXISTS');

        const row = (await q(
          `insert into rock.ai_worker
             (tenant_id, name, role_name, sponsor_user_id, fallback_sponsor_user_id, status, registered_expires_at, created_by)
           values ($1, $2, $3, $4, $5, 'active', $6::timestamptz, $7)
           returning ${WORKER_COLS}`,
          [ctx.tenantId, name, AI_WORKER_ROLE, sponsorUserId, fallbackSponsorUserId, regExpiresIso, ctx.userId],
        )).rows[0] as Record<string, any>;
        await recordAudit(q, ctx, {
          action: 'ai_worker.create',
          objectType: 'ai_worker',
          objectId: String(row.id),
          detail: { name, roleName: AI_WORKER_ROLE, sponsorUserId, fallbackSponsorUserId, registeredExpiresAt: regExpiresIso },
        });
        return workerDto(row, [], nowMs);
      });
      return c.json(created, 201);
    } catch (e: any) {
      if (e?.code === '23505') throw new HttpError(409, '有効なAI担当者はすでに登録されています。', 'AI_WORKER_ALREADY_EXISTS');
      throw e;
    }
  });

  app.patch('/admin/ai-worker', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.update');
    const b = only(await readJson(c), ['name', 'sponsorUserId', 'fallbackSponsorUserId', 'registeredExpiresAt']);

    const updated = await db.write(async (q) => {
      await lockControlRow(q, ctx.tenantId);
      const cur = (await q(
        `select ${WORKER_COLS} from rock.ai_worker where tenant_id = $1 and status = 'active' for update`,
        [ctx.tenantId],
      )).rows[0] as Record<string, any> | undefined;
      if (!cur) throw new HttpError(404, '有効なAI担当者が見つかりません。', 'NOT_FOUND');
      const { nowMs } = await readDbClock(q);

      const nextName = b.name === undefined ? String(cur.name) : text(b.name, 'AI担当者名', 80, true).trim();
      const nextSponsor = b.sponsorUserId === undefined ? String(cur.sponsor_user_id) : uuid(b.sponsorUserId, '責任者');
      const nextFallback = b.fallbackSponsorUserId === undefined
        ? (cur.fallback_sponsor_user_id ? String(cur.fallback_sponsor_user_id) : null)
        : (b.fallbackSponsorUserId === null || b.fallbackSponsorUserId === '' ? null : uuid(b.fallbackSponsorUserId, '代替責任者'));
      const nextRegExpires = b.registeredExpiresAt === undefined
        ? iso(cur.registered_expires_at)!
        : parseIsoTimestamp(b.registeredExpiresAt, '登録の期限');

      const curRegMs = Date.parse(iso(cur.registered_expires_at)!);
      const nextRegMs = Date.parse(nextRegExpires);
      if (nextRegMs > curRegMs) {
        throw new HttpError(422, '試行中は登録期限を延長できません。続ける場合は取り消して再登録してください。', 'AI_WORKER_EXTENSION_NOT_ALLOWED');
      }
      if (nextRegMs <= nowMs) {
        throw new HttpError(422, '登録の期限は現在時刻より後を指定してください。', 'VALIDATION_ERROR');
      }
      if (b.sponsorUserId !== undefined) {
        const sp = await loadActiveUser(q, ctx.tenantId, nextSponsor);
        if (!sp?.active) throw new HttpError(422, '責任者はこのテナントの有効な利用者にしてください。', 'VALIDATION_ERROR');
      }
      if (b.fallbackSponsorUserId !== undefined && nextFallback) {
        const fb = await loadActiveUser(q, ctx.tenantId, nextFallback);
        if (!fb?.active) throw new HttpError(422, '代替責任者はこのテナントの有効な利用者にしてください。', 'VALIDATION_ERROR');
      }

      const tokenExpIso = iso(cur.token_expires_at);
      const mustRevokeToken = Boolean(
        cur.token_hash && cur.token_revoked_at === null && tokenExpIso && nextRegMs <= Date.parse(tokenExpIso),
      );
      const row = (await q(
        `update rock.ai_worker
            set name = $3,
                sponsor_user_id = $4,
                fallback_sponsor_user_id = $5,
                registered_expires_at = $6::timestamptz,
                token_revoked_at = case when $7 then clock_timestamp() else token_revoked_at end,
                version = version + 1,
                updated_at = clock_timestamp()
          where tenant_id = $1 and id = $2
          returning ${WORKER_COLS}`,
        [ctx.tenantId, cur.id, nextName, nextSponsor, nextFallback, nextRegExpires, mustRevokeToken],
      )).rows[0] as Record<string, any>;
      const assignments = await fetchAssignments(q, ctx.tenantId, String(row.id));
      await recordAudit(q, ctx, {
        action: 'ai_worker.update',
        objectType: 'ai_worker',
        objectId: String(row.id),
        detail: {
          name: nextName,
          sponsorUserId: nextSponsor,
          fallbackSponsorUserId: nextFallback,
          registeredExpiresAt: nextRegExpires,
          tokenRevokedByShorten: mustRevokeToken,
          version: Number(row.version),
        },
      });
      return workerDto(row, assignments, nowMs);
    });
    return c.json(updated);
  });

  app.post('/admin/ai-worker/revoke', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.revoke');
    const out = await db.write(async (q) => {
      await lockControlRow(q, ctx.tenantId);
      const cur = (await q(
        `select ${WORKER_COLS} from rock.ai_worker where tenant_id = $1 and status = 'active' for update`,
        [ctx.tenantId],
      )).rows[0] as Record<string, any> | undefined;
      if (!cur) throw new HttpError(404, '有効なAI担当者が見つかりません。', 'NOT_FOUND');
      const { nowMs } = await readDbClock(q);
      const row = (await q(
        `update rock.ai_worker
            set status = 'revoked',
                token_revoked_at = coalesce(token_revoked_at, clock_timestamp()),
                updated_at = clock_timestamp()
          where tenant_id = $1 and id = $2
          returning ${WORKER_COLS}`,
        [ctx.tenantId, cur.id],
      )).rows[0] as Record<string, any>;
      await recordAudit(q, ctx, {
        action: 'ai_worker.revoke',
        objectType: 'ai_worker',
        objectId: String(row.id),
        detail: { revokedTokenId: row.token_id ? String(row.token_id) : null },
      });
      return workerDto(row, [], nowMs);
    });
    return c.json(out);
  });

  app.post('/admin/ai-worker/token', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.token_issue');
    const b = only(await readJson(c), ['expiresAt', 'ttlDays']);
    const issued = await db.write(async (q) => {
      await lockControlRow(q, ctx.tenantId);
      const cur = (await q(
        `select ${WORKER_COLS} from rock.ai_worker where tenant_id = $1 and status = 'active' for update`,
        [ctx.tenantId],
      )).rows[0] as Record<string, any> | undefined;
      if (!cur) throw new HttpError(404, '有効なAI担当者が見つかりません。', 'NOT_FOUND');
      const { nowMs } = await readDbClock(q);
      const regMs = toEpochMs(cur.registered_expires_at);
      if (regMs <= nowMs) throw new HttpError(409, 'AI担当者の登録期限が切れています。', 'AI_WORKER_REGISTRATION_EXPIRED');

      let expMs: number;
      if (b.expiresAt !== undefined && b.expiresAt !== null) {
        expMs = Date.parse(parseIsoTimestamp(b.expiresAt, 'トークン期限'));
      } else {
        const ttlDays = b.ttlDays === undefined ? AI_WORKER_MAX_TOKEN_DAYS : Number(b.ttlDays);
        if (!Number.isInteger(ttlDays) || ttlDays < 1 || ttlDays > AI_WORKER_MAX_TOKEN_DAYS) {
          throw new HttpError(422, `ttlDays は 1〜${AI_WORKER_MAX_TOKEN_DAYS} の整数で指定してください。`, 'VALIDATION_ERROR');
        }
        expMs = Math.min(nowMs + ttlDays * DAY_MS, regMs - 1000);
      }
      if (expMs <= nowMs) throw new HttpError(422, 'トークン期限は現在時刻より後を指定してください。', 'VALIDATION_ERROR');
      if (expMs > nowMs + AI_WORKER_MAX_TOKEN_DAYS * DAY_MS) {
        throw new HttpError(422, `トークン期限は最長${AI_WORKER_MAX_TOKEN_DAYS}日までです。`, 'VALIDATION_ERROR');
      }
      if (expMs >= regMs) {
        throw new HttpError(422, 'トークン期限は登録期限より短くしてください。', 'VALIDATION_ERROR');
      }

      const rawToken = `${AI_WORKER_TOKEN_PREFIX}${newOpaqueToken(32)}`;
      const tokenId = randomUUID();
      const tokenHash = sha256Hex(rawToken);
      const tokenExpiresAt = new Date(expMs).toISOString();
      const prevTokenId = cur.token_id ? String(cur.token_id) : null;

      await q(
        `update rock.ai_worker
            set token_id = $3::uuid,
                token_hash = $4,
                token_expires_at = $5::timestamptz,
                token_revoked_at = null,
                updated_at = clock_timestamp()
          where tenant_id = $1 and id = $2`,
        [ctx.tenantId, cur.id, tokenId, tokenHash, tokenExpiresAt],
      );
      await recordAudit(q, ctx, {
        action: 'ai_worker.token_issue',
        objectType: 'ai_worker',
        objectId: String(cur.id),
        detail: { issuedTokenId: tokenId, previousTokenId: prevTokenId, expiresAt: tokenExpiresAt },
      });
      return { token: rawToken, tokenId, expiresAt: tokenExpiresAt, aiWorkerId: String(cur.id) };
    });
    return c.json(issued, 201);
  });

  app.delete('/admin/ai-worker/token', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.token_revoke');
    const out = await db.write(async (q) => {
      await lockControlRow(q, ctx.tenantId);
      const cur = (await q(
        `select ${WORKER_COLS} from rock.ai_worker where tenant_id = $1 and status = 'active' for update`,
        [ctx.tenantId],
      )).rows[0] as Record<string, any> | undefined;
      if (!cur) throw new HttpError(404, '有効なAI担当者が見つかりません。', 'NOT_FOUND');
      await q(
        `update rock.ai_worker set token_revoked_at = coalesce(token_revoked_at, clock_timestamp()), updated_at = clock_timestamp()
          where tenant_id = $1 and id = $2`,
        [ctx.tenantId, cur.id],
      );
      await recordAudit(q, ctx, {
        action: 'ai_worker.token_revoke',
        objectType: 'ai_worker',
        objectId: String(cur.id),
        detail: { revokedTokenId: cur.token_id ? String(cur.token_id) : null },
      });
      return { ok: true as const };
    });
    return c.json(out);
  });

  app.put('/admin/ai-worker/assignments', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.assignments_update');
    const b = only(await readJson(c), ['salesUserIds']);
    if (!Array.isArray(b.salesUserIds) || b.salesUserIds.length > 50) {
      throw new HttpError(422, 'salesUserIds は最大50件の配列で指定してください。', 'VALIDATION_ERROR');
    }
    const salesUserIds = [...new Set(b.salesUserIds.map((v) => uuid(v, '割り当て営業担当')))].sort();

    const out = await db.write(async (q) => {
      await lockControlRow(q, ctx.tenantId);
      const cur = (await q(
        `select id from rock.ai_worker where tenant_id = $1 and status = 'active' for update`,
        [ctx.tenantId],
      )).rows[0];
      if (!cur) throw new HttpError(404, '有効なAI担当者が見つかりません。', 'NOT_FOUND');
      const workerId = String(cur.id);
      for (const uid of salesUserIds) {
        const u = await loadActiveUser(q, ctx.tenantId, uid);
        if (!u?.active) throw new HttpError(422, '割り当て対象の営業担当がこのテナントに存在しないか無効です。', 'VALIDATION_ERROR');
      }
      await q('delete from rock.ai_worker_assignment where tenant_id = $1 and ai_worker_id = $2', [ctx.tenantId, workerId]);
      if (salesUserIds.length > 0) {
        await q(
          `insert into rock.ai_worker_assignment (tenant_id, ai_worker_id, sales_user_id, assigned_by)
           select $1::uuid, $2::uuid, u.sales_user_id, $3::uuid
           from unnest($4::uuid[]) as u(sales_user_id)`,
          [ctx.tenantId, workerId, ctx.userId, salesUserIds],
        );
      }
      await recordAudit(q, ctx, {
        action: 'ai_worker.assignments_update',
        objectType: 'ai_worker',
        objectId: workerId,
        detail: { salesUserIds },
      });
      return { aiWorkerId: workerId, salesUserIds };
    });
    return c.json(out);
  });

  app.post('/admin/ai-worker/stop', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['stopKind', 'reason']);
    const stopKind: AiWorkerStopKind = b.stopKind === undefined ? 'normal' : (b.stopKind === 'normal' || b.stopKind === 'incident' ? b.stopKind : (() => { throw new HttpError(422, 'stopKind は normal または incident を指定してください。', 'VALIDATION_ERROR'); })());
    const reason = text(b.reason, '停止理由', 500, true).trim();

    const result = await db.write(async (q) => {
      const ctl = await lockControlRow(q, ctx.tenantId);
      const worker = (await q(
        `select id, sponsor_user_id, fallback_sponsor_user_id from rock.ai_worker where tenant_id = $1 and status = 'active' for share`,
        [ctx.tenantId],
      )).rows[0] as { id: string; sponsor_user_id: string; fallback_sponsor_user_id: string | null } | undefined;

      let authorized = Boolean(ctx.isAdmin);
      if (!authorized && worker) {
        const activeSponsorId = await resolveActiveSponsorId(q, ctx.tenantId, String(worker.sponsor_user_id), worker.fallback_sponsor_user_id ? String(worker.fallback_sponsor_user_id) : null);
        authorized = activeSponsorId === ctx.userId;
      }
      if (!authorized) {
        await recordAudit(q, ctx, {
          action: 'ai_worker.stop',
          objectType: 'ai_worker_control',
          objectId: ctx.tenantId,
          outcome: 'denied',
          detail: { reason: 'NO_GRANT', requestedStopKind: stopKind },
        });
        return { denied: 'NO_GRANT' as const };
      }

      if (ctl.stopped === true && ctl.stop_kind === 'incident' && stopKind === 'normal') {
        throw new HttpError(409, '事故停止を通常停止へ変更することはできません。', 'INCIDENT_DOWNGRADE_NOT_ALLOWED');
      }
      const nextStoppedBy = ctl.stopped === true && ctl.stop_kind === 'incident' ? ctl.stopped_by : ctx.userId;
      const nextStoppedByLabel = ctl.stopped === true && ctl.stop_kind === 'incident' ? ctl.stopped_by_label : (ctx.name ?? ctx.userId);
      const nextRow = (await q(
        `update rock.ai_worker_control
            set stopped = true,
                stop_kind = $2,
                stopped_at = case when stopped = true and stop_kind = 'incident' and $2 = 'incident' then stopped_at else clock_timestamp() end,
                stopped_by = $3,
                stopped_by_label = $4,
                stop_reason = $5,
                updated_at = clock_timestamp()
          where singleton = true and tenant_id = $1
          returning ${CONTROL_COLS}`,
        [ctx.tenantId, stopKind, nextStoppedBy, nextStoppedByLabel, reason],
      )).rows[0] as Record<string, any>;
      await recordAudit(q, ctx, {
        action: stopKind === 'incident' ? 'ai_worker.incident_stop' : 'ai_worker.stop',
        objectType: 'ai_worker_control',
        objectId: ctx.tenantId,
        detail: { stopKind, reason },
      });
      return { denied: null as null, control: controlDto(nextRow) };
    });
    if (result.denied) {
      const err = new HttpError(403, 'AI担当者を停止する権限がありません。', result.denied);
      err.denialAudited = true;
      throw err;
    }
    return c.json(result.control);
  });

  app.post('/admin/ai-worker/resume', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.resume');
    const b = only(await readJson(c), ['reason', 'incidentRef', 'ledgerAcknowledged']);
    const reason = text(b.reason, '再開理由', 500, true).trim();

    const resumed = await db.write(async (q) => {
      const ctl = await lockControlRow(q, ctx.tenantId);
      if (ctl.ended_at !== null) {
        throw new HttpError(409, '終了済みの試行は再開できません。', 'AI_WORKER_TRIAL_ENDED');
      }
      if (!ctl.stopped) return controlDto(ctl);

      let usedIncidentRef: string | null = null;
      if (ctl.stop_kind === 'incident') {
        if (ctl.stopped_by && String(ctl.stopped_by) === ctx.userId) {
          throw new HttpError(403, '事故停止後の再開は、停止した管理者とは別の管理者が行ってください。', 'INCIDENT_RESUME_DIFFERENT_ADMIN_REQUIRED');
        }
        if (bool(b.ledgerAcknowledged ?? false, '台帳確認') !== true) {
          throw new HttpError(422, 'PO事故台帳での承認者・承認日時の確認が必要です。', 'LEDGER_ACKNOWLEDGEMENT_REQUIRED');
        }
        const rawRef = typeof b.incidentRef === 'string' ? b.incidentRef : '';
        if (!rawRef) {
          throw new HttpError(422, '事故停止後の再開にはPO承認番号が必要です。', 'INCIDENT_APPROVAL_REQUIRED');
        }
        const todayJst = String((await q("select (clock_timestamp() at time zone 'Asia/Tokyo')::date::text as d")).rows[0].d);
        if (!isValidIncidentRef(rawRef, todayJst)) {
          throw new HttpError(422, 'PO承認番号はPO-INC-YYYYMMDD-NN形式の実在する過去または当日のJST日付（NNは01〜99）で指定してください。', 'INVALID_APPROVAL_REF');
        }
        const ins = await q(
          `insert into rock.ai_worker_incident_ref (tenant_id, incident_ref, used_by)
           values ($1, $2, $3)
           on conflict (tenant_id, incident_ref) do nothing
           returning incident_ref`,
          [ctx.tenantId, rawRef, ctx.userId],
        );
        if (ins.rowCount === 0) {
          throw new HttpError(409, 'このPO承認番号はAI担当者の再開ですでに使用されています。', 'INCIDENT_REF_ALREADY_USED');
        }
        usedIncidentRef = rawRef;
      }

      const nextRow = (await q(
        `update rock.ai_worker_control
            set stopped = false,
                stop_kind = null,
                resumed_at = clock_timestamp(),
                resumed_by = $2,
                resume_reason = $3,
                incident_ref = coalesce($4, incident_ref),
                updated_at = clock_timestamp()
          where singleton = true and tenant_id = $1
          returning ${CONTROL_COLS}`,
        [ctx.tenantId, ctx.userId, reason, usedIncidentRef],
      )).rows[0] as Record<string, any>;
      await recordAudit(q, ctx, {
        action: ctl.stop_kind === 'incident' ? 'ai_worker.incident_resume' : 'ai_worker.resume',
        objectType: 'ai_worker_control',
        objectId: ctx.tenantId,
        detail: { reason, previousStopKind: ctl.stop_kind, ...(usedIncidentRef ? { incidentRef: usedIncidentRef } : {}) },
      });
      return controlDto(nextRow);
    });
    return c.json(resumed);
  });

  app.post('/admin/ai-worker/end', async (c) => {
    ensureFlag();
    const ctx = c.var.ctx;
    await requireAdminWithAudit(db, ctx, 'ai_worker.end');
    const b = only(await readJson(c), ['reason']);
    const reason = text(b.reason, '終了理由', 500, true).trim();

    const ended = await db.write(async (q) => {
      const ctl = await lockControlRow(q, ctx.tenantId);
      if (ctl.ended_at !== null) return controlDto(ctl);
      const nextRow = (await q(
        `update rock.ai_worker_control
            set ended_at = clock_timestamp(),
                ended_by = $2,
                end_reason = $3,
                updated_at = clock_timestamp()
          where singleton = true and tenant_id = $1
          returning ${CONTROL_COLS}`,
        [ctx.tenantId, ctx.userId, reason],
      )).rows[0] as Record<string, any>;
      await recordAudit(q, ctx, {
        action: 'ai_worker.end',
        objectType: 'ai_worker_control',
        objectId: ctx.tenantId,
        detail: { reason },
      });
      return controlDto(nextRow);
    });
    return c.json(ended);
  });
}
