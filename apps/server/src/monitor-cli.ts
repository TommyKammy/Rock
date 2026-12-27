// External watchdog CLI for Rock (Issue #10).
// Run separately from apps/server/src/main.ts (e.g. via cron, systemd timer, or container sidecar).
// Usage:
//   node src/monitor-cli.ts --once [--state-file <path>]
//   node src/monitor-cli.ts --interval-ms 60000 [--state-file <path>]
//   node src/monitor-cli.ts --test-alert
import { loadMonitorConfigFromEnv, loadMonitorState, runMonitorCheck, saveMonitorState, sendTestAlert } from './monitor.ts';

const MAX_INTERVAL_MS = 2_147_483_647;

function parseArgs(argv: string[]) {
  let once = false;
  let testAlert = false;
  let intervalMs = 60_000;
  let stateFile = '.local/monitor/state.json';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--once') once = true;
    else if (arg === '--test-alert') testAlert = true;
    else if (arg === '--interval-ms' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isSafeInteger(n) || n < 5000 || n > MAX_INTERVAL_MS) {
        throw new Error(`--interval-ms must be an integer between 5000 and ${MAX_INTERVAL_MS}`);
      }
      intervalMs = n;
    } else if (arg === '--state-file' && argv[i + 1]) {
      stateFile = argv[++i];
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { once, testAlert, intervalMs, stateFile };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadMonitorConfigFromEnv(process.env);
  if (args.testAlert) {
    const res = await sendTestAlert(cfg);
    console.log(JSON.stringify({ ok: res.ok, event: 'test', alertKey: 'monitor_test', status: res.status ?? null, errorCode: res.errorCode ?? null }));
    process.exit(res.ok ? 0 : 1);
  }

  let stopping = false;
  let sleepTimer: NodeJS.Timeout | null = null;
  let wakeSleep: (() => void) | null = null;
  let inFlight: Promise<unknown> | null = null;

  const requestStop = () => {
    stopping = true;
    if (sleepTimer) {
      clearTimeout(sleepTimer);
      sleepTimer = null;
    }
    if (wakeSleep) {
      const fn = wakeSleep;
      wakeSleep = null;
      fn();
    }
  };
  // Register signal handlers BEFORE the first runOnce so SIGTERM waits for alert delivery & state save.
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, requestStop);
  }

  const runOnce = async () => {
    const prev = loadMonitorState(args.stateFile);
    const result = await runMonitorCheck(cfg, prev);
    saveMonitorState(args.stateFile, result.state);
    console.log(JSON.stringify({
      ok: result.ok,
      healthy: result.probe.healthy,
      activeAlerts: result.activeAlerts.map((a) => ({ alertKey: a.alertKey, severity: a.severity })),
      sent: result.sent,
      failedDeliveries: result.failedDeliveries,
    }));
    return result;
  };

  if (args.once) {
    const res = await runOnce();
    if (res.failedDeliveries.length > 0) process.exit(1);
    process.exit(res.activeAlerts.length > 0 ? 2 : 0);
  }

  // Serial loop: next check is scheduled only AFTER the previous check finishes and persists state.
  while (!stopping) {
    try {
      inFlight = runOnce();
      await inFlight;
    } catch (err) {
      console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'monitor_tick_failed' }));
    } finally {
      inFlight = null;
    }
    if (stopping) break;
    await new Promise<void>((resolve) => {
      wakeSleep = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = null;
        wakeSleep = null;
        resolve();
      }, args.intervalMs);
    });
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : 'monitor_failed' }));
  process.exit(1);
});
