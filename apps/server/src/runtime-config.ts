// Fail-closed startup configuration checks and live runtime DB role verification.
// Missing/unset ROCK_ENV & NODE_ENV are treated as production. Dev/test settings and weak secrets are refused.
import { type DbCore, resolveAppDbConfig } from '@rock/db';
import { validateApprovalConfig } from './approval-config.ts';
import { resolveDataPolicy } from './data-policy.ts';
import { aiWorkerEnabled, dealSummaryTrialEnabled, legacyMinutesAssistantEnabled, p03ApplyEnabled, p03ProposalsEnabled } from './features.ts';
import { isLoopbackHostname, normalizeHost } from './host-policy.ts';

export type RuntimeEnv = Record<string, string | undefined>;
export type RuntimeMode = 'development' | 'test' | 'production';

const ALLOWED_MODES = new Set<string>(['development', 'test', 'production']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TRUTHY_SWITCH_RE = /^(?:true|1|yes|on)$/i;
const FALSY_SWITCH_RE = /^(?:false|0|no|off)$/i;

const KNOWN_LOCAL_SECRETS = new Set([
  'rock_local_only',
  'rock_app_local_only',
  'rock-local-development-ai-key',
  'sk-rock-local-admin',
  'sk-local-openai-demo-key',
  'oc_sk_local_opencode_demo_key',
  'oc_sk_local_go_demo_key',
]);

const WEAK_SECRET_SUBSTRINGS = [
  'changeme',
  'change-me',
  'change_me',
  'replace-me',
  'replace_me',
  'replaceme',
  'your-secret',
  'your_secret',
  'placeholder',
  'example',
  'sample',
  'dummy',
  'default',
  'local_only',
  'local-only',
  'dev-secret',
  'dev_secret',
  'test-secret',
  'test_secret',
  'password',
  'qwerty',
  '12345678',
] as const;

export const PRODUCTION_FORBIDDEN_DEV_FLAGS = [
  'ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED',
  'ROCK_P0_2_PRIORITY_RULES_ENABLED',
  'ROCK_F2_RETRIEVAL_ENABLED',
  'ROCK_P0_3_PROPOSALS_ENABLED',
  'ROCK_P0_3_APPLY_ENABLED',
  'ROCK_AI_WORKER_ENABLED',
  'ROCK_DEAL_SUMMARY_TRIAL_ENABLED',
  'ROCK_DRAFLOW_DISABLED',
  'ROCK_EXTERNAL_AI_ENABLED',
  'ROCK_MCP_ENABLED',
] as const;

const LITELLM_LOCAL_VARS = [
  'ROCK_LITELLM_LOCAL_ADMIN_KEY',
  'ROCK_LITELLM_LOCAL_PORT',
  'ROCK_LITELLM_LOCAL_STATE_FILE',
] as const;

function isTruthy(raw: string | undefined): boolean {
  return TRUTHY_SWITCH_RE.test((raw ?? '').trim());
}

function isFalsy(raw: string | undefined): boolean {
  return FALSY_SWITCH_RE.test((raw ?? '').trim());
}

/**
 * Resolves the runtime environment fail-closed:
 * - Unknown ROCK_ENV / NODE_ENV values produce errors and force production mode.
 * - If either ROCK_ENV or NODE_ENV is 'production', mode is 'production'.
 * - Only an explicit 'development' or 'test' enables non-production behavior.
 * - When both are unset/empty, mode defaults to 'production'.
 */
export function resolveRuntimeEnv(env: RuntimeEnv = process.env): { mode: RuntimeMode; errors: string[] } {
  const errors: string[] = [];
  const rockEnv = (env.ROCK_ENV ?? '').trim().toLowerCase();
  const nodeEnv = (env.NODE_ENV ?? '').trim().toLowerCase();

  let invalid = false;
  if (rockEnv && !ALLOWED_MODES.has(rockEnv)) {
    errors.push('ROCK_ENV は development / production / test のいずれかにしてください。');
    invalid = true;
  }
  if (nodeEnv && !ALLOWED_MODES.has(nodeEnv)) {
    errors.push('NODE_ENV は development / production / test のいずれかにしてください。');
    invalid = true;
  }

  if (invalid || rockEnv === 'production' || nodeEnv === 'production') {
    return { mode: 'production', errors };
  }
  if (rockEnv === 'development' || rockEnv === 'test') {
    return { mode: rockEnv, errors };
  }
  if (nodeEnv === 'development' || nodeEnv === 'test') {
    return { mode: nodeEnv, errors };
  }
  return { mode: 'production', errors };
}

export function isProduction(env: RuntimeEnv = process.env): boolean {
  return resolveRuntimeEnv(env).mode === 'production';
}

export function isTestEnv(env: RuntimeEnv = process.env): boolean {
  return resolveRuntimeEnv(env).mode === 'test';
}

/** Test/mock/loopback/HTTP IdP endpoints require explicit ROCK_ENV=test and must not be paired with production or invalid env. */
export function testIdpAllowed(env: RuntimeEnv = process.env): boolean {
  return (env.ROCK_ENV ?? '').trim().toLowerCase() === 'test' && resolveRuntimeEnv(env).mode === 'test';
}

/** True when a URL points to a test/mock/loopback/non-HTTPS IdP endpoint (allowed only in ROCK_ENV=test). */
export function isTestIdpUrl(rawUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return true;
  }
  if (u.protocol !== 'https:') return true;
  const host = normalizeHost(u.hostname);
  if (isLoopbackHostname(host)) return true;
  if (/^(?:mock-?idp|host\.docker\.internal)$/.test(host)) return true;
  if (
    host.endsWith('.mock-idp')
    || host.endsWith('.local')
    || host.endsWith('.localhost')
    || host.endsWith('.test')
    || host.endsWith('.invalid')
  ) {
    return true;
  }
  return false;
}

/** Validates a production secret without ever echoing the secret value in error messages. */
function validateStrongSecret(label: string, raw: string | undefined, minLength: number, errors: string[]): void {
  const value = raw ?? '';
  if (value.length < minLength) {
    errors.push(`本番構成では ${label} に${minLength}文字以上の秘密値を設定してください。`);
    return;
  }
  const lower = value.trim().toLowerCase();
  if (KNOWN_LOCAL_SECRETS.has(lower)) {
    errors.push(`本番構成では ${label} に手元開発・デモ用の既定値を使用できません。`);
    return;
  }
  if (WEAK_SECRET_SUBSTRINGS.some((sub) => lower.includes(sub))) {
    errors.push(`本番構成では ${label} に見本・推測しやすい文字列を使用できません。`);
    return;
  }
  const distinctChars = new Set(value).size;
  if (distinctChars < 6) {
    errors.push(`本番構成では ${label} に十分な複雑さ（6種類以上の文字）を持つ秘密値を設定してください。`);
  }
}

function validateSamlCert(raw: string | undefined, errors: string[]): void {
  const value = (raw ?? '').trim();
  if (!value) return;
  const lower = value.toLowerCase();
  if (
    value.length < 64
    || WEAK_SECRET_SUBSTRINGS.some((sub) => lower.includes(sub))
    || !/[A-Za-z0-9+/=]{40,}/.test(value.replace(/-----BEGIN[^-]+-----|-----END[^-]+-----|\s+/g, ''))
  ) {
    errors.push('本番構成では ROCK_SAML_IDP_CERT に有効な IdP 証明書（見本・短すぎる値不可）を設定してください。');
  }
}

function hasRowSecurityOverride(text: string): boolean {
  return /\brow_security\b/i.test(text);
}

/**
 * Checks the Issue #8 prerequisites for dev login (`ROCK_AUTH_MODE=dev`):
 * - Valid, unexpired synthetic-only declaration (`ROCK_DATA_MODE=synthetic-only` + approver + purpose + expiry).
 * - Loopback-only bind host (`ROCK_HOST`, default `127.0.0.1`) and loopback-only `ROCK_PUBLIC_URL` when configured.
 */
export function validateDevAuthConfig(env: RuntimeEnv = process.env, now: Date = new Date()): string[] {
  const errors: string[] = [];
  const policy = resolveDataPolicy(env, now);
  if (policy.effectiveMode !== 'synthetic-only') {
    errors.push('仮ログイン（ROCK_AUTH_MODE=dev）を使うには、有効な合成データ専用宣言（ROCK_DATA_MODE=synthetic-only と承認者・用途・有効期限内の期限）が必要です。');
  }
  const host = env.ROCK_HOST?.trim() || '127.0.0.1';
  if (!isLoopbackHostname(host)) {
    errors.push('仮ログイン（ROCK_AUTH_MODE=dev）は手元の環境（ROCK_HOST=127.0.0.1 / localhost / ::1）でのみ使用できます。ほかのPCから接続できる設定では起動しません。');
  }
  const publicRaw = env.ROCK_PUBLIC_URL?.trim();
  if (publicRaw) {
    try {
      const u = new URL(publicRaw);
      if (!isLoopbackHostname(u.hostname)) {
        errors.push('仮ログイン（ROCK_AUTH_MODE=dev）では ROCK_PUBLIC_URL も手元のループバック（127.0.0.1 / localhost / ::1）に限ります。');
      }
    } catch {
      errors.push('ROCK_PUBLIC_URL が URL として正しくありません。');
    }
  }
  return errors;
}

/**
 * ADR-0008 §2.1: startup prerequisites when ROCK_AI_WORKER_ENABLED=true.
 * Shared by the HTTP server and any separate worker process.
 */
export function validateAiWorkerStartupConfig(env: RuntimeEnv = process.env, runtimeMode: RuntimeMode = resolveRuntimeEnv(env).mode): string[] {
  if (!aiWorkerEnabled(env)) return [];
  const errors: string[] = [];
  if (runtimeMode === 'production') {
    errors.push('本番構成では ROCK_AI_WORKER_ENABLED=true を使用できません。');
  }
  if (!UUID_RE.test((env.ROCK_TENANT_ID ?? '').trim())) {
    errors.push('ROCK_AI_WORKER_ENABLED=true では試行テナントの ROCK_TENANT_ID（UUID）を明示してください。');
  }
  if ((env.ROCK_WEBHOOK_EGRESS_ENABLED ?? '').trim().toLowerCase() !== 'false') {
    errors.push('ROCK_AI_WORKER_ENABLED=true では ROCK_WEBHOOK_EGRESS_ENABLED=false を明示してください。');
  }
  if ((env.ROCK_EXTERNAL_SYNC_ENABLED ?? '').trim().toLowerCase() !== 'false') {
    errors.push('ROCK_AI_WORKER_ENABLED=true では ROCK_EXTERNAL_SYNC_ENABLED=false を明示してください。');
  }
  if ((env.ROCK_SMTP_HOST ?? '').trim() !== '') {
    errors.push('ROCK_AI_WORKER_ENABLED=true では SMTP 送信先（ROCK_SMTP_HOST）を空にしてください。');
  }
  if ((env.ROCK_SLACK_BOT_TOKEN ?? '').trim() !== '' || (env.ROCK_SLACK_WEBHOOK_URL ?? '').trim() !== '') {
    errors.push('ROCK_AI_WORKER_ENABLED=true では Slack 送信先（ROCK_SLACK_BOT_TOKEN / ROCK_SLACK_WEBHOOK_URL）を空にしてください。');
  }
  return errors;
}

/**
 * ADR-0009 §2.1 / §2.2 / §2.4: startup prerequisites when ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true.
 */
export function validateDealSummaryTrialStartupConfig(
  env: RuntimeEnv = process.env,
  runtimeMode: RuntimeMode = resolveRuntimeEnv(env).mode,
  now: Date = new Date(),
): string[] {
  if (!dealSummaryTrialEnabled(env)) return [];
  const errors: string[] = [];
  if (runtimeMode === 'production') {
    errors.push('本番構成では ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true を使用できません。');
  }
  const policy = resolveDataPolicy(env, now);
  if (policy.effectiveMode !== 'synthetic-only') {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true には有効な合成データ専用宣言（ROCK_DATA_MODE=synthetic-only と承認者・用途・有効期限内の期限）が必要です。');
  }
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!/^rock_mvp_test_[a-z0-9_]+$/.test(dbName) || dbName === 'rock_mvp_test_g2_20261225') {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では試行専用の ROCK_DB（rock_mvp_test_<slug> 形式・G2-local 不可）を明示してください。');
  }
  if (!UUID_RE.test((env.ROCK_TENANT_ID ?? '').trim())) {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では試行テナントの ROCK_TENANT_ID（UUID）を明示してください。');
  }
  const encKey = (env.ROCK_AI_ENCRYPTION_KEY ?? '').trim();
  if (encKey.length < 16) {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では 16 文字以上の ROCK_AI_ENCRYPTION_KEY が必須です（開発用フォールバック禁止）。');
  }
  if ((env.ROCK_PRESIDIO_URL ?? '').trim() !== '') {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では ROCK_PRESIDIO_URL を未設定にしてください（未承認の外部 DLP 送信禁止）。');
  }
  if ((env.ROCK_WEBHOOK_EGRESS_ENABLED ?? '').trim().toLowerCase() !== 'false') {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では ROCK_WEBHOOK_EGRESS_ENABLED=false を明示してください。');
  }
  if ((env.ROCK_EXTERNAL_SYNC_ENABLED ?? '').trim().toLowerCase() !== 'false') {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では ROCK_EXTERNAL_SYNC_ENABLED=false を明示してください。');
  }
  if ((env.ROCK_MCP_ENABLED ?? '').trim().toLowerCase() === 'true') {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では ROCK_MCP_ENABLED=false を明示してください。');
  }
  if ((env.ROCK_SMTP_HOST ?? '').trim() !== '') {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では SMTP 送信先（ROCK_SMTP_HOST）を空にしてください。');
  }
  if ((env.ROCK_SLACK_BOT_TOKEN ?? '').trim() !== '' || (env.ROCK_SLACK_WEBHOOK_URL ?? '').trim() !== '') {
    errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true では Slack 送信先（ROCK_SLACK_BOT_TOKEN / ROCK_SLACK_WEBHOOK_URL）を空にしてください。');
  }
  const authMode = (env.ROCK_AUTH_MODE ?? '').trim().toLowerCase() || 'dev';
  if (authMode === 'dev') {
    errors.push(...validateDevAuthConfig(env, now));
    // Validate the exact resolved DB configuration passed into pg.Pool (no query-string or multi-host ambiguity).
    try {
      const cfg = resolveAppDbConfig(dbName || 'rock_mvp_test_probe', env);
      if (!isLoopbackHostname(cfg.host)) {
        errors.push('ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true で dev 認証を使う場合、実効 DB 接続先（ROCK_APP_URL / ROCK_ADMIN_URL）もローカル限定（127.0.0.1 / localhost / ::1）にする必要があります。');
      }
      if (dbName && cfg.database !== dbName) {
        errors.push('実効 DB 名が ROCK_DB と一致しません。');
      }
    } catch (e) {
      errors.push(`ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true の実効 DB 接続設定を検証できませんでした: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return errors;
}

/** Returns Japanese error messages; an empty array means the process may start. */
export function validateRuntimeConfig(env: RuntimeEnv = process.env, now: Date = new Date()): string[] {
  const { mode: runtimeMode, errors } = resolveRuntimeEnv(env);
  const authMode = (env.ROCK_AUTH_MODE ?? '').trim().toLowerCase() || 'dev';
  if (!['dev', 'sso'].includes(authMode)) {
    errors.push('ROCK_AUTH_MODE は dev または sso にしてください。');
  }

  // ADR-0006: invalid/expired synthetic-only declarations and unsafe switch combinations are startup errors in every environment.
  const policy = resolveDataPolicy(env, now);
  errors.push(...policy.errors);

  // Validate session TTL format when provided.
  const ttlRaw = env.ROCK_SESSION_TTL_SECONDS?.trim();
  if (ttlRaw) {
    const ttl = Number(ttlRaw);
    if (!Number.isSafeInteger(ttl) || ttl <= 0) {
      errors.push('ROCK_SESSION_TTL_SECONDS は正の整数で指定してください。');
    }
  }

  // Test/mock/loopback/HTTP IdP endpoints are restricted exclusively to integration test environments (explicit ROCK_ENV=test).
  if (!testIdpAllowed(env)) {
    const oidcIssuer = env.ROCK_OIDC_ISSUER?.trim();
    if (oidcIssuer && isTestIdpUrl(oidcIssuer)) {
      errors.push('試験用・ローカル・非HTTPSの OIDC IdP（ROCK_OIDC_ISSUER）は ROCK_ENV=test の結合試験環境でのみ使用できます。');
    }
    const samlEntry = env.ROCK_SAML_ENTRY_POINT?.trim();
    if (samlEntry && isTestIdpUrl(samlEntry)) {
      errors.push('試験用・ローカル・非HTTPSの SAML IdP（ROCK_SAML_ENTRY_POINT）は ROCK_ENV=test の結合試験環境でのみ使用できます。');
    }
    const samlIssuer = env.ROCK_SAML_IDP_ISSUER?.trim();
    if (samlIssuer && /^https?:\/\//i.test(samlIssuer) && isTestIdpUrl(samlIssuer)) {
      errors.push('試験用・ローカル・非HTTPSの SAML Issuer（ROCK_SAML_IDP_ISSUER）は ROCK_ENV=test の結合試験環境でのみ使用できます。');
    }
  }

  // Validate approval settings and reviewed numeric/enum env vars across all environments (fail-closed on malformed values).
  errors.push(...validateApprovalConfig(env));

  const strictIntVars: Array<{ key: string; min: number; max: number; defaultValue: number }> = [
    { key: 'ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN', min: 1, max: 10_000, defaultValue: 60 },
    { key: 'ROCK_OUTBOX_INTERVAL_MS', min: 1000, max: 3_600_000, defaultValue: 15_000 },
    { key: 'ROCK_DRAFLOW_APPROVAL_QUERY_MS', min: 1000, max: 604_800_000, defaultValue: 86_400_000 },
    { key: 'ROCK_SMTP_PORT', min: 1, max: 65_535, defaultValue: 587 },
    { key: 'PORT', min: 1, max: 65_535, defaultValue: 8790 },
  ];
  for (const spec of strictIntVars) {
    const raw = env[spec.key];
    if (raw === undefined) continue;
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < spec.min || n > spec.max) {
      errors.push(`${spec.key} は ${spec.min}〜${spec.max} の半角整数（数字のみ、桁区切り・単位・空文字不可）で指定してください（未設定時は既定値 ${spec.defaultValue}）。`);
    }
  }
  if (env.ROCK_JOB_RUNNER !== undefined) {
    const runner = env.ROCK_JOB_RUNNER.trim().toLowerCase();
    if (runner !== 'pgboss' && runner !== 'interval') {
      errors.push('ROCK_JOB_RUNNER は pgboss または interval を指定してください（空文字不可、未設定時は既定値 pgboss）。');
    }
  }

  // ADR-0007 WP4/D10/D35/D41/D6: the apply flag is a high-risk pilot switch, so its prerequisites are enforced in every environment.
  if (p03ApplyEnabled(env)) {
    if (authMode !== 'sso') errors.push('ROCK_P0_3_APPLY_ENABLED=true では全環境で ROCK_AUTH_MODE=sso が必要です（dev認証では適用できません）。');
    if (!p03ProposalsEnabled(env)) errors.push('ROCK_P0_3_APPLY_ENABLED=true には ROCK_P0_3_PROPOSALS_ENABLED=true が必要です。');
    if (legacyMinutesAssistantEnabled(env)) errors.push('ROCK_P0_3_APPLY_ENABLED=true と ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED=true は同時に使用できません（旧アシスタント経路をOFFにしてください）。');
    if (policy.effectiveMode !== 'synthetic-only') errors.push('ROCK_P0_3_APPLY_ENABLED=true には有効な合成データ専用宣言（ROCK_DATA_MODE=synthetic-only と承認者・用途・有効期限内の期限）が必要です。');
  }

  // ADR-0008: AI worker trial startup prerequisites (fail-closed across every environment when enabled).
  errors.push(...validateAiWorkerStartupConfig(env, runtimeMode));

  // ADR-0009: Deal summary synthetic-only trial startup prerequisites (fail-closed across every environment).
  errors.push(...validateDealSummaryTrialStartupConfig(env, runtimeMode, now));

  if (runtimeMode !== 'production') {
    if (authMode === 'dev') errors.push(...validateDevAuthConfig(env, now));
    return errors;
  }

  // --- Production-mode checks (also enforced when ROCK_ENV / NODE_ENV are unset or invalid) ---
  if (authMode !== 'sso') {
    errors.push('本番構成では ROCK_AUTH_MODE=sso が必須です。dev の仮ログインでは起動しません。');
  }

  // Refuse ANY single dev/prototype/mock/RLS-bypass flag or setting.
  for (const flag of PRODUCTION_FORBIDDEN_DEV_FLAGS) {
    if (isTruthy(env[flag])) {
      errors.push(`本番構成では開発・試作用設定 ${flag} を有効にできません。`);
    }
  }
  if ((env.ROCK_DATA_MODE ?? '').trim().toLowerCase() === 'synthetic-only') {
    errors.push('本番構成では ROCK_DATA_MODE=synthetic-only を使用できません。');
  }
  if (env.ROCK_ADMIN_URL?.trim()) {
    errors.push('本番構成では実行時プロセスに所有者接続 ROCK_ADMIN_URL を設定できません。');
  }
  if (env.PGOPTIONS && hasRowSecurityOverride(env.PGOPTIONS)) {
    errors.push('本番構成では PGOPTIONS で row_security を変更できません。');
  }
  if (isFalsy(env.ROCK_SESSION_COOKIE_SECURE)) {
    errors.push('本番構成では ROCK_SESSION_COOKIE_SECURE=false を使用できません。');
  }
  if (isFalsy(env.ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED)) {
    errors.push('本番構成では ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED=false を使用できません。');
  }
  for (const localVar of LITELLM_LOCAL_VARS) {
    if (env[localVar]?.trim()) {
      errors.push(`本番構成ではローカル開発モック設定 ${localVar} を設定できません。`);
    }
  }

  // Public HTTPS URL
  const publicRaw = env.ROCK_PUBLIC_URL?.trim() ?? '';
  if (!publicRaw) {
    errors.push('本番構成では ROCK_PUBLIC_URL（https://...）が必要です。');
  } else {
    try {
      const u = new URL(publicRaw);
      if (u.protocol !== 'https:') errors.push('本番構成の ROCK_PUBLIC_URL は https:// で始めてください。');
    } catch {
      errors.push('ROCK_PUBLIC_URL が URL として正しくありません。');
    }
  }

  // Explicit single-tenant UUID
  if (!UUID_RE.test(env.ROCK_TENANT_ID?.trim() ?? '')) {
    errors.push('本番構成ではログイン先テナントの ROCK_TENANT_ID（UUID）を明示してください。');
  }

  // Least-privilege DB URL & embedded password / options check
  const appUrlRaw = env.ROCK_APP_URL?.trim() ?? '';
  if (!appUrlRaw) {
    errors.push('本番構成では最小権限ロール用の ROCK_APP_URL（postgres://rock_app:...@host/db）が必要です。');
  } else {
    try {
      const u = new URL(appUrlRaw);
      if (!['postgres:', 'postgresql:'].includes(u.protocol)) {
        errors.push('ROCK_APP_URL は postgres:// または postgresql:// で指定してください。');
      }
      if (u.username !== 'rock_app') {
        errors.push('ROCK_APP_URL は最小権限ロール rock_app で接続するようにしてください（所有者・postgres ではRLSをバイパスします）。');
      }
      if (u.password) {
        let decoded = u.password;
        try { decoded = decodeURIComponent(u.password); } catch { /* validate raw */ }
        validateStrongSecret('ROCK_APP_URL のパスワード', decoded, 16, errors);
      }
      const optionsParam = u.searchParams.get('options') ?? '';
      if (optionsParam && hasRowSecurityOverride(optionsParam)) {
        errors.push('本番構成では ROCK_APP_URL の options で row_security を変更できません。');
      }
    } catch {
      errors.push('ROCK_APP_URL が URL として正しくありません。');
    }
  }

  // Core secrets (never echo secret values)
  validateStrongSecret('ROCK_APP_PASSWORD', env.ROCK_APP_PASSWORD, 16, errors);
  validateStrongSecret('ROCK_TIMELINE_CURSOR_SECRET', env.ROCK_TIMELINE_CURSOR_SECRET, 32, errors);
  validateStrongSecret('ROCK_AI_ENCRYPTION_KEY', env.ROCK_AI_ENCRYPTION_KEY?.trim(), 16, errors);

  // Enterprise IdP secrets
  const oidcConfigured = Boolean(env.ROCK_OIDC_ISSUER?.trim() && env.ROCK_OIDC_CLIENT_ID?.trim());
  if (env.ROCK_OIDC_CLIENT_SECRET !== undefined && env.ROCK_OIDC_CLIENT_SECRET.trim() !== '') {
    validateStrongSecret('ROCK_OIDC_CLIENT_SECRET', env.ROCK_OIDC_CLIENT_SECRET, 16, errors);
  }
  const samlConfigured = Boolean(env.ROCK_SAML_ENTRY_POINT?.trim() && env.ROCK_SAML_IDP_ISSUER?.trim() && (env.ROCK_SAML_IDP_CERT?.trim() || env.ROCK_SAML_IDP_CERT_FILE?.trim()));
  validateSamlCert(env.ROCK_SAML_IDP_CERT, errors);
  if (!oidcConfigured && !samlConfigured) {
    errors.push('本番構成では OIDC（ROCK_OIDC_ISSUER / ROCK_OIDC_CLIENT_ID）または SAML のいずれかを設定してください。');
  }

  // SCIM tokens (optional, but must be strong when configured)
  const scimSingle = env.ROCK_SCIM_TOKEN?.trim();
  if (scimSingle) {
    validateStrongSecret('ROCK_SCIM_TOKEN', scimSingle, 24, errors);
    if (!UUID_RE.test(env.ROCK_SCIM_TENANT_ID?.trim() ?? '')) {
      errors.push('本番構成で ROCK_SCIM_TOKEN を使う場合は ROCK_SCIM_TENANT_ID（UUID）が必要です。');
    }
  }
  const scimMulti = env.ROCK_SCIM_TOKENS?.trim();
  if (scimMulti) {
    try {
      const parsed = JSON.parse(scimMulti) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push('ROCK_SCIM_TOKENS はトークンとテナントUUIDの JSON オブジェクトにしてください。');
      } else {
        const entries = Object.entries(parsed as Record<string, unknown>);
        if (entries.length === 0) {
          errors.push('ROCK_SCIM_TOKENS が空です。');
        }
        for (let i = 0; i < entries.length; i += 1) {
          const [token, tenantId] = entries[i];
          validateStrongSecret(`ROCK_SCIM_TOKENS[${i}]`, token, 24, errors);
          if (typeof tenantId !== 'string' || !UUID_RE.test(tenantId)) {
            errors.push(`ROCK_SCIM_TOKENS[${i}] のテナントIDは UUID にしてください。`);
          }
        }
      }
    } catch {
      errors.push('ROCK_SCIM_TOKENS の JSON 形式が正しくありません。');
    }
  }

  return errors;
}

/**
 * Verifies the live PostgreSQL runtime role is strictly least-privilege:
 * not superuser, no BYPASSRLS, no CREATEROLE, not a member of any such role,
 * not owner of any table across non-system schemas (except excluded job schemas such as pgboss),
 * not a member of any such table owner role, and row_security=on.
 */
export async function verifyRuntimeDbRole(
  db: DbCore,
  opts: { excludedSchemas?: string[] } = {},
): Promise<string[]> {
  const excludedSchemas = opts.excludedSchemas ?? ['pgboss'];
  const row = (await db.read((q) => q(`
    with me as (
      select r.oid, r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole
        from pg_roles r
       where r.rolname = current_user
    ),
    owners as (
      select distinct c.relowner as owner_oid
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
       where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
         and n.nspname not like 'pg_temp_%'
         and n.nspname not like 'pg_toast_temp_%'
         and n.nspname <> all($1::text[])
         and c.relkind in ('r', 'p')
    ),
    admins as (
      select r.oid
        from pg_roles r
       where r.rolsuper or r.rolbypassrls or r.rolcreaterole
    )
    select
      me.rolname as current_role,
      me.rolsuper as is_superuser,
      me.rolbypassrls as has_bypassrls,
      me.rolcreaterole as has_createrole,
      exists (select 1 from admins a where a.oid <> me.oid and pg_has_role(me.oid, a.oid, 'member')) as member_of_admin,
      exists (select 1 from owners o where o.owner_oid = me.oid) as is_table_owner,
      exists (select 1 from owners o where o.owner_oid <> me.oid and pg_has_role(me.oid, o.owner_oid, 'member')) as member_of_table_owner,
      current_setting('row_security') as row_security
    from me
  `, [excludedSchemas]))).rows[0];

  const errors: string[] = [];
  if (!row) {
    errors.push('実行用DBロールの権限情報を確認できませんでした。');
    return errors;
  }
  const roleName = String(row.current_role);
  if (row.is_superuser) errors.push(`実行用DBロール（${roleName}）に SUPERUSER 権限があります。`);
  if (row.has_bypassrls) errors.push(`実行用DBロール（${roleName}）に BYPASSRLS 権限があります。`);
  if (row.has_createrole) errors.push(`実行用DBロール（${roleName}）に CREATEROLE 権限があります。`);
  if (row.member_of_admin) errors.push(`実行用DBロール（${roleName}）が管理者権限ロール（SUPERUSER/BYPASSRLS/CREATEROLE）の一員になっています。`);
  if (row.is_table_owner) errors.push(`実行用DBロール（${roleName}）が対象スキーマの表を所有しています（RLS をバイパスする恐れがあります）。`);
  if (row.member_of_table_owner) errors.push(`実行用DBロール（${roleName}）が対象スキーマの表所有者ロールの一員になっています。`);
  if (String(row.row_security).toLowerCase() !== 'on') {
    errors.push(`実行用DB接続で row_security が有効（on）ではありません（現在: ${String(row.row_security)}）。`);
  }
  return errors;
}
