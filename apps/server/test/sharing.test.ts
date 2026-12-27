import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { setAttachmentStorageForTest } from '../src/modules/attachments.ts';

const DB = 'rock_mvp_test_sharing';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  setAttachmentStorageForTest(undefined);
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('deal team grants read/write cross-team access while preserving AccessKit field redaction', async () => {
  // Find a deal owned by hayase (west team), invisible to aoki (east team).
  const westDeals = (await api(USER.west, 'GET', '/deals')).body as any[];
  const hayaseDeal = westDeals.find((d) => d.owner_id === USER.hayase && d.is_open);
  assert.ok(hayaseDeal);

  // Before sharing: aoki gets 404.
  assert.equal((await api(USER.aoki, 'GET', `/deals/${hayaseDeal.id}`)).status, 404);

  // Add aoki as read-only support member.
  const added = await api(USER.west, 'POST', `/deals/${hayaseDeal.id}/team`, {
    userId: USER.aoki,
    role: 'support',
    accessLevel: 'read',
  });
  assert.equal(added.status, 201);

  // aoki can now GET the deal and its timeline, while management_note remains redacted (AccessKit rep policy).
  const readShared = await api(USER.aoki, 'GET', `/deals/${hayaseDeal.id}`);
  assert.equal(readShared.status, 200);
  assert.equal('management_note' in readShared.body, false);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${hayaseDeal.id}/timeline`)).status, 200);

  // Read-only member CANNOT edit the deal, escalate team membership, or upload attachments.
  const attStore = new Map<string, Uint8Array>();
  setAttachmentStorageForTest({
    backend: 's3',
    put: async (key, body) => { attStore.set(key, new Uint8Array(body)); },
    get: async (key) => { const v = attStore.get(key); if (!v) throw new Error('missing'); return v; },
    del: async (key) => { attStore.delete(key); },
  });
  assert.equal((await api(USER.aoki, 'PATCH', `/deals/${hayaseDeal.id}`, { version: readShared.body.version, nextStep: 'No' })).status, 404);
  assert.equal((await api(USER.aoki, 'POST', `/deals/${hayaseDeal.id}/team`, { userId: USER.aoki, role: 'co_owner', accessLevel: 'write' })).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/attachments?objectType=deal&objectId=${hayaseDeal.id}`)).status, 200);
  const uploadFormRo = new FormData();
  uploadFormRo.append('objectType', 'deal');
  uploadFormRo.append('objectId', hayaseDeal.id);
  uploadFormRo.append('file', new Blob(['hello'], { type: 'text/plain' }), 'ro.txt');
  const roUpload = await app.request('/api/attachments', {
    method: 'POST',
    headers: { 'x-rock-user': USER.aoki },
    body: uploadFormRo,
  });
  assert.equal(roUpload.status, 404);

  // Promote aoki to write -> PATCH and attachment upload both succeed.
  assert.equal((await api(USER.west, 'POST', `/deals/${hayaseDeal.id}/team`, { userId: USER.aoki, role: 'co_owner', accessLevel: 'write' })).status, 201);
  const uploadFormRw = new FormData();
  uploadFormRw.append('objectType', 'deal');
  uploadFormRw.append('objectId', hayaseDeal.id);
  uploadFormRw.append('file', new Blob(['hello rw'], { type: 'text/plain' }), 'rw.txt');
  const rwUpload = await app.request('/api/attachments', {
    method: 'POST',
    headers: { 'x-rock-user': USER.aoki },
    body: uploadFormRw,
  });
  assert.equal(rwUpload.status, 201);
  setAttachmentStorageForTest(undefined);
  const patched = await api(USER.aoki, 'PATCH', `/deals/${hayaseDeal.id}`, { version: readShared.body.version, nextStep: '共同対応中' });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.next_step, '共同対応中');

  // Remove aoki -> access revoked immediately.
  assert.equal((await api(USER.west, 'DELETE', `/deals/${hayaseDeal.id}/team/${USER.aoki}`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${hayaseDeal.id}`)).status, 404);
});

test('sharing rules require manager/admin RBAC and grant/revoke cross-team visibility', async () => {
  const westDeals = (await api(USER.west, 'GET', '/deals')).body as any[];
  const saegusaDeal = westDeals.find((d) => d.owner_id === USER.saegusa && d.is_open);
  assert.ok(saegusaDeal);

  // Rep denied.
  assert.equal((await api(USER.aoki, 'POST', '/sharing-rules', {
    name: 'Rep Rule', sourceOwnerId: USER.saegusa, targetUserId: USER.aoki, accessLevel: 'read',
  })).status, 403);

  // Non-admin manager cannot create global rule or rule for out-of-scope owner (west team).
  assert.equal((await api(USER.east, 'POST', '/sharing-rules', {
    name: 'Global Rule', targetUserId: USER.aoki, accessLevel: 'read',
  })).status, 403);
  assert.equal((await api(USER.east, 'POST', '/sharing-rules', {
    name: 'Cross-Manager Rule', sourceOwnerId: USER.saegusa, targetUserId: USER.aoki, accessLevel: 'read',
  })).status, 403);

  // Initially hidden.
  assert.equal((await api(USER.aoki, 'GET', `/deals/${saegusaDeal.id}`)).status, 404);

  // Manager/admin creates rule -> visible.
  const rule = await api(USER.director, 'POST', '/sharing-rules', {
    name: 'Cross-team read', sourceOwnerId: USER.saegusa, targetUserId: USER.aoki, accessLevel: 'read',
  });
  assert.equal(rule.status, 201);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${saegusaDeal.id}`)).status, 200);

  // Disable rule -> immediately hidden again.
  assert.equal((await api(USER.director, 'PATCH', `/sharing-rules/${rule.body.id}`, { enabled: false })).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${saegusaDeal.id}`)).status, 404);
});
