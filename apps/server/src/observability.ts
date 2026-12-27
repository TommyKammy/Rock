// Phase D4: Observability — OpenTelemetry tracing (@opentelemetry/api + @opentelemetry/sdk-trace-base, Apache-2.0),
// structured redacted logging (pino, MIT), and bounded HTTP latency sliding-window p50/p95 metrics.
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import pino, { type DestinationStream, type Logger } from 'pino';

export const REDACT_PATHS = [
  'authorization',
  'cookie',
  'token',
  'accessToken',
  'access_token',
  'refresh_token',
  'apiKey',
  'secret',
  'password',
  'management_note',
  'email',
  'req.headers.authorization',
  'req.headers.cookie',
  '*.authorization',
  '*.cookie',
  '*.token',
  '*.accessToken',
  '*.access_token',
  '*.refresh_token',
  '*.apiKey',
  '*.secret',
  '*.password',
  '*.management_note',
  '*.email',
] as const;

const SENSITIVE_KEY_RE = /^(authorization|cookie|token|accesstoken|access_token|refresh_token|apikey|secret|password|management_note|email)$/i;

/** Recursively redacts sensitive keys at any nesting depth before structured logging. */
export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[DEPTH_LIMIT]';
  if (Array.isArray(value)) return value.map((v) => sanitizeLogValue(v, depth + 1));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : sanitizeLogValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

export function createRedactedLogger(stream?: DestinationStream): Logger {
  return pino(
    {
      level: process.env.ROCK_LOG_LEVEL?.trim() || 'info',
      redact: {
        paths: [...REDACT_PATHS],
        censor: '[REDACTED]',
      },
      hooks: {
        logMethod(inputArgs, method) {
          const sanitized = inputArgs.map((arg) => (typeof arg === 'object' && arg !== null ? sanitizeLogValue(arg) : arg));
          return method.apply(this, sanitized as Parameters<typeof method>);
        },
      },
      base: { service: 'rock-server' },
    },
    stream,
  );
}

export const logger = createRedactedLogger();

const tracerProvider = new BasicTracerProvider();
trace.setGlobalTracerProvider(tracerProvider);
const tracer = trace.getTracer('rock-server');

function normalizeRouteTemplate(path: string): string {
  return path
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/\d+(?=\/|$)/g, '/:num')
    .slice(0, 120);
}

export async function withHttpSpan<T>(
  method: string,
  route: string,
  fn: (traceId: string) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan('http.request', async (span) => {
    const traceId = span.spanContext().traceId;
    span.setAttribute('http.request.method', method);
    span.setAttribute('url.path', normalizeRouteTemplate(route));
    try {
      return await fn(traceId);
    } finally {
      span.end();
    }
  });
}

const MAX_LATENCY_SAMPLES = 1000;
const latencySamples: Array<{ at: number; ms: number }> = [];

export function recordHttpLatencyMs(ms: number, now = Date.now()): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  if (latencySamples.length >= MAX_LATENCY_SAMPLES) {
    latencySamples.shift();
  }
  latencySamples.push({ at: now, ms: Math.round(ms * 100) / 100 });
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function getHttpLatencySnapshot(windowSeconds?: number, now = Date.now()): { samples: number; p50Ms: number; p95Ms: number; maxMs: number } {
  const cutoff = windowSeconds && windowSeconds > 0 ? now - windowSeconds * 1000 : 0;
  const filtered = latencySamples.filter((s) => s.at >= cutoff).map((s) => s.ms);
  if (!filtered.length) return { samples: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...filtered].sort((a, b) => a - b);
  return {
    samples: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted[sorted.length - 1]!,
  };
}

export function resetHttpLatencyForTest(): void {
  latencySamples.length = 0;
}
