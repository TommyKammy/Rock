// Environment-level data policy for external AI and MCP transmission (ADR-0006).
// Fail closed: unset/unknown modes are treated as real data; invalid or expired synthetic declarations
// are not accepted, and an unreadable runtime control table blocks outbound model/MCP calls.
import { type Db, type Q, runWithTenant } from '@rock/db';
import { type Ctx, HttpError } from './access.ts';
import { recordAudit, recordDenied } from './audit.ts';
import { logServerError, newErrorId } from './error-response.ts';

export type PolicyEnv = Record<string, string | undefined>;
export type DataMode = 'synthetic-only' | 'real';
export type DeclaredDataMode = 'synthetic-only' | 'real' | 'unset' | 'invalid';
export type RouteClass = 'local' | 'external' | 'unknown';
export type SyntheticOnlyDeclaration = { approver: string; purpose: string; expiresAt: string };
export type DataPolicy = {
  declaredMode: DeclaredDataMode;
  effectiveMode: DataMode;
  syntheticOnly: SyntheticOnlyDeclaration | null;
  externalAiEnvEnabled: boolean;
  mcpEnvEnabled: boolean;
  errors: string[];
};

export type ExternalAiReason = 'allowed' | 'policy_store_unavailable' | 'emergency_stopped' | 'real_data_policy_not_ready' | 'external_ai_disabled';
export type McpReason = 'allowed' | 'policy_store_unavailable' | 'emergency_stopped' | 'real_data_mcp_disabled' | 'mcp_disabled';
export type RuntimeControl = { ok: true; runtimeStopped: boolean; externalAiOverride?: boolean | null; stoppedAt: string | null; stoppedBy: string | null; updatedAt: string | null } | { ok: false; error: 'policy_store_unavailable' };
export type ExternalAiGate = { allowed: boolean; reason: ExternalAiReason; message: string | null; routeClass: RouteClass; policy: DataPolicy };
export type McpGate = { allowed: boolean; reason: McpReason; message: string | null; policy: DataPolicy };

export const DATA_POLICY_MESSAGES = {
  policyStoreUnavailable: '外部送信ポリシーの停止状態を確認できないため、処理を中止しました。管理者に確認してください。',
  emergencyStopped: '環境単位の緊急停止が有効なため、外部送信を停止しています。管理者が再開するまで利用できません。',
  realDataExternalNotReady: '実データ環境（または合成データ専用宣言がない・期限切れの環境）では、外部LLM等へのデータ送出は許可されていません。合成データ専用環境の宣言を確認してください。',
  externalAiDisabled: '外部AI送信が無効です。管理者がAIゲートウェイの「外部送信ポリシー」で有効にするか、環境変数 ROCK_EXTERNAL_AI_ENABLED=true を設定してください。',
  realDataMcpDisabled: '実データ環境（または合成データ専用宣言がない・期限切れの環境）では、MCPのトークン発行と /api/mcp は無効です。',
  mcpDisabled: '環境のMCPスイッチ（ROCK_MCP_ENABLED）がOFFのため、MCPは無効です。',
} as const;

const ISO_WITH_ZONE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_APPROVER = 200;
const MAX_PURPOSE = 500;

function parseSwitch(raw: string | undefined, name: string, errors: string[]): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value || value === 'false') return false;
  if (value === 'true') return true;
  errors.push(name + ' は true または false を指定してください（未設定は false として扱います）。');
  return false;
}

/**
 * Resolves the data-handling environment. Any environment that does not carry a complete, unexpired
 * synthetic-only declaration is treated as a real-data environment. No network or database access here.
 */
export function resolveDataPolicy(env: PolicyEnv = process.env, now: Date = new Date()): DataPolicy {
  const errors: string[] = [];
  const modeRaw = (env.ROCK_DATA_MODE ?? '').trim().toLowerCase();
  let declaredMode: DeclaredDataMode;
  if (!modeRaw) declaredMode = 'unset';
  else if (modeRaw === 'synthetic-only' || modeRaw === 'real') declaredMode = modeRaw;
  else {
    declaredMode = 'invalid';
    errors.push('ROCK_DATA_MODE は synthetic-only または real を指定してください（未設定・不正値は実データ環境として扱います）。');
  }
  const externalAiEnvEnabled = parseSwitch(env.ROCK_EXTERNAL_AI_ENABLED, 'ROCK_EXTERNAL_AI_ENABLED', errors);
  const mcpEnvEnabled = parseSwitch(env.ROCK_MCP_ENABLED, 'ROCK_MCP_ENABLED', errors);

  let syntheticOnly: SyntheticOnlyDeclaration | null = null;
  if (declaredMode === 'synthetic-only') {
    const approver = (env.ROCK_SYNTHETIC_ONLY_APPROVER ?? '').trim();
    const purpose = (env.ROCK_SYNTHETIC_ONLY_PURPOSE ?? '').trim();
    const expiresRaw = (env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT ?? '').trim();
    let approverOk = true; let purposeOk = true; let expiryOk = true;
    if (!approver) { approverOk = false; errors.push('ROCK_DATA_MODE=synthetic-only には ROCK_SYNTHETIC_ONLY_APPROVER（承認者）が必要です。'); }
    else if (approver.length > MAX_APPROVER) { approverOk = false; errors.push('ROCK_SYNTHETIC_ONLY_APPROVER は' + MAX_APPROVER + '文字以内にしてください。'); }
    if (!purpose) { purposeOk = false; errors.push('ROCK_DATA_MODE=synthetic-only には ROCK_SYNTHETIC_ONLY_PURPOSE（用途）が必要です。'); }
    else if (purpose.length > MAX_PURPOSE) { purposeOk = false; errors.push('ROCK_SYNTHETIC_ONLY_PURPOSE は' + MAX_PURPOSE + '文字以内にしてください。'); }
    let expiresIso: string | null = null;
    if (!expiresRaw) { expiryOk = false; errors.push('ROCK_DATA_MODE=synthetic-only には ROCK_SYNTHETIC_ONLY_EXPIRES_AT（有効期限）が必要です。'); }
    else if (!ISO_WITH_ZONE_RE.test(expiresRaw) || !Number.isFinite(Date.parse(expiresRaw))) {
      expiryOk = false;
      errors.push('ROCK_SYNTHETIC_ONLY_EXPIRES_AT はタイムゾーン付きISO-8601（例: 2026-12-31T23:59:59+09:00）で指定してください。');
    } else if (Date.parse(expiresRaw) <= now.getTime()) {
      expiryOk = false;
      errors.push('合成データ専用宣言（ROCK_SYNTHETIC_ONLY_EXPIRES_AT）の有効期限が切れています。実データ環境として扱います。');
    } else {
      expiresIso = new Date(Date.parse(expiresRaw)).toISOString();
    }
    if (approverOk && purposeOk && expiryOk && expiresIso) syntheticOnly = { approver, purpose, expiresAt: expiresIso };
  }

  const effectiveMode: DataMode = declaredMode === 'synthetic-only' && syntheticOnly ? 'synthetic-only' : 'real';
  if (effectiveMode !== 'synthetic-only') {
    if (externalAiEnvEnabled) errors.push('実データ環境（未宣言・期限切れを含む）では ROCK_EXTERNAL_AI_ENABLED=true を設定できません。実データでの外部AI利用はADR-0006の受入条件が整うまで許可されません。');
    if (mcpEnvEnabled) errors.push('実データ環境（未宣言・期限切れを含む）では ROCK_MCP_ENABLED=true を設定できません。');
  }
  return { declaredMode, effectiveMode, syntheticOnly, externalAiEnvEnabled, mcpEnvEnabled, errors };
}

/**
 * Reads rock.ai_environment_control inside the caller's already-open transaction
 * (optionally locking the singleton row FOR SHARE or FOR UPDATE).
 * ADR-0008 §2.10: required so checks after lock acquisition never observe a stale snapshot.
 * Intentionally lets SQL exceptions propagate to the transaction boundary so PostgreSQL's
 * aborted-transaction state (25P02) never masks lock/deadlock/timeout errors.
 */
export async function readRuntimeControlInTx(
  q: Q,
  lockMode: 'none' | 'share' | 'update' = 'share',
): Promise<Extract<RuntimeControl, { ok: true }> & { exists: boolean }> {
  const lockSql = lockMode === 'update' ? ' for update' : lockMode === 'share' ? ' for share' : '';
  const row = (await q(
    `select runtime_stopped, external_ai_enabled, stopped_at, stopped_by, updated_at from rock.ai_environment_control where id = 1${lockSql}`,
  )).rows[0] as { runtime_stopped?: boolean; external_ai_enabled?: boolean | null; stopped_at?: string | Date | null; stopped_by?: string | null; updated_at?: string | Date | null } | undefined;
  const iso = (value: string | Date | null | undefined): string | null => value ? new Date(value).toISOString() : null;
  const externalAiOverride = typeof row?.external_ai_enabled === 'boolean' ? row.external_ai_enabled : null;
  return { ok: true as const, exists: Boolean(row), runtimeStopped: row?.runtime_stopped === true, externalAiOverride, stoppedAt: iso(row?.stopped_at), stoppedBy: row?.stopped_by ?? null, updatedAt: iso(row?.updated_at) };
}

export async function readRuntimeControl(db: Db): Promise<RuntimeControl> {
  try {
    return await db.read(async (q) => {
      const row = (await q('select runtime_stopped, external_ai_enabled, stopped_at, stopped_by, updated_at from rock.ai_environment_control where id = 1')).rows[0] as { runtime_stopped?: boolean; external_ai_enabled?: boolean | null; stopped_at?: string | Date | null; stopped_by?: string | null; updated_at?: string | Date | null } | undefined;
      const iso = (value: string | Date | null | undefined): string | null => value ? new Date(value).toISOString() : null;
      const externalAiOverride = typeof row?.external_ai_enabled === 'boolean' ? row.external_ai_enabled : null;
      return { ok: true as const, runtimeStopped: row?.runtime_stopped === true, externalAiOverride, stoppedAt: iso(row?.stopped_at), stoppedBy: row?.stopped_by ?? null, updatedAt: iso(row?.updated_at) };
    });
  } catch (e) {
    logServerError(newErrorId(), 'data_policy.control_read', e);
    return { ok: false, error: 'policy_store_unavailable' };
  }
}

export function externalAiGateForPolicy(policy: DataPolicy, control: RuntimeControl): ExternalAiGate {
  const deny = (reason: ExternalAiReason, message: string): ExternalAiGate => ({ allowed: false, reason, message, routeClass: 'unknown', policy });
  if (!control.ok) return deny('policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable);
  if (control.runtimeStopped) return deny('emergency_stopped', DATA_POLICY_MESSAGES.emergencyStopped);
  if (policy.effectiveMode !== 'synthetic-only') return deny('real_data_policy_not_ready', DATA_POLICY_MESSAGES.realDataExternalNotReady);
  // WebUI admin override wins over the legacy environment default; NULL falls back to the env switch.
  const externalAiEnabled = control.externalAiOverride === true || control.externalAiOverride === false ? control.externalAiOverride : policy.externalAiEnvEnabled;
  if (!externalAiEnabled) return deny('external_ai_disabled', DATA_POLICY_MESSAGES.externalAiDisabled);
  // Until a route can be proven local or approved, every current route is unknown and therefore gated as external.
  return { allowed: true, reason: 'allowed', message: null, routeClass: 'unknown', policy };
}

export function mcpGateForPolicy(policy: DataPolicy, control: RuntimeControl): McpGate {
  const deny = (reason: McpReason, message: string): McpGate => ({ allowed: false, reason, message, policy });
  if (!control.ok) return deny('policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable);
  if (control.runtimeStopped) return deny('emergency_stopped', DATA_POLICY_MESSAGES.emergencyStopped);
  if (policy.effectiveMode !== 'synthetic-only') return deny('real_data_mcp_disabled', DATA_POLICY_MESSAGES.realDataMcpDisabled);
  if (!policy.mcpEnvEnabled) return deny('mcp_disabled', DATA_POLICY_MESSAGES.mcpDisabled);
  return { allowed: true, reason: 'allowed', message: null, policy };
}

export async function evaluateExternalAiGate(db: Db, options: { env?: PolicyEnv; now?: Date } = {}): Promise<ExternalAiGate> {
  const policy = resolveDataPolicy(options.env ?? process.env, options.now ?? new Date());
  const control = await readRuntimeControl(db);
  return externalAiGateForPolicy(policy, control);
}

export type EgressChannel = 'public_api' | 'webhook' | 'external_sync' | 'surf';
export type EgressGateReason =
  | 'allowed'
  | 'policy_store_unavailable'
  | 'emergency_stopped'
  | 'channel_disabled_by_env'
  | 'channel_policy_not_approved'
  | 'synthetic_real_sync_blocked';
export type EgressGate = { allowed: boolean; channel: EgressChannel; reason: EgressGateReason; message: string | null; policy: DataPolicy; allowedHosts: string[] };

function parseOptionalSwitch(raw: string | undefined): boolean | null {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value) return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return false;
}

type ChannelPolicyRow = { enabled: boolean; expires_at: string | Date | null; allowed_hosts: string[] };

async function readChannelPolicyRow(db: Db, tenantId: string, channel: EgressChannel): Promise<{ ok: true; row: ChannelPolicyRow | null } | { ok: false }> {
  try {
    return await runWithTenant(tenantId, () => db.read(async (q) => {
      const row = (await q(
        'select enabled, expires_at, allowed_hosts from rock.egress_channel_policy where tenant_id = $1 and channel = $2',
        [tenantId, channel],
      )).rows[0] as { enabled?: boolean; expires_at?: string | Date | null; allowed_hosts?: unknown } | undefined;
      return {
        ok: true as const,
        row: row
          ? {
              enabled: row.enabled === true,
              expires_at: row.expires_at ?? null,
              allowed_hosts: Array.isArray(row.allowed_hosts) ? row.allowed_hosts.map(String).filter(Boolean) : [],
            }
          : null,
      };
    }));
  } catch (e) {
    logServerError(newErrorId(), `data_policy.channel_read.${channel}`, e);
    return { ok: false };
  }
}

function isUnexpired(expiresAt: string | Date | null, now: Date): boolean {
  if (!expiresAt) return true;
  const ts = Date.parse(String(expiresAt));
  return Number.isFinite(ts) && ts > now.getTime();
}

export async function evaluatePublicApiGate(db: Db, tenantId?: string, options: { env?: PolicyEnv; now?: Date } = {}): Promise<EgressGate> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const policy = resolveDataPolicy(env, now);
  const control = await readRuntimeControl(db);
  const deny = (reason: EgressGateReason, message: string): EgressGate => ({ allowed: false, channel: 'public_api', reason, message, policy, allowedHosts: [] });
  if (!control.ok) return deny('policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable);
  if (control.runtimeStopped) return deny('emergency_stopped', DATA_POLICY_MESSAGES.emergencyStopped);
  const envSwitch = parseOptionalSwitch(env.ROCK_PUBLIC_API_ENABLED);
  if (envSwitch === false) return deny('channel_disabled_by_env', '環境の Public API スイッチ（ROCK_PUBLIC_API_ENABLED）がOFFです。');
  if (policy.effectiveMode === 'real') {
    if (envSwitch !== true) return deny('channel_disabled_by_env', '実データ環境で業務 Public API を使うには ROCK_PUBLIC_API_ENABLED=true とテナント別の連携承認が必要です。');
    if (!tenantId) return { allowed: true, channel: 'public_api', reason: 'allowed', message: null, policy, allowedHosts: [] };
    const cp = await readChannelPolicyRow(db, tenantId, 'public_api');
    if (!cp.ok) return deny('policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable);
    if (!cp.row || !cp.row.enabled || !isUnexpired(cp.row.expires_at, now)) {
      return deny('channel_policy_not_approved', 'このテナントの業務 Public API 連携ポリシーが承認・有効化されていません。');
    }
    return { allowed: true, channel: 'public_api', reason: 'allowed', message: null, policy, allowedHosts: cp.row.allowed_hosts };
  }
  return { allowed: true, channel: 'public_api', reason: 'allowed', message: null, policy, allowedHosts: [] };
}

export async function evaluateWebhookEgressGate(db: Db, tenantId: string, options: { env?: PolicyEnv; now?: Date } = {}): Promise<EgressGate> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const policy = resolveDataPolicy(env, now);
  const control = await readRuntimeControl(db);
  const deny = (reason: EgressGateReason, message: string): EgressGate => ({ allowed: false, channel: 'webhook', reason, message, policy, allowedHosts: [] });
  if (!control.ok) return deny('policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable);
  if (control.runtimeStopped) return deny('emergency_stopped', DATA_POLICY_MESSAGES.emergencyStopped);
  const envSwitch = parseOptionalSwitch(env.ROCK_WEBHOOK_EGRESS_ENABLED);
  if (envSwitch === false) return deny('channel_disabled_by_env', '環境の Webhook 配信スイッチ（ROCK_WEBHOOK_EGRESS_ENABLED）がOFFです。');
  const cp = await readChannelPolicyRow(db, tenantId, 'webhook');
  if (!cp.ok) return deny('policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable);
  const activePolicy = cp.row && cp.row.enabled && isUnexpired(cp.row.expires_at, now) ? cp.row : null;
  if (policy.effectiveMode === 'real' && !activePolicy) {
    return deny('channel_policy_not_approved', 'このテナントの Webhook 外部送信ポリシーが承認・有効化されていません。');
  }
  return { allowed: true, channel: 'webhook', reason: 'allowed', message: null, policy, allowedHosts: activePolicy ? activePolicy.allowed_hosts : [] };
}

export async function evaluateExternalSyncGate(
  db: Db,
  tenantId: string,
  options: { env?: PolicyEnv; now?: Date; isTestAdapter?: boolean } = {},
): Promise<EgressGate> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const policy = resolveDataPolicy(env, now);
  const control = await readRuntimeControl(db);
  const deny = (reason: EgressGateReason, message: string): EgressGate => ({ allowed: false, channel: 'external_sync', reason, message, policy, allowedHosts: [] });
  if (!control.ok) return deny('policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable);
  if (control.runtimeStopped) return deny('emergency_stopped', DATA_POLICY_MESSAGES.emergencyStopped);
  const envSwitch = parseOptionalSwitch(env.ROCK_EXTERNAL_SYNC_ENABLED);
  if (envSwitch === false) return deny('channel_disabled_by_env', '環境の外部同期スイッチ（ROCK_EXTERNAL_SYNC_ENABLED）がOFFです。');
  if (policy.effectiveMode === 'synthetic-only' && !options.isTestAdapter) {
    const allowInSynthetic = parseOptionalSwitch(env.ROCK_EXTERNAL_SYNC_ALLOW_IN_SYNTHETIC) === true;
    if (!allowInSynthetic) {
      return deny('synthetic_real_sync_blocked', '合成データ専用環境での実メール/カレンダー接続は無効です（ROCK_EXTERNAL_SYNC_ALLOW_IN_SYNTHETIC=true が必要）。');
    }
  }
  if (policy.effectiveMode === 'real') {
    const cp = await readChannelPolicyRow(db, tenantId, 'external_sync');
    if (!cp.ok) return deny('policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable);
    if (!cp.row || !cp.row.enabled || !isUnexpired(cp.row.expires_at, now)) {
      return deny('channel_policy_not_approved', 'このテナントの外部メール/予定同期ポリシーが承認・有効化されていません。');
    }
    return { allowed: true, channel: 'external_sync', reason: 'allowed', message: null, policy, allowedHosts: cp.row.allowed_hosts };
  }
  return { allowed: true, channel: 'external_sync', reason: 'allowed', message: null, policy, allowedHosts: [] };
}

export async function evaluateMcpGate(db: Db, options: { env?: PolicyEnv; now?: Date } = {}): Promise<McpGate> {
  const policy = resolveDataPolicy(options.env ?? process.env, options.now ?? new Date());
  const control = await readRuntimeControl(db);
  return mcpGateForPolicy(policy, control);
}

export type AiPolicyStatus = {
  declaredMode: DeclaredDataMode; effectiveMode: DataMode; syntheticOnly: SyntheticOnlyDeclaration | null;
  policyStoreAvailable: boolean;
  externalAiEnvEnabled: boolean; externalAiOverride: boolean | null; externalAiEnabled: boolean; externalAiSource: 'webui' | 'env' | 'unavailable';
  externalAiAllowed: boolean; externalAiReason: ExternalAiReason; externalAiMessage: string | null;
  mcpEnvEnabled: boolean; mcpAllowed: boolean; mcpReason: McpReason; mcpMessage: string | null;
  runtimeStopped: boolean; stoppedAt: string | null; updatedAt: string | null; routeClass: RouteClass; errors: string[];
};

export async function readAiPolicyStatus(db: Db, options: { env?: PolicyEnv; now?: Date } = {}): Promise<AiPolicyStatus> {
  const policy = resolveDataPolicy(options.env ?? process.env, options.now ?? new Date());
  const control = await readRuntimeControl(db);
  const external = externalAiGateForPolicy(policy, control);
  const mcp = mcpGateForPolicy(policy, control);
  if (!control.ok) {
    return {
      declaredMode: policy.declaredMode, effectiveMode: policy.effectiveMode, syntheticOnly: policy.syntheticOnly,
      policyStoreAvailable: false,
      externalAiEnvEnabled: policy.externalAiEnvEnabled, externalAiOverride: null, externalAiEnabled: false, externalAiSource: 'unavailable',
      externalAiAllowed: external.allowed, externalAiReason: external.reason, externalAiMessage: external.message,
      mcpEnvEnabled: policy.mcpEnvEnabled, mcpAllowed: mcp.allowed, mcpReason: mcp.reason, mcpMessage: mcp.message,
      runtimeStopped: true, stoppedAt: null, updatedAt: null,
      routeClass: 'unknown', errors: policy.errors,
    };
  }
  const externalAiOverride = control.externalAiOverride === true || control.externalAiOverride === false ? control.externalAiOverride : null;
  const externalAiEnabled = externalAiOverride === null ? policy.externalAiEnvEnabled : externalAiOverride;
  return {
    declaredMode: policy.declaredMode, effectiveMode: policy.effectiveMode, syntheticOnly: policy.syntheticOnly,
    policyStoreAvailable: true,
    externalAiEnvEnabled: policy.externalAiEnvEnabled, externalAiOverride, externalAiEnabled, externalAiSource: externalAiOverride === null ? 'env' : 'webui', externalAiAllowed: external.allowed, externalAiReason: external.reason, externalAiMessage: external.message,
    mcpEnvEnabled: policy.mcpEnvEnabled, mcpAllowed: mcp.allowed, mcpReason: mcp.reason, mcpMessage: mcp.message,
    runtimeStopped: control.runtimeStopped, stoppedAt: control.stoppedAt, updatedAt: control.updatedAt,
    routeClass: 'unknown', errors: policy.errors,
  };
}

/** Sets the environment-wide emergency stop. The change is stored in Rock's DB (not LiteLLM) and audited atomically. */
export async function setEmergencyStop(db: Db, ctx: Ctx, stopped: boolean, options: { env?: PolicyEnv; now?: Date } = {}): Promise<void> {
  const policy = resolveDataPolicy(options.env ?? process.env, options.now ?? new Date());
  await db.write(async (q) => {
    await q('insert into rock.ai_environment_control (id) values (1) on conflict (id) do nothing');
    await q('select runtime_stopped, external_ai_enabled from rock.ai_environment_control where id = 1 for update');
    await q(
      `update rock.ai_environment_control set runtime_stopped = $1, stopped_at = case when $1 then now() else null end, stopped_by = $2, updated_at = now() where id = 1`,
      [stopped, ctx.userId],
    );
    await recordAudit(q, ctx, {
      action: stopped ? 'ai_policy.emergency_stop' : 'ai_policy.emergency_resume',
      objectType: 'ai_environment_control', objectId: 'environment', outcome: 'success',
      detail: { scope: 'environment', stopped, declaredMode: policy.declaredMode, effectiveMode: policy.effectiveMode, externalAiEnvEnabled: policy.externalAiEnvEnabled, mcpEnvEnabled: policy.mcpEnvEnabled },
    });
  });
}

/**
 * Admin WebUI toggle for external AI transmission. Persisted environment-wide and audited atomically;
 * NULL env fallback is left untouched until an admin chooses true/false.
 * Enabling requires both an unexpired synthetic-only declaration and runtime_stopped=false under row lock.
 */
export async function setExternalAiEnabled(db: Db, ctx: Ctx, enabled: boolean, options: { env?: PolicyEnv; now?: Date } = {}): Promise<void> {
  const now = options.now ?? new Date();
  const policy = resolveDataPolicy(options.env ?? process.env, now);
  if (enabled && policy.effectiveMode !== 'synthetic-only') {
    await recordDenied(db, ctx, 'ai_policy.external_ai_update', 'ai_environment_control', 'environment', { reason: 'REAL_DATA_ENV', declaredMode: policy.declaredMode, effectiveMode: policy.effectiveMode });
    throw new HttpError(409, '合成データ専用宣言が有効な環境でのみ外部AI送信を有効にできます。実データ環境・未宣言・期限切れの環境では有効化できません。', 'EXTERNAL_AI_NOT_ALLOWED');
  }
  const outcome = await db.write(async (q) => {
    await q('insert into rock.ai_environment_control (id) values (1) on conflict (id) do nothing');
    const before = (await q('select runtime_stopped, external_ai_enabled from rock.ai_environment_control where id = 1 for update')).rows[0] as { runtime_stopped?: boolean; external_ai_enabled?: boolean | null };
    // N1: re-evaluate declaration expiry AFTER acquiring the row lock so a declaration expiring during lock wait cannot persist enabled=true.
    const lockedPolicy = resolveDataPolicy(options.env ?? process.env, options.now ?? new Date());
    if (enabled && lockedPolicy.effectiveMode !== 'synthetic-only') {
      await recordAudit(q, ctx, {
        action: 'ai_policy.external_ai_update',
        objectType: 'ai_environment_control', objectId: 'environment', outcome: 'denied',
        detail: { reason: 'REAL_DATA_ENV', scope: 'environment', declaredMode: lockedPolicy.declaredMode, effectiveMode: lockedPolicy.effectiveMode },
      });
      return { denied: 'EXTERNAL_AI_NOT_ALLOWED' as const };
    }
    if (enabled && before?.runtime_stopped === true) {
      await recordAudit(q, ctx, {
        action: 'ai_policy.external_ai_update',
        objectType: 'ai_environment_control', objectId: 'environment', outcome: 'denied',
        detail: { reason: 'EMERGENCY_STOPPED', scope: 'environment', declaredMode: lockedPolicy.declaredMode, effectiveMode: lockedPolicy.effectiveMode },
      });
      return { denied: 'EMERGENCY_STOPPED' as const };
    }
    const previousOverride = typeof before?.external_ai_enabled === 'boolean' ? before.external_ai_enabled : null;
    await q('update rock.ai_environment_control set external_ai_enabled = $1, updated_at = now() where id = 1', [enabled]);
    await recordAudit(q, ctx, {
      action: enabled ? 'ai_policy.external_ai_enabled' : 'ai_policy.external_ai_disabled',
      objectType: 'ai_environment_control', objectId: 'environment', outcome: 'success',
      detail: { scope: 'environment', enabled, previousOverride, source: 'webui', declaredMode: lockedPolicy.declaredMode, effectiveMode: lockedPolicy.effectiveMode, externalAiEnvEnabled: lockedPolicy.externalAiEnvEnabled },
    });
    return { denied: null };
  });
  if (outcome.denied === 'EXTERNAL_AI_NOT_ALLOWED') {
    throw new HttpError(409, '合成データ専用宣言が有効な環境でのみ外部AI送信を有効にできます。実データ環境・未宣言・期限切れの環境では有効化できません。', 'EXTERNAL_AI_NOT_ALLOWED');
  }
  if (outcome.denied === 'EMERGENCY_STOPPED') {
    throw new HttpError(409, '環境単位の緊急停止中は外部AI送信を有効にできません。先に緊急停止を解除してください。', 'EMERGENCY_STOPPED');
  }
}
