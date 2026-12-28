import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { sha256Hex } from '../src/request-auth.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_token_audit';
process.env.ROCK_DB = DB;
process.env.ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN = '100';
enableSyntheticTestPolicy({ mcp: true });

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  await db.close();
});

async function ui(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* CSV */ }
  return { status: res.status, body: json, text, headers: res.headers };
}

async function bearer(token: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('Issue #37: API token operations carry authMethod=api_token and tokenId without secrets across all writable Public API routes, MCP, and denials; UI operations are distinguishable', async () => {
  // Admin issues a token on behalf of USER.east with all scopes.
  const issued = await ui(USER.director, 'POST', '/tokens', {
    name: 'Audit Trace Token',
    userId: USER.east,
    expiresInDays: 30,
    scopes: ['mcp:read', 'api:read', 'api:write'],
  });
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  const tokenId = String(issued.body.id);
  const rawToken = String(issued.body.token);
  const tokenHash = sha256Hex(rawToken);
  const tokenPrefix = String(issued.body.token_prefix);

  // 1. UI operation by USER.east (authMethod = 'dev').
  const uiAcc = await ui(USER.east, 'POST', '/accounts', { name: 'UI Account', industry: 'IT' });
  assert.equal(uiAcc.status, 201, JSON.stringify(uiAcc.body));

  // 2. All 5 writable Public API v1 endpoints via Bearer token (authMethod = 'api_token').
  const apiAcc = await bearer(rawToken, 'POST', '/v1/accounts', { name: 'API Account', industry: 'IT' });
  assert.equal(apiAcc.status, 201, JSON.stringify(apiAcc.body));

  const apiDeal = await bearer(rawToken, 'POST', '/v1/deals', {
    accountId: apiAcc.body.id,
    name: 'API Deal',
    stage: 'contact',
    amount: 100_000,
    closeDate: '2027-09-01',
  });
  assert.equal(apiDeal.status, 201, JSON.stringify(apiDeal.body));

  const apiPatch = await bearer(rawToken, 'PATCH', `/v1/deals/${apiDeal.body.id}`, {
    version: apiDeal.body.version,
    nextStep: 'Updated via token',
  });
  assert.equal(apiPatch.status, 200, JSON.stringify(apiPatch.body));

  const apiContact = await bearer(rawToken, 'POST', '/v1/contacts', {
    accountId: apiAcc.body.id,
    name: 'API Contact',
  });
  assert.equal(apiContact.status, 201, JSON.stringify(apiContact.body));

  const apiTask = await bearer(rawToken, 'POST', '/v1/tasks', {
    title: 'API Task',
    kind: 'todo',
    dealId: apiDeal.body.id,
  });
  assert.equal(apiTask.status, 201, JSON.stringify(apiTask.body));

  // 3. MCP call via the same token.
  const mcpRes = await bearer(rawToken, 'POST', '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'get_current_user', arguments: {} },
  });
  assert.equal(mcpRes.status, 200, JSON.stringify(mcpRes.body));
  assert.ok(mcpRes.body.result);

  // 4. Denied operation via read-only token must also record authMethod='api_token' + tokenId.
  const roIssued = await ui(USER.director, 'POST', '/tokens', {
    name: 'RO Token',
    userId: USER.east,
    expiresInDays: 7,
    scopes: ['api:read'],
  });
  assert.equal(roIssued.status, 201);
  const roId = String(roIssued.body.id);
  const roRaw = String(roIssued.body.token);
  const deniedWrite = await bearer(roRaw, 'POST', '/v1/accounts', { name: 'Should Deny' });
  assert.equal(deniedWrite.status, 403);

  // Verify audit logs distinguish UI ('dev') vs API token ('api_token').
  const devAudits = await ui(USER.director, 'GET', `/audit?action=account.create&authMethod=dev&objectId=${uiAcc.body.id}`);
  assert.equal(devAudits.status, 200);
  assert.equal(devAudits.body.length, 1);
  assert.equal(devAudits.body[0].auth_method, 'dev');
  assert.equal(devAudits.body[0].token_id, null);

  const tokenAudits = await ui(USER.director, 'GET', `/audit?limit=200&tokenId=${tokenId}`);
  assert.equal(tokenAudits.status, 200);
  const actions = new Set(tokenAudits.body.map((r: any) => r.action));
  for (const expected of ['account.create', 'deal.create', 'deal.update', 'contact.create', 'task.create', 'mcp.tool_call']) {
    assert.ok(actions.has(expected), `missing ${expected} in token audits: ${[...actions].join(', ')}`);
  }
  const tokenJson = JSON.stringify(tokenAudits.body);
  assert.equal(tokenJson.includes(rawToken), false);
  assert.equal(tokenJson.includes(tokenHash), false);
  assert.equal(tokenJson.includes(tokenPrefix), false);

  // Verify denied audit carries api_token + tokenId.
  const roAudits = await ui(USER.director, 'GET', `/audit?limit=50&tokenId=${roId}&outcome=denied`);
  assert.equal(roAudits.status, 200);
  assert.ok(roAudits.body.length >= 1);
  assert.equal(roAudits.body[0].auth_method, 'api_token');
  assert.equal(roAudits.body[0].token_id, roId);

  // Verify CSV export includes auth_method/token_id and leaks no secrets.
  const csvRes = await ui(USER.director, 'GET', `/audit/export?tokenId=${tokenId}`);
  assert.equal(csvRes.status, 200);
  assert.ok((csvRes.headers.get('content-type') ?? '').includes('text/csv'));
  assert.ok(csvRes.text.includes('auth_method,token_id,token_name,token_owner_name,token_created_by_name'));
  assert.ok(csvRes.text.includes(tokenId));
  assert.equal(csvRes.text.includes(rawToken), false);
  assert.equal(csvRes.text.includes(tokenHash), false);
  assert.equal(csvRes.text.includes(tokenPrefix), false);

  // Verify admin can trace token metadata even after revocation, and owner receives notification without secrets.
  const revoked = await ui(USER.director, 'DELETE', `/tokens/${tokenId}`);
  assert.equal(revoked.status, 200);

  const meta = await ui(USER.director, 'GET', `/tokens/${tokenId}`);
  assert.equal(meta.status, 200);
  assert.equal(meta.body.id, tokenId);
  assert.equal(meta.body.user_id, USER.east);
  assert.equal(meta.body.created_by, USER.director);
  assert.deepEqual(meta.body.scopes, ['mcp:read', 'api:read', 'api:write']);
  assert.ok(meta.body.revoked_at);
  assert.equal(JSON.stringify(meta.body).includes(tokenHash), false);

  const traced = await ui(USER.director, 'GET', `/audit?limit=10&tokenId=${tokenId}`);
  assert.equal(traced.status, 200);
  assert.equal(traced.body[0].token_name, 'Audit Trace Token');
  assert.ok(traced.body[0].token_owner_name);
  assert.ok(traced.body[0].token_created_by_name);
  assert.ok(traced.body[0].token_revoked_at);
});

test('Issue #37: on-behalf token issuance notifies subject; subject can list and revoke own tokens immediately; non-admins cannot view or revoke others', async () => {
  const issued = await ui(USER.director, 'POST', '/tokens', {
    name: 'Aoki Self Revoke Token',
    userId: USER.aoki,
    expiresInDays: 14,
    scopes: ['mcp:read', 'api:read'],
  });
  assert.equal(issued.status, 201);
  const aokiTokenId = String(issued.body.id);
  const aokiRaw = String(issued.body.token);
  const aokiHash = sha256Hex(aokiRaw);
  const aokiPrefix = String(issued.body.token_prefix);

  // Notification delivered to USER.aoki with no secret leakage.
  const notifs = await ui(USER.aoki, 'GET', '/notifications');
  assert.equal(notifs.status, 200);
  const notice = notifs.body.items.find((n: any) => String(n.title).includes('APIトークン'));
  assert.ok(notice, 'expected on-behalf token issuance notification for aoki');
  const noticeText = JSON.stringify(notice);
  assert.equal(noticeText.includes(aokiRaw), false);
  assert.equal(noticeText.includes(aokiHash), false);
  assert.equal(noticeText.includes(aokiPrefix), false);

  // Other non-admin (USER.east) cannot list all tokens, cannot see aoki's token in /tokens/mine, and cannot revoke it.
  assert.equal((await ui(USER.east, 'GET', '/tokens')).status, 403);
  assert.equal((await ui(USER.east, 'DELETE', `/tokens/${aokiTokenId}`)).status, 403);
  const eastMine = await ui(USER.east, 'GET', '/tokens/mine');
  assert.equal(eastMine.status, 200);
  assert.equal(eastMine.body.items.some((t: any) => t.id === aokiTokenId), false);
  assert.equal((await ui(USER.east, 'DELETE', `/tokens/mine/${aokiTokenId}`)).status, 404);

  // Aoki can list own tokens (without hash/prefix) and revoke it; next Public API & MCP calls fail with 401.
  const aokiMine = await ui(USER.aoki, 'GET', '/tokens/mine');
  assert.equal(aokiMine.status, 200);
  const mineRow = aokiMine.body.items.find((t: any) => t.id === aokiTokenId);
  assert.ok(mineRow);
  assert.equal(mineRow.active, true);
  assert.equal(Object.hasOwn(mineRow, 'token_hash'), false);
  assert.equal(Object.hasOwn(mineRow, 'token_prefix'), false);

  assert.equal((await bearer(aokiRaw, 'GET', '/v1/deals')).status, 200);

  const revokeSelf = await ui(USER.aoki, 'DELETE', `/tokens/mine/${aokiTokenId}`);
  assert.equal(revokeSelf.status, 200);
  assert.equal(revokeSelf.body.revoked, true);

  assert.equal((await bearer(aokiRaw, 'GET', '/v1/deals')).status, 401);
  assert.equal((await bearer(aokiRaw, 'POST', '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' })).status, 401);
});

test('Issue #37: audit sanitizer strips accidental token/hash/prefix fields', async () => {
  await runWithTenant(TENANT, () => db.read((q) => q('select 1')));
  const res = await ui(USER.director, 'GET', '/audit?limit=100');
  assert.equal(res.status, 200);
  for (const row of res.body) {
    const d = row.detail ?? {};
    for (const forbidden of ['token', 'rawToken', 'tokenHash', 'token_hash', 'tokenPrefix', 'token_prefix']) {
      assert.equal(Object.hasOwn(d, forbidden), false, `unexpected key ${forbidden} in audit detail`);
    }
  }
});

test('Issue #37: /tokens/mine prioritizes active tokens and supports activeOnly, limit, and offset pagination', async () => {
  // Create one older active token and two newer revoked tokens for USER.fujino.
  const older = await ui(USER.director, 'POST', '/tokens', {
    name: 'Fujino Older Active',
    userId: USER.fujino,
    expiresInDays: 30,
    scopes: ['api:read'],
  });
  assert.equal(older.status, 201);
  const olderId = String(older.body.id);

  const newer1 = await ui(USER.director, 'POST', '/tokens', {
    name: 'Fujino Newer Revoked 1',
    userId: USER.fujino,
    expiresInDays: 30,
    scopes: ['api:read'],
  });
  assert.equal(newer1.status, 201);
  assert.equal((await ui(USER.director, 'DELETE', `/tokens/${newer1.body.id}`)).status, 200);

  const newer2 = await ui(USER.director, 'POST', '/tokens', {
    name: 'Fujino Newer Revoked 2',
    userId: USER.fujino,
    expiresInDays: 30,
    scopes: ['api:read'],
  });
  assert.equal(newer2.status, 201);
  assert.equal((await ui(USER.director, 'DELETE', `/tokens/${newer2.body.id}`)).status, 200);

  // Older active token must come first even when newer revoked tokens exist.
  const firstPage = await ui(USER.fujino, 'GET', '/tokens/mine?limit=1&offset=0');
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.items.length, 1);
  assert.equal(firstPage.body.items[0].id, olderId);
  assert.equal(firstPage.body.total, 3);
  assert.equal(firstPage.body.hasMore, true);

  // Offset pagination walks through revoked tokens cleanly.
  const secondPage = await ui(USER.fujino, 'GET', '/tokens/mine?limit=1&offset=2');
  assert.equal(secondPage.status, 200);
  assert.equal(secondPage.body.items.length, 1);
  assert.equal(secondPage.body.items[0].active, false);
  assert.equal(secondPage.body.hasMore, false);

  // activeOnly=1 returns only the active token.
  const activeOnly = await ui(USER.fujino, 'GET', '/tokens/mine?activeOnly=1');
  assert.equal(activeOnly.status, 200);
  assert.equal(activeOnly.body.total, 1);
  assert.equal(activeOnly.body.items.length, 1);
  assert.equal(activeOnly.body.items[0].id, olderId);
  assert.equal(activeOnly.body.hasMore, false);
});
