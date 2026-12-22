import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { randomUUID } from 'node:crypto';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { createSession } from '../src/request-auth.ts';
import { insertAppUser } from './helpers/db.ts';
import { cookieHeader } from './helpers/http.ts';

const DB = 'rock_mvp_test_providers';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
const keys = ['ROCK_AUTH_MODE', 'ROCK_OIDC_ISSUER', 'ROCK_OIDC_CLIENT_ID', 'ROCK_SAML_ENTRY_POINT', 'ROCK_SAML_IDP_ISSUER', 'ROCK_SAML_IDP_CERT'] as const;
const saved: Record<string, string | undefined> = {};
before(async () => {
  for (const k of keys) saved[k] = process.env[k];
  await setup(DB, true); db = openDb(DB); app = createApp(db);
});
after(async () => {
  for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  await db.close();
});

test('/auth/providers is public and reflects the configured login mode and providers', async () => {
  delete process.env.ROCK_AUTH_MODE; delete process.env.ROCK_OIDC_ISSUER; delete process.env.ROCK_OIDC_CLIENT_ID;
  delete process.env.ROCK_SAML_ENTRY_POINT; delete process.env.ROCK_SAML_IDP_ISSUER; delete process.env.ROCK_SAML_IDP_CERT;
  let res = await app.request('/api/auth/providers');
  assert.equal(res.status, 200); assert.deepEqual(await res.json(), { mode: 'dev', oidc: false, saml: false });
  // SSO with no provider configured: no x-rock-user fallback, both buttons hidden by the response.
  process.env.ROCK_AUTH_MODE = 'sso';
  res = await app.request('/api/auth/providers');
  assert.deepEqual(await res.json(), { mode: 'sso', oidc: false, saml: false });
  let users = await app.request('/api/users', { headers: { 'x-rock-user': '00000000-0000-4000-8000-000300000004' } });
  assert.equal(users.status, 401);
  // OIDC only
  process.env.ROCK_OIDC_ISSUER = 'https://idp.example.test/tenant'; process.env.ROCK_OIDC_CLIENT_ID = 'rock-client';
  res = await app.request('/api/auth/providers'); assert.deepEqual(await res.json(), { mode: 'sso', oidc: true, saml: false });
  // OIDC + SAML
  process.env.ROCK_SAML_ENTRY_POINT = 'https://idp.example.test/saml/sso'; process.env.ROCK_SAML_IDP_ISSUER = 'https://idp.example.test';
  process.env.ROCK_SAML_IDP_CERT = '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----';
  res = await app.request('/api/auth/providers'); assert.deepEqual(await res.json(), { mode: 'sso', oidc: true, saml: true });
  // Incomplete OIDC configuration is not advertised as available.
  delete process.env.ROCK_OIDC_CLIENT_ID;
  res = await app.request('/api/auth/providers'); assert.deepEqual(await res.json(), { mode: 'sso', oidc: false, saml: true });
});

test('an SSO session only sees active users of its own tenant in /api/users', async () => {
  process.env.ROCK_AUTH_MODE = 'sso';
  process.env.ROCK_TENANT_ID = '00000000-0000-4000-8000-000100000001';
  const tenantB = randomUUID();
  const roleB = randomUUID();
  await db.write(async (q) => {
    await q('insert into rock.tenant (id, name) values ($1, $2)', [tenantB, 'Other Tenant']);
    await q('insert into rock.sales_role (id, tenant_id, parent_id, name, is_admin, sort) values ($1, $2, null, $3, false, 1)', [roleB, tenantB, 'Other Rep']);
  });
  const otherId = await insertAppUser(db, { tenantId: tenantB, roleName: 'Other Rep', email: 'other-tenant@example.test', name: '他テナント担当者', active: true });
  await insertAppUser(db, { tenantId: tenantB, roleName: 'Other Rep', email: 'other-inactive@example.test', name: '他テナント無効', active: false });
  const session = await db.write((q) => createSession(q, { tenantId: '00000000-0000-4000-8000-000100000001', userId: USER.aoki, authMethod: 'oidc', provider: 'oidc' }));
  const res = await app.request('/api/users', { headers: { cookie: cookieHeader(session.token) } });
  assert.equal(res.status, 200);
  const users = await res.json() as { id: string; name: string }[];
  assert.equal(users.length, 9);
  assert.ok(users.every((u) => u.id !== otherId));
  assert.ok(!users.some((u) => u.name === '他テナント担当者' || u.name === '他テナント無効'));
  // Unauthenticated requests remain refused in SSO mode.
  assert.equal((await app.request('/api/users')).status, 401);
});
