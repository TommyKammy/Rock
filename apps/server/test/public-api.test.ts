import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { sha256Hex } from '../src/request-auth.ts';

const DB = 'rock_mvp_test_public_api';
process.env.ROCK_DB = DB;
process.env.ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN = '10';
process.env.ROCK_DATA_MODE = 'synthetic-only';
process.env.ROCK_SYNTHETIC_ONLY_APPROVER = 'test-po';
process.env.ROCK_SYNTHETIC_ONLY_PURPOSE = 'public-api-test';
process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT = '2099-01-01T00:00:00Z';
process.env.ROCK_MCP_ENABLED = 'true';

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

async function issueToken(userId: string, scopes: string[]): Promise<string> {
  const raw = `rock_pat_${TENANT}.${randomBytes(32).toString('base64url')}`;
  await runWithTenant(TENANT, () => db.write((q) => q(
    `insert into rock.api_token (tenant_id, user_id, name, token_hash, token_prefix, scopes, expires_at, created_by)
     values ($1, $2, 'test-token', $3, $4, $5::jsonb, now() + interval '7 days', $6)`,
    [TENANT, userId, sha256Hex(raw), raw.slice(-8), JSON.stringify(scopes), USER.director],
  )));
  return raw;
}

test('OpenAPI 3.1 JSON and self-hosted docs load without auth and satisfy strict CSP', async () => {
  const spec = await app.request('/api/v1/openapi.json');
  assert.equal(spec.status, 200);
  const doc = await spec.json() as any;
  assert.equal(doc.openapi, '3.1.0');
  assert.ok(doc.paths['/deals']);

  const docs = await app.request('/api/v1/docs');
  assert.equal(docs.status, 200);
  assert.ok((docs.headers.get('content-type') ?? '').includes('text/html'));
  const html = await docs.text();
  assert.ok(html.includes('<script type="module" src="/api/v1/docs/app.js"></script>'));
  assert.equal(html.includes('cdn.jsdelivr.net'), false);
  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1);
  assert.match(scriptTags[0][1], /\bsrc="\/api\/v1\/docs\/app\.js"/);
  assert.equal(scriptTags[0][2].trim(), '');

  const docsJs = await app.request('/api/v1/docs/app.js');
  assert.equal(docsJs.status, 200);
  assert.ok((docsJs.headers.get('content-type') ?? '').includes('javascript'));
  assert.equal(docsJs.headers.get('x-content-type-options'), 'nosniff');
  const jsBody = await docsJs.text();
  assert.ok(jsBody.includes('/api/v1/openapi.json'));
  assert.equal(jsBody.includes('innerHTML'), false);
  assert.equal(jsBody.includes('eval('), false);
  assert.equal(jsBody.includes('cdn.jsdelivr.net'), false);

  // Exact bypass check: other paths ending in /docs must still require bearer auth.
  assert.equal((await app.request('/api/v1/deals/docs')).status, 401);
});

test('Public API v1 enforces bearer auth, scopes, Idempotency-Key replay/conflict, and rate limiting', async () => {
  assert.equal((await app.request('/api/v1/deals')).status, 401);

  const readOnly = await issueToken(USER.east, ['api:read']);
  const mcpOnly = await issueToken(USER.east, ['mcp:read']);
  const rw = await issueToken(USER.east, ['api:read', 'api:write']);

  // MCP-only token must be rejected on Public API v1.
  assert.equal((await app.request('/api/v1/deals', { headers: { authorization: `Bearer ${mcpOnly}` } })).status, 403);

  const list = await app.request('/api/v1/deals', { headers: { authorization: `Bearer ${readOnly}` } });
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(await list.json()));

  // Read-only token denied on POST.
  const deniedWrite = await app.request('/api/v1/deals', {
    method: 'POST',
    headers: { authorization: `Bearer ${readOnly}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Should fail' }),
  });
  assert.equal(deniedWrite.status, 403);

  // Write token creates account with Idempotency-Key -> replay returns exact same response; conflict -> 409.
  const payload = { name: 'API Created Corp', industry: 'IT' };
  const c1 = await app.request('/api/v1/accounts', {
    method: 'POST',
    headers: { authorization: `Bearer ${rw}`, 'content-type': 'application/json', 'idempotency-key': 'idem-key-1' },
    body: JSON.stringify(payload),
  });
  assert.equal(c1.status, 201);
  const b1 = await c1.json() as any;

  const c2 = await app.request('/api/v1/accounts', {
    method: 'POST',
    headers: { authorization: `Bearer ${rw}`, 'content-type': 'application/json', 'idempotency-key': 'idem-key-1' },
    body: JSON.stringify(payload),
  });
  assert.equal(c2.status, 201);
  const b2 = await c2.json() as any;
  assert.equal(b2.id, b1.id);

  const conflict = await app.request('/api/v1/accounts', {
    method: 'POST',
    headers: { authorization: `Bearer ${rw}`, 'content-type': 'application/json', 'idempotency-key': 'idem-key-1' },
    body: JSON.stringify({ name: 'Different Name' }),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json() as any).code, 'IDEMPOTENCY_KEY_CONFLICT');

  // Expired idempotency key can be reused cleanly.
  await runWithTenant(TENANT, () => db.write((q) => q(
    "update rock.api_idempotency_key set expires_at = now() - interval '1 minute' where tenant_id = $1",
    [TENANT],
  )));
  const reused = await app.request('/api/v1/accounts', {
    method: 'POST',
    headers: { authorization: `Bearer ${rw}`, 'content-type': 'application/json', 'idempotency-key': 'idem-key-1' },
    body: JSON.stringify({ name: 'API Reused After Expiry', industry: 'IT' }),
  });
  assert.equal(reused.status, 201);

  // Rate limit kicks in after configured per-minute limit (10).
  let hit429 = false;
  for (let i = 0; i < 12; i += 1) {
    const r = await app.request('/api/v1/deals', { headers: { authorization: `Bearer ${rw}` } });
    if (r.status === 429) { hit429 = true; break; }
  }
  assert.equal(hit429, true, 'expected 429 RATE_LIMIT_EXCEEDED');

  // Replaying a cached Idempotency-Key response must recheck live field permissions (demoted manager loses management_note).
  const mgrToken = await issueToken(USER.east, ['api:read', 'api:write']);
  const dealPayload = { accountId: b1.id, name: 'Replay Authz Deal', stage: 'contact', amount: 100000, closeDate: '2027-09-01', managementNote: 'secret manager memo' };
  const d1 = await app.request('/api/v1/deals', {
    method: 'POST',
    headers: { authorization: `Bearer ${mgrToken}`, 'content-type': 'application/json', 'idempotency-key': 'idem-deal-demote-1' },
    body: JSON.stringify(dealPayload),
  });
  assert.equal(d1.status, 201);
  const dj1 = await d1.json() as any;
  assert.equal(dj1.management_note, 'secret manager memo');

  const origRoleId = (await runWithTenant(TENANT, () => db.read((q) => q('select role_id from rock.app_user where id = $1 and tenant_id = $2', [USER.east, TENANT])))).rows[0].role_id;
  const repRoleId = (await runWithTenant(TENANT, () => db.read((q) => q('select role_id from rock.app_user where id = $1 and tenant_id = $2', [USER.aoki, TENANT])))).rows[0].role_id;
  await runWithTenant(TENANT, () => db.write((q) => q('update rock.app_user set role_id = $1 where id = $2 and tenant_id = $3', [repRoleId, USER.east, TENANT])));
  try {
    const d2 = await app.request('/api/v1/deals', {
      method: 'POST',
      headers: { authorization: `Bearer ${mgrToken}`, 'content-type': 'application/json', 'idempotency-key': 'idem-deal-demote-1' },
      body: JSON.stringify(dealPayload),
    });
    assert.equal(d2.status, 201);
    const dj2 = await d2.json() as any;
    assert.equal(dj2.id, dj1.id);
    assert.equal('management_note' in dj2, false);
  } finally {
    await runWithTenant(TENANT, () => db.write((q) => q('update rock.app_user set role_id = $1 where id = $2 and tenant_id = $3', [origRoleId, USER.east, TENANT])));
  }

  // Step 0 (P1-6): Public API v1 is decoupled from ROCK_MCP_ENABLED, and gated by ROCK_PUBLIC_API_ENABLED.
  process.env.ROCK_MCP_ENABLED = 'false';
  try {
    assert.equal((await app.request('/api/v1/deals', { headers: { authorization: `Bearer ${readOnly}` } })).status, 200);
  } finally {
    process.env.ROCK_MCP_ENABLED = 'true';
  }
  process.env.ROCK_PUBLIC_API_ENABLED = 'false';
  try {
    assert.equal((await app.request('/api/v1/deals', { headers: { authorization: `Bearer ${readOnly}` } })).status, 403);
  } finally {
    delete process.env.ROCK_PUBLIC_API_ENABLED;
  }
});
