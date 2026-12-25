// Pure startup configuration checks. Production refuses the synthetic dev sign-in and insecure defaults.
import { resolveDataPolicy } from './data-policy.ts';
import { legacyMinutesAssistantEnabled, p03ApplyEnabled, p03ProposalsEnabled } from './features.ts';
export type RuntimeEnv = Record<string, string | undefined>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_APP_PASSWORD = 'rock_app_local_only';

export function isProduction(env: RuntimeEnv = process.env): boolean {
  return env.ROCK_ENV?.trim().toLowerCase() === 'production' || env.NODE_ENV?.trim().toLowerCase() === 'production';
}

/** Returns Japanese error messages; an empty array means the process may start. */
export function validateRuntimeConfig(env: RuntimeEnv = process.env): string[] {
  const errors: string[] = [];
  const envName = (env.ROCK_ENV ?? '').trim().toLowerCase();
  if (envName && !['development', 'production', 'test'].includes(envName)) errors.push('ROCK_ENV は development / production / test のいずれかにしてください。');
  const mode = (env.ROCK_AUTH_MODE ?? '').trim().toLowerCase() || 'dev';
  if (!['dev', 'sso'].includes(mode)) errors.push('ROCK_AUTH_MODE は dev または sso にしてください。');
  // ADR-0006: invalid/expired synthetic-only declarations and unsafe switch combinations are startup errors in every environment.
  const policy = resolveDataPolicy(env);
  errors.push(...policy.errors);
  // ADR-0007 WP4/D10/D35/D41/D6: the apply flag is a high-risk pilot switch, so its prerequisites are enforced in every environment
  // (including a non-production G2 environment), not only when ROCK_ENV/NODE_ENV marks production.
  if (p03ApplyEnabled(env)) {
    if (mode !== 'sso') errors.push('ROCK_P0_3_APPLY_ENABLED=true では全環境で ROCK_AUTH_MODE=sso が必要です（dev認証では適用できません）。');
    if (!p03ProposalsEnabled(env)) errors.push('ROCK_P0_3_APPLY_ENABLED=true には ROCK_P0_3_PROPOSALS_ENABLED=true が必要です。');
    if (legacyMinutesAssistantEnabled(env)) errors.push('ROCK_P0_3_APPLY_ENABLED=true と ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED=true は同時に使用できません（旧アシスタント経路をOFFにしてください）。');
    if (policy.effectiveMode !== 'synthetic-only') errors.push('ROCK_P0_3_APPLY_ENABLED=true には有効な合成データ専用宣言（ROCK_DATA_MODE=synthetic-only と承認者・用途・有効期限内の期限）が必要です。');
  }
  if (!isProduction(env)) return errors;

  // L6: apply is a local synthetic-only pilot feature; production startup is blocked until a separately approved 2b change.
  if (p03ApplyEnabled(env)) errors.push('本番構成（ROCK_ENV=production）では ROCK_P0_3_APPLY_ENABLED=true を使用できません。適用専用フラグはローカル合成検証限定で、2b開始前の別途PO承認・変更まで本番では起動エラーにします。');
  if (mode !== 'sso') errors.push('本番構成（ROCK_ENV=production）では ROCK_AUTH_MODE=sso が必須です。dev の仮ログインでは起動しません。');
  // ADR-0007 D6/WP1: the legacy minutes assistant may open deal amount/stage updates; never allow it in production.
  if (legacyMinutesAssistantEnabled(env)) errors.push('本番構成（ROCK_ENV=production）では ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED=true を使用できません。旧議事録アシスタントは隔離された開発・評価環境専用です。');
  const publicRaw = env.ROCK_PUBLIC_URL?.trim() ?? '';
  if (!publicRaw) errors.push('本番構成では ROCK_PUBLIC_URL（https://...）が必要です。');
  else {
    try { const u = new URL(publicRaw); if (u.protocol !== 'https:') errors.push('本番構成の ROCK_PUBLIC_URL は https:// で始めてください。'); }
    catch { errors.push('ROCK_PUBLIC_URL が URL として正しくありません。'); }
  }
  if (!UUID_RE.test(env.ROCK_TENANT_ID?.trim() ?? '')) errors.push('本番構成ではログイン先テナントの ROCK_TENANT_ID（UUID）を明示してください。');
  const appUrlRaw = env.ROCK_APP_URL?.trim() ?? '';
  if (!appUrlRaw) errors.push('本番構成では最小権限ロール用の ROCK_APP_URL（postgres://rock_app:...@host/db）が必要です。');
  else {
    try {
      const u = new URL(appUrlRaw);
      if (!['postgres:', 'postgresql:'].includes(u.protocol)) errors.push('ROCK_APP_URL は postgres:// または postgresql:// で指定してください。');
      if (u.username !== 'rock_app') errors.push('ROCK_APP_URL は最小権限ロール rock_app で接続するようにしてください（所有者・postgres ではRLSをバイパスします）。');
    } catch { errors.push('ROCK_APP_URL が URL として正しくありません。'); }
  }
  const appPassword = env.ROCK_APP_PASSWORD ?? '';
  if (appPassword === DEFAULT_APP_PASSWORD || appPassword.length < 16) errors.push('本番構成では ROCK_APP_PASSWORD に既定値ではない16文字以上のパスワードを設定してください。');
  if ((env.ROCK_SESSION_COOKIE_SECURE ?? '').trim().toLowerCase() === 'false') errors.push('本番構成では ROCK_SESSION_COOKIE_SECURE=false を使用できません。');
  const cursorSecret = env.ROCK_TIMELINE_CURSOR_SECRET ?? '';
  if (cursorSecret.length < 32) errors.push('本番構成では ROCK_TIMELINE_CURSOR_SECRET に32文字以上の秘密値を設定してください。');
  const aiEncryptionKey = env.ROCK_AI_ENCRYPTION_KEY ?? '';
  if (aiEncryptionKey.trim().length < 16) errors.push('本番構成では ROCK_AI_ENCRYPTION_KEY に16文字以上の秘密値を設定してください（AIゲートウェイの管理者キー暗号化に使用）。');
  const oidcConfigured = Boolean(env.ROCK_OIDC_ISSUER?.trim() && env.ROCK_OIDC_CLIENT_ID?.trim());
  const samlConfigured = Boolean(env.ROCK_SAML_ENTRY_POINT?.trim() && env.ROCK_SAML_IDP_ISSUER?.trim() && (env.ROCK_SAML_IDP_CERT?.trim() || env.ROCK_SAML_IDP_CERT_FILE?.trim()));
  if (!oidcConfigured && !samlConfigured) errors.push('本番構成では OIDC（ROCK_OIDC_ISSUER / ROCK_OIDC_CLIENT_ID）または SAML のいずれかを設定してください。');
  return errors;
}
