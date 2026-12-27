// Bounded in-process sliding-window counters for HTTP 5xx responses and server errors (Issue #10).
// Contains only epoch-ms timestamps — never request paths, bodies, user IDs, or error messages.

const MAX_WINDOW_MS = 3600 * 1000;
const MAX_SAMPLES = 20_000;

let http5xxTimestamps: number[] = [];
let serverErrorTimestamps: number[] = [];

function prune(list: number[], cutoff: number): number[] {
  let idx = 0;
  while (idx < list.length && list[idx] < cutoff) idx += 1;
  if (idx > 0) list = list.slice(idx);
  if (list.length > MAX_SAMPLES) list = list.slice(list.length - MAX_SAMPLES);
  return list;
}

export function recordHttp5xx(status: number, nowMs = Date.now()): void {
  if (status < 500 || status >= 600) return;
  http5xxTimestamps = prune(http5xxTimestamps, nowMs - MAX_WINDOW_MS);
  http5xxTimestamps.push(nowMs);
}

export function recordServerErrorMetric(nowMs = Date.now()): void {
  serverErrorTimestamps = prune(serverErrorTimestamps, nowMs - MAX_WINDOW_MS);
  serverErrorTimestamps.push(nowMs);
}

export function getOpsErrorMetrics(windowSeconds: number, nowMs = Date.now()): {
  windowSeconds: number;
  http5xx: number;
  serverErrors: number;
} {
  const safeWindow = Math.min(Math.max(Math.trunc(windowSeconds || 300), 60), 3600);
  const cutoff = nowMs - safeWindow * 1000;
  http5xxTimestamps = prune(http5xxTimestamps, nowMs - MAX_WINDOW_MS);
  serverErrorTimestamps = prune(serverErrorTimestamps, nowMs - MAX_WINDOW_MS);
  let http5xx = 0;
  for (let i = http5xxTimestamps.length - 1; i >= 0; i -= 1) {
    if (http5xxTimestamps[i] >= cutoff) http5xx += 1;
    else break;
  }
  let serverErrors = 0;
  for (let i = serverErrorTimestamps.length - 1; i >= 0; i -= 1) {
    if (serverErrorTimestamps[i] >= cutoff) serverErrors += 1;
    else break;
  }
  return { windowSeconds: safeWindow, http5xx, serverErrors };
}

/** Test seam only: reset sliding-window counters between test cases. */
export function resetOpsMetricsForTest(): void {
  http5xxTimestamps = [];
  serverErrorTimestamps = [];
}
