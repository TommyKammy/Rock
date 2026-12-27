import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { setAttachmentStorageForTest } from '../src/modules/attachments.ts';

const DB = 'rock_mvp_test_visibility_guard';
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

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(p));
    else if (entry.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, body: data as any, res };
}

test('static guard: no inline visible_users SQL outside access.ts', () => {
  const srcRoot = new URL('../src', import.meta.url).pathname;
  const violations: string[] = [];
  for (const file of walkTs(srcRoot)) {
    if (file.endsWith('/access.ts')) continue;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      if (/\bvisible_users\b/.test(line)) {
        violations.push(`${file}:${idx + 1}: ${trimmed}`);
      }
    });
  }
  assert.deepEqual(violations, [], `inline visible_users outside access.ts:\n${violations.join('\n')}`);
});

test('static guard: OpenFGA is completely removed from server dependencies and source', () => {
  const pkg = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  assert.equal(/openfga/i.test(pkg), false, '@openfga/sdk must not appear in apps/server/package.json');
  const srcRoot = new URL('../src', import.meta.url).pathname;
  for (const file of walkTs(srcRoot)) {
    const content = readFileSync(file, 'utf8');
    assert.equal(/openfga/i.test(content), false, `OpenFGA reference found in ${file}`);
  }
});

test('visibility matrix: none / read / write sharing propagates consistently across deals, quotes, documents, tasks, attachments, timeline, semantic reports, and search', async () => {
  // West team deal owned by hayase (initially invisible to east rep aoki).
  const westDeals = (await api(USER.west, 'GET', '/deals')).body as any[];
  const deal = westDeals.find((d) => d.owner_id === USER.hayase && d.is_open);
  assert.ok(deal);

  // Create quote, note document, task, and attachment on the west deal.
  const quote = await api(USER.hayase, 'POST', '/quotes', {
    dealId: deal.id,
    title: 'SharedMatrix見積',
    lines: [{ description: 'Item A', quantity: 1, unitPrice: 123456 }],
  });
  assert.equal(quote.status, 201, JSON.stringify(quote.body));

  const doc = await api(USER.hayase, 'POST', `/deals/${deal.id}/documents`, {
    title: 'SharedMatrix議事録',
    doc: { type: 'doc', content: [] },
  });
  assert.equal(doc.status, 201, JSON.stringify(doc.body));

  const task = await api(USER.hayase, 'POST', '/tasks', {
    title: 'SharedMatrixタスク',
    kind: 'todo',
    dealId: deal.id,
  });
  assert.equal(task.status, 201, JSON.stringify(task.body));

  const attStore = new Map<string, Uint8Array>();
  setAttachmentStorageForTest({
    backend: 's3',
    put: async (key, body) => { attStore.set(key, new Uint8Array(body)); },
    get: async (key) => { const v = attStore.get(key); if (!v) throw new Error('missing'); return v; },
    del: async (key) => { attStore.delete(key); },
  });
  const form = new FormData();
  form.append('objectType', 'deal');
  form.append('objectId', deal.id);
  form.append('file', new Blob(['matrix'], { type: 'text/plain' }), 'matrix.txt');
  const uploaded = await app.request('/api/attachments', {
    method: 'POST',
    headers: { 'x-rock-user': USER.hayase },
    body: form,
  });
  assert.equal(uploaded.status, 201);

  // Set management_note as manager to verify it never leaks to shared rep.
  const westDealDetail = await api(USER.west, 'GET', `/deals/${deal.id}`);
  assert.equal((await api(USER.west, 'PATCH', `/deals/${deal.id}`, { version: westDealDetail.body.version, managementNote: 'TOP_SECRET_NOTE' })).status, 200);

  // === 1. NOT SHARED ===
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/quotes/${quote.body.id}`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}/documents`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/documents/${doc.body.id}`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/tasks/${task.body.id}`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}/timeline`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/attachments?objectType=deal&objectId=${deal.id}`)).status, 404);
  const quotesReportBefore = await api(USER.aoki, 'POST', '/reports/semantic/query', {
    cube: 'quotes',
    query: { measures: ['quotes.count'], filters: [] },
  });
  assert.equal(quotesReportBefore.status, 200);
  const quotesListBefore = await api(USER.aoki, 'GET', '/quotes');
  assert.equal(quotesListBefore.status, 200);
  assert.equal(Number(quotesReportBefore.body.data?.[0]?.['quotes.count'] ?? 0), quotesListBefore.body.length);

  // === 2. READ SHARED (deal_team_member) ===
  assert.equal((await api(USER.west, 'POST', `/deals/${deal.id}/team`, {
    userId: USER.aoki, role: 'support', accessLevel: 'read',
  })).status, 201);

  const sharedDeal = await api(USER.aoki, 'GET', `/deals/${deal.id}`);
  assert.equal(sharedDeal.status, 200);
  assert.equal('management_note' in sharedDeal.body, false);
  assert.equal((await api(USER.aoki, 'GET', `/quotes/${quote.body.id}`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/quotes?dealId=${deal.id}`)).body.some((q: any) => q.id === quote.body.id), true);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}/documents`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/documents/${doc.body.id}`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/tasks/${task.body.id}`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}/timeline`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/attachments?objectType=deal&objectId=${deal.id}`)).status, 200);

  // Read-shared member MUST match quotes semantic count == visible quotes list count.
  const quotesReportRead = await api(USER.aoki, 'POST', '/reports/semantic/query', {
    cube: 'quotes',
    query: { measures: ['quotes.count'], filters: [] },
  });
  const quotesListRead = await api(USER.aoki, 'GET', '/quotes');
  assert.equal(Number(quotesReportRead.body.data?.[0]?.['quotes.count'] ?? 0), quotesListRead.body.length);

  // Global search finds the shared deal without leaking management_note.
  const searchRes = await api(USER.aoki, 'GET', `/search?q=${encodeURIComponent(deal.name)}`);
  assert.equal(searchRes.status, 200);
  assert.equal(JSON.stringify(searchRes.body).includes('TOP_SECRET_NOTE'), false);
  assert.equal((searchRes.body.deals ?? []).some((d: any) => d.id === deal.id), true);

  // Read-shared member CANNOT mutate quote, document, or task.
  assert.equal((await api(USER.aoki, 'PATCH', `/quotes/${quote.body.id}`, { version: quote.body.version, title: 'Forbidden' })).status, 404);
  assert.equal((await api(USER.aoki, 'PATCH', `/documents/${doc.body.id}`, { version: doc.body.version, title: 'Forbidden' })).status, 404);
  assert.equal((await api(USER.aoki, 'PATCH', `/tasks/${task.body.id}`, { version: task.body.version, title: 'Forbidden' })).status, 404);

  // === 3. WRITE SHARED (deal_team_member) ===
  assert.equal((await api(USER.west, 'POST', `/deals/${deal.id}/team`, {
    userId: USER.aoki, role: 'co_owner', accessLevel: 'write',
  })).status, 201);

  assert.equal((await api(USER.aoki, 'PATCH', `/quotes/${quote.body.id}`, { version: quote.body.version, title: 'UpdatedByWriteMember' })).status, 200);
  assert.equal((await api(USER.aoki, 'PATCH', `/documents/${doc.body.id}`, { version: doc.body.version, title: 'UpdatedDocByWriteMember' })).status, 200);
  assert.equal((await api(USER.aoki, 'PATCH', `/tasks/${task.body.id}`, { version: task.body.version, title: 'UpdatedTaskByWriteMember' })).status, 200);

  // Clean up team membership -> revoked immediately across all child resources.
  assert.equal((await api(USER.west, 'DELETE', `/deals/${deal.id}/team/${USER.aoki}`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/quotes/${quote.body.id}`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/documents/${doc.body.id}`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/tasks/${task.body.id}`)).status, 404);

  // === 4. SHARING RULE (read -> write -> disable) ===
  const rule = await api(USER.director, 'POST', '/sharing-rules', {
    name: 'MatrixRule', sourceOwnerId: USER.hayase, targetUserId: USER.aoki, accessLevel: 'read',
  });
  assert.equal(rule.status, 201);
  assert.equal((await api(USER.aoki, 'GET', `/quotes/${quote.body.id}`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/documents/${doc.body.id}`)).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/tasks/${task.body.id}`)).status, 200);
  assert.equal((await api(USER.aoki, 'PATCH', `/documents/${doc.body.id}`, { version: 2, title: 'NoWrite' })).status, 404);

  assert.equal((await api(USER.director, 'PATCH', `/sharing-rules/${rule.body.id}`, { accessLevel: 'write' })).status, 200);
  assert.equal((await api(USER.aoki, 'PATCH', `/documents/${doc.body.id}`, { version: 2, title: 'WriteViaRule' })).status, 200);

  assert.equal((await api(USER.director, 'PATCH', `/sharing-rules/${rule.body.id}`, { enabled: false })).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/quotes/${quote.body.id}`)).status, 404);
});

test('xlsx export endpoint returns 200 for director', async () => {
  const xlsxRes = await api(USER.director, 'GET', '/export/xlsx?entity=deals');
  assert.equal(xlsxRes.status, 200);
});
