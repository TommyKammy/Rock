import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_members';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });
async function call(user: string | null, method: string, path: string): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: user ? { 'x-rock-user': user } : {} });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}

test('members: read-only profile is limited to visible_users and exposes only minimal fields', async () => {
  const self = await call(USER.aoki, 'GET', '/members/' + USER.aoki);
  assert.equal(self.status, 200, JSON.stringify(self.body));
  assert.deepEqual(self.body, { id: USER.aoki, name: '青木 陽', title: '営業担当', email: 'aoki@rock.example', role: '東日本担当' });
  assert.deepEqual(Object.keys(self.body).sort(), ['email', 'id', 'name', 'role', 'title'], 'no tenant/admin/SCIM/session fields');
  // Manager can read a subordinate in the same team.
  const byManager = await call(USER.east, 'GET', '/members/' + USER.aoki);
  assert.equal(byManager.status, 200); assert.equal(byManager.body.name, '青木 陽');
  // Cross-team rep and cross-team manager both get the same 404 (no existence disclosure).
  const crossRep = await call(USER.koyanagi, 'GET', '/members/' + USER.aoki);
  const crossManager = await call(USER.west, 'GET', '/members/' + USER.aoki);
  assert.equal(crossRep.status, 404); assert.equal(crossManager.status, 404);
  assert.equal(crossRep.body.error, '担当者が見つかりません。'); assert.equal(crossManager.body.error, crossRep.body.error);
  // Own manager can read west rep; admin can read across teams if admin visibility includes them.
  assert.equal((await call(USER.west, 'GET', '/members/' + USER.koyanagi)).status, 200);
  const admin = await call(USER.director, 'GET', '/members/' + USER.koyanagi);
  assert.equal(admin.status, 200); assert.equal(admin.body.name, '小柳 凪');
  assert.deepEqual(Object.keys(admin.body).sort(), ['email', 'id', 'name', 'role', 'title']);
  // Invalid/missing IDs and unauthenticated requests fail closed with stable messages.
  for (const badId of ['not-a-uuid', '00000000-0000-4000-8000-000000000000']) {
    const r = await call(USER.aoki, 'GET', '/members/' + badId);
    assert.equal(r.status, 404); assert.equal(r.body.error, '担当者が見つかりません。');
  }
  assert.equal((await call(null, 'GET', '/members/' + USER.aoki)).status, 401);
  // Inactive members disappear from this directory endpoint.
  await db.write((q) => q('update rock.app_user set active = false where id = $1', [USER.fujino]));
  try {
    const inactive = await call(USER.east, 'GET', '/members/' + USER.fujino);
    assert.equal(inactive.status, 404); assert.equal(inactive.body.error, '担当者が見つかりません。');
  } finally { await db.write((q) => q('update rock.app_user set active = true where id = $1', [USER.fujino])); }
});
