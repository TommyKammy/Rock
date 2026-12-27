import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { type Db, openAppDb } from '@rock/db';
import { Hono } from 'hono';
import { createApp } from './app.ts';
import { validateRuntimeConfig } from './runtime-config.ts';
import { startOutboxWorker } from './outbox.ts';
import { jsonError } from './error-response.ts';

// Fail before opening a listener or database pool when production still carries synthetic/dev settings.
const configErrors = validateRuntimeConfig(process.env);
if (configErrors.length) {
  console.error('Rock を起動できません:\n- ' + configErrors.join('\n- '));
  process.exit(1);
}

const web = fileURLToPath(new URL('../../web/dist', import.meta.url)); // built by `pnpm build`
// Runtime only ever holds the least-privilege app role; migrations/setup use the owner connection separately.
const db: Db = openAppDb();
const root = new Hono();
root.route('/', createApp(db));
root.all('/api/*', (c) => jsonError(c, 404, '見つかりません。', 'NOT_FOUND')); // never answer an API path with the page
root.use('*', serveStatic({ root: web }));
root.get('*', serveStatic({ root: web, path: 'index.html' }));
const port = Number(process.env.PORT ?? 8790);
const hostname = process.env.ROCK_HOST?.trim() || '127.0.0.1';
const server = serve({ fetch: root.fetch, hostname, port }, () => console.log(`Rock listening on http://${hostname}:${port}`));
// In-process outbox worker: notification delivery/due reminders. It uses the same least-privilege app role and RLS.
const stopOutbox = startOutboxWorker(db, { intervalMs: Number(process.env.ROCK_OUTBOX_INTERVAL_MS ?? 15000) || 15000 });
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { stopOutbox(); server.close(); void db.close().then(() => process.exit(0)); });
