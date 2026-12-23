import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_dashboards';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const layout = [
  { id: 'weekly-review', x: 0, y: 0, w: 12, h: 6 },
  { id: 'stage-aging', x: 0, y: 6, w: 6, h: 5 },
  { id: 'forecast-bridge', x: 6, y: 6, w: 6, h: 5 },
  { id: 'loss-reasons', x: 0, y: 11, w: 6, h: 5 },
  { id: 'activity-volume', x: 6, y: 11, w: 6, h: 5 },
  { id: 'owner-pipeline', x: 0, y: 16, w: 12, h: 5 },
];

test('dashboard layouts: per-user persisted placement, optimistic versioning, validation and auth', async () => {
  const initial = await call(USER.aoki, 'GET', '/dashboard-layouts/insights');
  assert.equal(initial.status, 200); assert.deepEqual(initial.body, { page: 'insights', layout: null, version: 0, updatedAt: null });
  assert.equal((await call(null, 'GET', '/dashboard-layouts/insights')).status, 401);
  assert.equal((await call(USER.aoki, 'GET', '/dashboard-layouts/bogus')).status, 404);
  assert.equal((await call(USER.aoki, 'GET', '/dashboard-layouts/constructor')).status, 404, 'prototype property names are not dashboard pages');
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/constructor', { layout: [layout[0]], version: 0 })).status, 404);
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/bogus', { layout, version: 0 })).status, 404);
  // Validation: unknown widget, missing widget, duplicate, out of range, extra property, wrong version type.
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout: layout.map((x, i) => i === 0 ? { ...x, id: 'evil-widget' } : x), version: 0 })).status, 422);
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout: layout.slice(1), version: 0 })).status, 422);
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout: layout.map((x, i) => i === 1 ? { ...x, id: 'weekly-review' } : x), version: 0 })).status, 422);
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout: layout.map((x, i) => i === 1 ? { ...x, w: 13 } : x), version: 0 })).status, 422);
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout: layout.map((x, i) => i === 1 ? { ...x, x: 8, w: 6 } : x), version: 0 })).status, 422);
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout: layout.map((x, i) => i === 1 ? { ...x, content: '<b>x</b>' } : x), version: 0 })).status, 422);
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout, version: 1 })).status, 409);
  // Move stage-aging below forecast-bridge and resize it; saves and returns version 1.
  const moved = layout.map((x) => x.id === 'stage-aging' ? { ...x, x: 0, y: 6, w: 5, h: 4 } : x);
  const saved = await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout: moved, version: 0 });
  assert.equal(saved.status, 200); assert.equal(saved.body.version, 1); assert.deepEqual(saved.body.layout, moved); assert.ok(saved.body.updatedAt);
  const got = await call(USER.aoki, 'GET', '/dashboard-layouts/insights');
  assert.deepEqual([got.status, got.body.version, got.body.layout], [200, 1, moved]);
  // Stale save is rejected and does not overwrite the stored layout.
  assert.equal((await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout, version: 0 })).status, 409);
  assert.deepEqual((await call(USER.aoki, 'GET', '/dashboard-layouts/insights')).body.layout, moved);
  // Another user has an independent default and save.
  const other = await call(USER.fujino, 'GET', '/dashboard-layouts/insights');
  assert.deepEqual([other.status, other.body.layout, other.body.version], [200, null, 0]);
  const fujinoSaved = await call(USER.fujino, 'PUT', '/dashboard-layouts/insights', { layout, version: 0 });
  assert.equal(fujinoSaved.status, 200); assert.equal(fujinoSaved.body.version, 1);
  assert.deepEqual((await call(USER.aoki, 'GET', '/dashboard-layouts/insights')).body.layout, moved);
  const next = await call(USER.aoki, 'PUT', '/dashboard-layouts/insights', { layout, version: 1 });
  assert.equal(next.status, 200); assert.equal(next.body.version, 2);
  const stored = (await db.read((q) => q('select count(*)::int as n from rock.dashboard_layout'))).rows[0];
  assert.equal(Number(stored.n), 2, 'one layout per user/page');
});

test('dashboard layouts: concurrent first saves are serialized by an advisory lock', async () => {
  const alt = layout.map((x) => x.id === 'stage-aging' ? { ...x, x: 6, y: 6, w: 6 } : x.id === 'forecast-bridge' ? { ...x, x: 0, y: 6, w: 6 } : x);
  const [a, b] = await Promise.all([
    call(USER.koyanagi, 'PUT', '/dashboard-layouts/insights', { layout, version: 0 }),
    call(USER.koyanagi, 'PUT', '/dashboard-layouts/insights', { layout: alt, version: 0 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], 'exactly one concurrent initial save wins');
  const winner = a.status === 200 ? layout : alt;
  const got = await call(USER.koyanagi, 'GET', '/dashboard-layouts/insights');
  assert.deepEqual([got.status, got.body.version, got.body.layout], [200, 1, winner]);
});
