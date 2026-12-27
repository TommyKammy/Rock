// Fixed-size O(1)-memory per-second ring buffers for operational error counters (Issue #10).
// Contains only integer counters indexed by epoch second — never paths, bodies, user IDs, or error text.

const RING_SECONDS = 3600;

class SecondRingCounter {
  private readonly secs = new Float64Array(RING_SECONDS);
  private readonly counts = new Uint32Array(RING_SECONDS);

  increment(nowMs = Date.now()): void {
    const sec = Math.floor(nowMs / 1000);
    const slot = ((sec % RING_SECONDS) + RING_SECONDS) % RING_SECONDS;
    if (this.secs[slot] === sec) {
      this.counts[slot] += 1;
    } else {
      this.secs[slot] = sec;
      this.counts[slot] = 1;
    }
  }

  sum(windowSeconds: number, nowMs = Date.now()): number {
    const safeWindow = Math.min(Math.max(Math.trunc(windowSeconds || 300), 1), RING_SECONDS);
    const nowSec = Math.floor(nowMs / 1000);
    const minSec = nowSec - safeWindow + 1;
    let total = 0;
    for (let i = 0; i < RING_SECONDS; i += 1) {
      const s = this.secs[i];
      if (s >= minSec && s <= nowSec) total += this.counts[i];
    }
    return total;
  }

  reset(): void {
    this.secs.fill(0);
    this.counts.fill(0);
  }
}

const http5xxCounter = new SecondRingCounter();
const serverErrorCounter = new SecondRingCounter();
const deniedAuditWriteFailureCounter = new SecondRingCounter();

export function recordHttp5xx(status: number, nowMs = Date.now()): void {
  if (status < 500 || status >= 600) return;
  http5xxCounter.increment(nowMs);
}

export function recordServerErrorMetric(nowMs = Date.now()): void {
  serverErrorCounter.increment(nowMs);
}

export function recordDeniedAuditWriteFailureMetric(nowMs = Date.now()): void {
  deniedAuditWriteFailureCounter.increment(nowMs);
}

export function getOpsErrorMetrics(windowSeconds: number, nowMs = Date.now()): {
  windowSeconds: number;
  http5xx: number;
  serverErrors: number;
  deniedAuditWriteFailures: number;
} {
  const safeWindow = Math.min(Math.max(Math.trunc(windowSeconds || 300), 60), RING_SECONDS);
  return {
    windowSeconds: safeWindow,
    http5xx: http5xxCounter.sum(safeWindow, nowMs),
    serverErrors: serverErrorCounter.sum(safeWindow, nowMs),
    deniedAuditWriteFailures: deniedAuditWriteFailureCounter.sum(safeWindow, nowMs),
  };
}

/** Test seam only: reset ring-buffer counters between test cases. */
export function resetOpsMetricsForTest(): void {
  http5xxCounter.reset();
  serverErrorCounter.reset();
  deniedAuditWriteFailureCounter.reset();
}
