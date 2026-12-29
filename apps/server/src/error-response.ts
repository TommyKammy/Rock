import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { recordServerErrorMetric } from './ops-metrics.ts';

export const ERROR_ID_HEADER = 'X-Rock-Error-Id';
export const ERROR_ID_RE = /^err_[0-9a-f]{16}$/;

export function newErrorId(): string {
  return 'err_' + randomBytes(8).toString('hex');
}

const DEFAULT_CODE_BY_STATUS: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'PAYLOAD_TOO_LARGE',
  422: 'VALIDATION_ERROR',
  429: 'RATE_LIMITED',
  499: 'CLIENT_ABORTED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
};

const PUBLIC_5XX_MESSAGE_BY_CODE: Record<string, string> = {
  INTERNAL_ERROR: 'サーバーで問題が起きました。もう一度お試しください。',
  DB_UNAVAILABLE: 'データベースに接続できません。',
  BAD_GATEWAY: '外部サービスでエラーが起きました。時間をおいて再度お試しください。',
  SERVICE_UNAVAILABLE: '現在サービスを利用できません。時間をおいて再度お試しください。',
  GATEWAY_TIMEOUT: '外部サービスへの接続がタイムアウトしました。時間をおいて再度お試しください。',
  OIDC_UNAVAILABLE: 'IDプロバイダーに接続できません。',
  OIDC_LOGIN_START_FAILED: 'ログインを開始できません。',
  OIDC_LOGIN_FAILED: 'ログインに失敗しました。',
  SAML_NOT_CONFIGURED: 'SAML の設定が不足しています。',
  SAML_LOGIN_START_FAILED: 'ログインを開始できません。',
  SAML_LOGIN_FAILED: 'ログインに失敗しました。',
  LOGOUT_FAILED: 'ログアウト処理で問題が起きました。もう一度お試しください。',
  DRAFLOW_START_FAILED: 'Draflow承認サービスを起動できませんでした。',
  DRAFLOW_DELIVERY_FAILED: 'Draflowへの承認結果の配送に失敗しました。',
  DRAFLOW_DELIVERY_UNKNOWN: 'Draflowへの配送結果を確認できませんでした。状態確認後に再試行してください。',
  DRAFLOW_DECISION_CONFLICT: 'Draflow側の決定内容と一致しないため自動配送を停止しました。状態を確認してください。',
  DRAFLOW_UNAVAILABLE: 'Draflow承認サービスに接続できませんでした。',
  DRAFLOW_CANCEL_FAILED: 'Draflow承認リクエストの取消に失敗しました。',
  AI_POLICY_STORE_UNAVAILABLE: '外部AI制御状態を確認できないため、操作を停止しています。',
  AI_CONFIG_UNAVAILABLE: 'AI設定を読み込めませんでした。時間をおいて再度お試しください。',
  AI_GATEWAY_ERROR: 'AIプロバイダー／ゲートウェイでエラーが起きました。時間をおいて再度お試しください。',
  AI_GATEWAY_TIMEOUT: 'AIプロバイダー／ゲートウェイへの接続がタイムアウトしました。',
  AUDIT_WRITE_FAILED: '監査ログを記録できないため、処理を中止しました。',
  MONITOR_NOT_CONFIGURED: '監視エンドポイントの設定が不足しています。',
  SYNC_OAUTH_NOT_CONFIGURED: 'OAuth クライアント設定が不足しているため連携を開始できません。',
  EMAIL_SEND_FAILED: '外部メール送信に失敗しました。接続状態を確認のうえ再試行してください。',
  EMAIL_SEND_UNKNOWN: 'メール送信の結果を確認できませんでした。重複送信を避けるため送信済みフォルダーを確認してください。',
  SYNC_REFRESH_TRANSIENT: 'トークンの一時的な更新エラーが発生しました。時間をおいて再試行してください。',
  SYNC_ENCRYPTION_KEY_MISSING: '同期トークン暗号化キーが設定されていません。',
  SYNC_TOKEN_DECRYPT_FAILED: '保存された同期トークンを復号できませんでした。暗号化キーを確認してください。',
};

export function defaultErrorCode(status: number): string {
  return DEFAULT_CODE_BY_STATUS[status] ?? 'INTERNAL_ERROR';
}

export function publicErrorMessage(status: number, code: string, fallback: string): string {
  if (status >= 500) {
    return PUBLIC_5XX_MESSAGE_BY_CODE[code] ?? PUBLIC_5XX_MESSAGE_BY_CODE.INTERNAL_ERROR;
  }
  return fallback;
}

/** Strips common credentials, private keys, JWTs, bearer tokens, API keys, and DSN passwords before emitting server logs. */
export function redactSecrets(input: string): string {
  return input
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/rock_pat_[A-Za-z0-9_.-]+/g, 'rock_pat_[REDACTED]')
    .replace(/whsec_[A-Za-z0-9_-]+/g, 'whsec_[REDACTED]')
    .replace(/\b(?:oc_sk|sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/("(?:[^"]*(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|access[_-]?key|session|credential|cipher)[^"]*)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"[REDACTED]"')
    .replace(/((?:password|passwd|secret|token|authorization|cookie|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|access[_-]?key|credential|cipher)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]');
}

function sanitizeExtra(extra: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!extra) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (/(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|apikey|private[_-]?key|credential|cipher)/i.test(k) && k !== 'tokenId') {
      out[k] = '[REDACTED]';
      continue;
    }
    if (typeof v === 'string') out[k] = redactSecrets(v).slice(0, 300);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}

/** Writes one correlation-friendly structured error line to stderr/console.error with all string fields redacted. */
export function logServerError(errorId: string, context: string, error: unknown, extra?: Record<string, unknown>): void {
  const errObj = error && typeof error === 'object' ? (error as { name?: unknown; code?: unknown; message?: unknown }) : null;
  const rawName = typeof errObj?.name === 'string' ? errObj.name : 'Error';
  const rawCode = typeof errObj?.code === 'string' || typeof errObj?.code === 'number' ? String(errObj.code) : undefined;
  const rawMessage = error instanceof Error ? error.message : typeof errObj?.message === 'string' ? errObj.message : String(error ?? '');
  const record: Record<string, unknown> = {
    errorId,
    context: redactSecrets(context).slice(0, 200),
    name: redactSecrets(rawName).slice(0, 80),
    ...(rawCode !== undefined ? { code: redactSecrets(rawCode).slice(0, 80) } : {}),
    message: redactSecrets(rawMessage).slice(0, 500),
  };
  const safeExtra = sanitizeExtra(extra);
  if (safeExtra && Object.keys(safeExtra).length > 0) record.extra = safeExtra;
  if (extra?.status === undefined || Number(extra.status) >= 500) {
    recordServerErrorMetric();
  }
  console.error('[rock-error]', JSON.stringify(record));
}

export function restErrorBody(opts: { error: string; code: string; errorId: string }): { error: string; code: string; errorId: string } {
  return { error: opts.error, code: opts.code, errorId: opts.errorId };
}

export function jsonError(
  c: Context,
  status: number,
  error: string,
  code?: string,
  opts: { errorId?: string; headers?: Record<string, string>; cause?: unknown; context?: string; alreadyLogged?: boolean; preserveMessage?: boolean } = {},
): Response {
  const errorId = opts.errorId ?? newErrorId();
  const resolvedCode = code && code.trim() ? code.trim() : defaultErrorCode(status);
  const publicMsg = opts.preserveMessage ? error : publicErrorMessage(status, resolvedCode, error);
  if (!opts.alreadyLogged) {
    logServerError(errorId, opts.context ?? `${c.req.method} ${c.req.path}`, opts.cause ?? error, { status, code: resolvedCode });
  }
  c.header(ERROR_ID_HEADER, errorId);
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) c.header(k, v);
  }
  return c.json(restErrorBody({ error: publicMsg, code: resolvedCode, errorId }), status as any);
}
