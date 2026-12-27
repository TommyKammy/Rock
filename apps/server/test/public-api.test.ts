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
process.env.ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN = '5';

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

test('OpenAPI 3.1 JSON and Scalar docs load without auth', async () => {
  const spec = await app.request('/api/v1/openapi.json');
  assert.equal(spec.status, 200);
  const doc = await spec.json() as any;
  assert.equal(doc.openapi, '3.1.0');
  assert.ok(doc.paths['/deals']);

  const docs = await app.request('/api/v1/docs');
  assert.equal(docs.status, 200);
  assert.ok((docs.headers.get('content-type') ?? '').includes('text/html'));
});

test('Public API v1 enforces bearer auth, scopes, Idempotency-Key replay/conflict, and rate limiting', async () => {
  assert.equal((await app.request('/api/v1/deals')).status, 401);

  const readOnly = await issueToken(USER.east, ['api:read']);
  const rw = await issueToken(USER.east, ['api:read', 'api:write']);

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

  // Rate limit kicks in after configured per-minute limit (5).
  let hit429 = false;
  for (let i = 0; i < 6; i += 1) {
    const r = await app.request('/api/v1/deals', { headers: { authorization: `Bearer ${rw}` } });
    if (r.status === 429) { hit429 = true; break; }
  }
  assert.equal(hit429, true, 'expected 429 RATE_LIMIT_EXCEEDED');
});
