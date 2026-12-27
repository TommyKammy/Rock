// Phase D4: Observability — OpenTelemetry tracing (@opentelemetry/api + @opentelemetry/sdk-trace-base, Apache-2.0),
// structured redacted logging (pino, MIT), and bounded HTTP latency sliding-window p50/p95 metrics.
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider } from '@opentelemetry/sdk-trace-base';
import pino, { type DestinationStream, type Logger } from 'pino';

export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  '*.authorization',
  '*.cookie',
  '*.token',
  '*.accessToken',
  '*.apiKey',
  '*.secret',
  '*.password',
  '*.management_note',
  '*.email',
] as const;

export function createRedactedLogger(stream?: DestinationStream): Logger {
  return pino(
    {
      level: process.env.ROCK_LOG_LEVEL?.trim() || 'info',
      redact: {
        paths: [...REDACT_PATHS],
        censor: '[REDACTED]',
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

export async function withHttpSpan<T>(
  method: string,
  route: string,
  fn: (traceId: string) => Promise<T>,
): Promise<T> {
  return tracer.startActiveSpan('http.request', async (span) => {
    const traceId = span.spanContext().traceId;
    span.setAttribute('http.request.method', method);
    span.setAttribute('url.path', route.slice(0, 120));
    try {
      return await fn(traceId);
    } finally {
      span.end();
    }
  });
}

const MAX_LATENCY_SAMPLES = 1000;
const latencySamples: number[] = [];

export function recordHttpLatencyMs(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  if (latencySamples.length >= MAX_LATENCY_SAMPLES) {
    latencySamples.shift();
  }
  latencySamples.push(Math.round(ms * 100) / 100);
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function getHttpLatencySnapshot(): { samples: number; p50Ms: number; p95Ms: number; maxMs: number } {
  if (!latencySamples.length) return { samples: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  const sorted = [...latencySamples].sort((a, b) => a - b);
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
