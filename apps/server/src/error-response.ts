import { randomBytes } from 'node:crypto';
import type { Context } from 'hono';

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

export function defaultErrorCode(status: number): string {
  return DEFAULT_CODE_BY_STATUS[status] ?? 'INTERNAL_ERROR';
}

/** Strips common credentials, bearer tokens, API keys, and DSN passwords before emitting server logs. */
export function redactSecrets(input: string): string {
  return input
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/rock_pat_[A-Za-z0-9_.-]+/g, 'rock_pat_[REDACTED]')
    .replace(/whsec_[A-Za-z0-9_-]+/g, 'whsec_[REDACTED]')
    .replace(/\b(?:oc_sk|sk)_[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .replace(/postgres(?:ql)?:\/\/[^:\s/]+:[^@\s]+@/gi, 'postgresql://[REDACTED]:[REDACTED]@')
    .replace(/((?:password|secret|token|authorization|cookie|api[_-]?key)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]');
}

function sanitizeExtra(extra: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!extra) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extra)) {
    if (/(?:password|secret|token|authorization|cookie|api[_-]?key|cipher)/i.test(k) && k !== 'tokenId') {
      out[k] = '[REDACTED]';
      continue;
    }
    if (typeof v === 'string') out[k] = redactSecrets(v).slice(0, 300);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}

/** Writes one correlation-friendly structured error line to stderr/console.error with secrets redacted. */
export function logServerError(errorId: string, context: string, error: unknown, extra?: Record<string, unknown>): void {
  const errObj = error && typeof error === 'object' ? (error as { name?: unknown; code?: unknown; message?: unknown }) : null;
  const rawMessage = error instanceof Error ? error.message : typeof errObj?.message === 'string' ? errObj.message : String(error ?? '');
  const record: Record<string, unknown> = {
    errorId,
    context: redactSecrets(context).slice(0, 200),
    name: typeof errObj?.name === 'string' ? errObj.name.slice(0, 80) : 'Error',
    ...(typeof errObj?.code === 'string' || typeof errObj?.code === 'number' ? { code: String(errObj.code).slice(0, 80) } : {}),
    message: redactSecrets(rawMessage).slice(0, 500),
  };
  const safeExtra = sanitizeExtra(extra);
  if (safeExtra && Object.keys(safeExtra).length > 0) record.extra = safeExtra;
  console.error('[rock-error]', JSON.stringify(record));
}

export function restErrorBody(opts: { error: string; code: string; errorId: string; details?: Record<string, unknown> }): Record<string, unknown> {
  const body: Record<string, unknown> = { error: opts.error, code: opts.code, errorId: opts.errorId };
  if (opts.details) body.details = opts.details;
  return body;
}

export function jsonError(
  c: Context,
  status: number,
  error: string,
  code?: string,
  opts: { errorId?: string; details?: Record<string, unknown>; headers?: Record<string, string> } = {},
): Response {
  const errorId = opts.errorId ?? newErrorId();
  const resolvedCode = code && code.trim() ? code.trim() : defaultErrorCode(status);
  c.header(ERROR_ID_HEADER, errorId);
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) c.header(k, v);
  }
  return c.json(restErrorBody({ error, code: resolvedCode, errorId, details: opts.details }), status as any);
}
