import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { sanitizeFileName, setAttachmentStorageForTest } from '../src/modules/attachments.ts';

const DB = 'rock_mvp_test_attachments';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
const store = new Map<string, Uint8Array>();

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  setAttachmentStorageForTest(undefined);
  await db.close();
});

function installMemStorage() {
  store.clear();
  setAttachmentStorageForTest({
    backend: 's3',
    put: async (key, body) => { store.set(key, new Uint8Array(body)); },
    get: async (key) => {
      const v = store.get(key);
      if (!v) throw new Error('missing');
      return v;
    },
    del: async (key) => { store.delete(key); },
  });
}

async function upload(user: string, objectType: string, objectId: string, name: string, type: string, bytes: Uint8Array) {
  const fd = new FormData();
  fd.append('objectType', objectType);
  fd.append('objectId', objectId);
  fd.append('file', new File([Buffer.from(bytes)], name, { type }));
  const res = await app.request('/api/attachments', {
    method: 'POST',
    headers: { 'x-rock-user': user },
    body: fd,
  });
  return { status: res.status, body: await res.json() as any };
}

test('attachment storage fails closed with 503 when unconfigured', async () => {
  setAttachmentStorageForTest(undefined);
  const prevBucket = process.env.ROCK_S3_BUCKET;
  const prevLocal = process.env.ROCK_ATTACHMENT_LOCAL_DIR;
  delete process.env.ROCK_S3_BUCKET;
  delete process.env.ROCK_ATTACHMENT_LOCAL_DIR;
  try {
    const deal = (await (await app.request('/api/deals', { headers: { 'x-rock-user': USER.aoki } })).json() as any[])[0];
    const r = await upload(USER.aoki, 'deal', deal.id, 'doc.pdf', 'application/pdf', new TextEncoder().encode('%PDF-1.4 test'));
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'ATTACHMENT_STORAGE_NOT_CONFIGURED');
  } finally {
    if (prevBucket !== undefined) process.env.ROCK_S3_BUCKET = prevBucket;
    if (prevLocal !== undefined) process.env.ROCK_ATTACHMENT_LOCAL_DIR = prevLocal;
  }
});

test('attachments enforce MIME/extension allowlist, sanitize traversal names, isolate visibility, download with nosniff, delete, and audit', async () => {
  installMemStorage();
  const aokiDeal = (await (await app.request('/api/deals', { headers: { 'x-rock-user': USER.aoki } })).json() as any[])[0];

  assert.equal(sanitizeFileName('../../evil/report.pdf'), 'report.pdf');
  assert.equal(sanitizeFileName('..\\..\\win\\file.txt'), 'file.txt');

  // Disallowed MIME / SVG / HTML / mismatched extension rejected with 422.
  assert.equal((await upload(USER.aoki, 'deal', aokiDeal.id, 'xss.html', 'text/html', new TextEncoder().encode('<script>1</script>'))).status, 422);
  assert.equal((await upload(USER.aoki, 'deal', aokiDeal.id, 'xss.svg', 'image/svg+xml', new TextEncoder().encode('<svg/>'))).status, 422);
  assert.equal((await upload(USER.aoki, 'deal', aokiDeal.id, 'fake.pdf', 'text/plain', new TextEncoder().encode('oops'))).status, 422);
  assert.equal((await upload(USER.aoki, 'deal', aokiDeal.id, 'spoof.pdf', 'application/pdf', new TextEncoder().encode('<html>not a pdf</html>'))).status, 422);

  // Invisible parent deal rejected with 404.
  const invisible = await upload(USER.west, 'deal', aokiDeal.id, 'secret.pdf', 'application/pdf', new TextEncoder().encode('%PDF-1.4'));
  assert.equal(invisible.status, 404);
  assert.equal(store.size, 0);

  // Valid upload stores under server-generated key (no traversal).
  const payload = new TextEncoder().encode('%PDF-1.4 hello rock attachment');
  const up = await upload(USER.aoki, 'deal', aokiDeal.id, '../../proposal.pdf', 'application/pdf', payload);
  assert.equal(up.status, 201);
  assert.equal(up.body.fileName, 'proposal.pdf');
  assert.equal(store.size, 1);
  const storedKey = [...store.keys()][0];
  assert.ok(storedKey.startsWith(`${TENANT}/deal/${aokiDeal.id}/`));
  assert.equal(storedKey.includes('..'), false);

  // List & download obey parent visibility and set attachment + nosniff headers.
  assert.equal((await app.request(`/api/attachments?objectType=deal&objectId=${aokiDeal.id}`, { headers: { 'x-rock-user': USER.west } })).status, 404);
  assert.equal((await app.request(`/api/attachments/${up.body.id}/download`, { headers: { 'x-rock-user': USER.west } })).status, 404);

  const dl = await app.request(`/api/attachments/${up.body.id}/download`, { headers: { 'x-rock-user': USER.aoki } });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.ok((dl.headers.get('content-disposition') ?? '').startsWith('attachment;'));
  assert.equal(dl.headers.get('cache-control'), 'no-store');
  assert.deepEqual(new Uint8Array(await dl.arrayBuffer()), payload);

  // Delete requires write visibility and removes object from storage + soft deletes DB row.
  assert.equal((await app.request(`/api/attachments/${up.body.id}`, { method: 'DELETE', headers: { 'x-rock-user': USER.west } })).status, 404);
  const del = await app.request(`/api/attachments/${up.body.id}`, { method: 'DELETE', headers: { 'x-rock-user': USER.aoki } });
  assert.equal(del.status, 200);
  assert.equal(store.size, 0);
  assert.equal((await app.request(`/api/attachments/${up.body.id}/download`, { headers: { 'x-rock-user': USER.aoki } })).status, 404);

  const auditActions = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select action from rock.audit_event where tenant_id = $1 and object_type = 'attachment' order by id asc",
    [TENANT],
  )))).rows.map((r) => r.action);
  assert.deepEqual(auditActions, ['attachment.upload', 'attachment.download', 'attachment.delete']);
});
