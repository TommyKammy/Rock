import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Db, openAppDb } from '@rock/db';
import { Hono } from 'hono';
import { createApp } from './app.ts';
import { validateRuntimeConfig, verifyRuntimeDbRole } from './runtime-config.ts';
import { dealSummaryTrialEnabled } from './features.ts';
import { verifyDealSummaryStartupControl } from './modules/deal-summary.ts';
import { startOutboxWorker } from './outbox.ts';
import { startJobRunner } from './jobs.ts';
import { jsonError, logServerError, newErrorId } from './error-response.ts';
import { ROCK_WEB_CSP, applySecurityHeaders } from './security-headers.ts';

// Fail before opening a listener or database pool when environment/secrets are missing or insecure.
const configErrors = validateRuntimeConfig(process.env);
if (configErrors.length) {
  console.error('Rock を起動できません:\n- ' + configErrors.join('\n- '));
  process.exit(1);
}

const web = fileURLToPath(new URL('../../web/dist', import.meta.url)); // built by `pnpm build`
// Runtime only ever holds the least-privilege app role; migrations/setup use the owner connection separately.
const db: Db = openAppDb();
try {
  const roleErrors = await verifyRuntimeDbRole(db);
  if (roleErrors.length) {
    console.error('Rock を起動できません（DBロール検証エラー）:\n- ' + roleErrors.join('\n- '));
    await db.close();
    process.exit(1);
  }
  if (dealSummaryTrialEnabled(process.env)) {
    const trialErrors = await verifyDealSummaryStartupControl(db, process.env);
    if (trialErrors.length) {
      console.error('Rock を起動できません（要約試行制御行検証エラー）:\n- ' + trialErrors.join('\n- '));
      await db.close();
      process.exit(1);
    }
  }
} catch (err) {
  const errorId = newErrorId();
  logServerError(errorId, 'startup.verify_db_role', err);
  console.error(`Rock を起動できません（DBロール検証に失敗しました / ${errorId}）。`);
  await db.close().catch(() => undefined);
  process.exit(1);
}
const root = new Hono();
root.use('*', async (c, next) => {
  await next();
  if (!c.req.path.startsWith('/api/')) {
    applySecurityHeaders(c, ROCK_WEB_CSP);
  }
});
root.route('/', createApp(db, { enforceDevRuntimeGate: true }));
root.all('/api/*', (c) => jsonError(c, 404, '見つかりません。', 'NOT_FOUND')); // never answer an API path with the page
root.use('*', serveStatic({ root: web }));
root.get('*', serveStatic({ root: web, path: 'index.html' }));
const port = Number(process.env.PORT ?? 8790);
const hostname = process.env.ROCK_HOST?.trim() || '127.0.0.1';
const server = serve({ fetch: root.fetch, hostname, port }, () => console.log(`Rock listening on http://${hostname}:${port}`));
// Background worker: pg-boss (MIT) by default under least-privilege rock_app; ROCK_JOB_RUNNER=interval falls back to in-process polling.
const workerIntervalMs = Number(process.env.ROCK_OUTBOX_INTERVAL_MS ?? 15000) || 15000;
let stopWorker: () => Promise<void>;
if ((process.env.ROCK_JOB_RUNNER ?? '').trim().toLowerCase() === 'interval') {
  stopWorker = startOutboxWorker(db, { intervalMs: workerIntervalMs });
} else {
  const runner = await startJobRunner(db, { intervalMs: workerIntervalMs });
  stopWorker = () => runner.stop();
}
let shuttingDown = false;
for (const s of ['SIGINT', 'SIGTERM'] as const) {
  process.on(s, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void (async () => {
      // Stop accepting new HTTP requests and wait for in-flight requests first, then drain worker, then close DB.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10_000);
        timer.unref?.();
        server.close(() => { clearTimeout(timer); resolve(); });
      });
      await stopWorker().catch((err) => logServerError(newErrorId(), 'shutdown.worker', err));
      await db.close().catch(() => undefined);
      process.exit(0);
    })();
  });
}
