import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { openDb } from '@rock/db';
import { Hono } from 'hono';
import { createApp } from './app.ts';

const web = fileURLToPath(new URL('../../web/dist', import.meta.url)); // built by `pnpm build`
const db = openDb();
const root = new Hono();
root.route('/', createApp(db));
root.all('/api/*', (c) => c.json({ error: '見つかりません。' }, 404)); // never answer an API path with the page
root.use('*', serveStatic({ root: web }));
root.get('*', serveStatic({ root: web, path: 'index.html' }));
const port = Number(process.env.PORT ?? 8790);
// Loopback only: there is no real login yet.
const server = serve({ fetch: root.fetch, hostname: '127.0.0.1', port }, () => console.log(`Rock: http://127.0.0.1:${port}`));
for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => { server.close(); void db.close().then(() => process.exit(0)); });
