import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { countRows, insertAppUser, roleIdByName } from './helpers/db.ts';
import { cookieHeader, readJsonSafe, startServer, type RunningServer } from './helpers/http.ts';
import { createSession } from '../src/request-auth.ts';
import {
  MOCK_IDP_URL, createMockTenant, deleteMockTenant, mockApi, mockIdpReady, type MockTenant,
} from './helpers/mock-idp.ts';

const DB_NAME = 'rock_mvp_test_scim';
process.env.ROCK_DB = DB_NAME;
process.env.ROCK_AUTH_MODE = 'sso';
process.env.ROCK_TENANT_ID = TENANT;
process.env.ROCK_SESSION_TTL_SECONDS = '3600';

const SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const SCHEMA_PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const SCHEMA_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const SCHEMA_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const TOKEN_A = 'rock-scim-token-a-' + randomBytes(8).toString('hex');
const TOKEN_B = 'rock-scim-token-b-' + randomBytes(8).toString('hex');
const TENANT_B = randomUUID();

let db: ReturnType<typeof openDb>;
let rock: RunningServer;
let localUrl: string;
let adminRoleId: string;
let repRoleId: string;
let leafRoleId: string;
let westRoleId: string;
let mockTenant: MockTenant | undefined;

async function scim(method: string, path: string, body?: unknown, token: string | null = TOKEN_A, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { accept: 'application/scim+json', ...extraHeaders };
  if (token !== null) headers.authorization = 'Bearer ' + token;
  if (body !== undefined) headers['content-type'] = 'application/scim+json';
  const res = await fetch(localUrl + '/api/scim/v2' + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
  });
  const text = await res.text();
  let parsed: any = text;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

async function createScimUser(userName: string, extra: Record<string, unknown> = {}): Promise<any> {
  const res = await scim('POST', '/Users', {
    schemas: [SCHEMA_USER], userName, externalId: 'ext-' + userName, name: { givenName: 'Scim', familyName: 'User' },
    emails: [{ value: userName, type: 'work', primary: true }], active: true, title: 'Tester', ...extra,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

before(async () => {
  await mockIdpReady();
  await setup(DB_NAME, true);
  db = openDb(DB_NAME);
  rock = await startServer(createApp(db), '0.0.0.0');
  localUrl = 'http://127.0.0.1:' + rock.port;
  process.env.ROCK_PUBLIC_URL = localUrl;
  adminRoleId = await roleIdByName(db, '営業部長');
  repRoleId = await roleIdByName(db, '東日本担当');
  westRoleId = await roleIdByName(db, '西日本担当');
  leafRoleId = await roleIdByName(db, '西日本担当');
  process.env.ROCK_SCIM_TOKENS = JSON.stringify({ [TOKEN_A]: TENANT, [TOKEN_B]: TENANT_B });
  process.env.ROCK_SCIM_DEFAULT_ROLE_ID = repRoleId;

  // A second tenant for cross-tenant isolation checks.
  await db.write(async (q) => {
    await q('insert into rock.tenant (id, name) values ($1, $2)', [TENANT_B, 'SCIM Tenant B']);
    await q('insert into rock.sales_role (id, tenant_id, parent_id, name, is_admin, sort) values ($1, $2, null, $3, false, 1)', [randomUUID(), TENANT_B, 'Tenant B Rep']);
  });
  await insertAppUser(db, { tenantId: TENANT_B, roleName: 'Tenant B Rep', email: 'tenantb-user@example.test', name: 'Tenant B User', userName: 'tenantb-user@example.test', externalId: 'tenant-b-ext' });

  mockTenant = await createMockTenant('entra', 'rock-scim-conf');
  const target = await mockApi('POST', '/api/tenants/' + mockTenant.id + '/scim-targets', {
    name: 'rock-scim', baseUrl: 'http://host.docker.internal:' + rock.port + '/api/scim/v2', token: TOKEN_A, autoPush: false,
  });
  assert.equal(target.status, 200, target.text);
});

after(async () => {
  if (mockTenant) await deleteMockTenant(mockTenant.id).catch(() => {});
  await rock?.close();
  await db?.close();
});

test('mock-idp SCIM conformance passes for both Entra and Okta flavors against Rock', async () => {
  assert.ok(mockTenant);
  const targetId = 'rock-scim';
  for (const flavor of ['entra', 'okta']) {
    const res = await mockApi('POST', '/api/tenants/' + mockTenant.id + '/scim-targets/' + targetId + '/conformance', { flavor });
    assert.equal(res.status, 200, res.text);
    const failed = (res.body.checks ?? []).filter((c: any) => c.result !== 'pass');
    assert.equal(res.body.failed, 0, flavor + ' failed: ' + JSON.stringify(failed));
    assert.equal(res.body.warned, 0, flavor + ' warned: ' + JSON.stringify(failed));
    assert.equal(res.body.passed, 24, flavor + ' passed=' + res.body.passed);
  }
  assert.ok(await countRows(db, 'audit_event', "action = 'scim.user.create' and outcome = 'success'") >= 2);
  assert.ok(await countRows(db, 'outbox_event', "event_type = 'scim.user.created'") >= 2);
});

test('SCIM bearer auth, tenant isolation, create/list/filter, duplicates and audit/outbox', async () => {
  const noAuth = await scim('GET', '/Users', undefined, null);
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get('content-type') ?? '', /application\/scim\+json/);
  assert.equal(noAuth.body.schemas[0], SCHEMA_ERROR);
  assert.equal(noAuth.body.status, '401');
  assert.match(noAuth.headers.get('www-authenticate') ?? '', /Bearer/);
  assert.equal((await scim('GET', '/Users', undefined, 'wrong-token')).status, 401);

  const listB = await scim('GET', '/Users', undefined, TOKEN_B);
  assert.equal(listB.status, 200);
  assert.equal(listB.body.schemas[0], SCHEMA_LIST);
  assert.equal(listB.body.totalResults, 1);
  assert.equal(listB.body.Resources[0].userName, 'tenantb-user@example.test');

  const created = await scim('POST', '/Users', {
    schemas: [SCHEMA_USER], userName: 'scim-alice@example.test', externalId: 'ext-scim-alice',
    name: { givenName: 'Alice', familyName: 'Scim' }, emails: [{ value: 'scim-alice@example.test', type: 'work', primary: true }],
    active: true, title: 'Account Executive', tenantId: TENANT_B, tenant_id: TENANT_B,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.headers.get('content-type') ?? '', /application\/scim\+json/);
  assert.ok(created.headers.get('location')?.endsWith('/api/scim/v2/Users/' + created.body.id));
  assert.equal(created.body.schemas[0], SCHEMA_USER);
  assert.equal(created.body.userName, 'scim-alice@example.test');
  assert.equal(created.body.externalId, 'ext-scim-alice');
  assert.deepEqual(created.body.name, { formatted: 'Alice Scim', givenName: 'Alice', familyName: 'Scim' });
  assert.equal(created.body.displayName, 'Alice Scim');
  assert.equal(created.body.active, true);
  assert.equal(created.body.title, 'Account Executive');
  assert.deepEqual(created.body.emails, [{ value: 'scim-alice@example.test', type: 'work', primary: true }]);
  assert.equal(created.body.meta.resourceType, 'User');
  assert.equal(created.body.meta.location, localUrl + '/api/scim/v2/Users/' + created.body.id);

  const row = (await db.read((q) => q('select u.*, r.is_admin from rock.app_user u join rock.sales_role r on r.id = u.role_id where u.id = $1', [created.body.id]))).rows[0];
  assert.equal(row.tenant_id, TENANT);
  assert.equal(row.role_id, repRoleId);
  assert.equal(row.is_admin, false);
  assert.equal(row.email, 'scim-alice@example.test');
  assert.equal(row.external_id, 'ext-scim-alice');
  assert.equal(row.user_name, 'scim-alice@example.test');
  assert.equal(row.title, 'Account Executive');
  assert.equal(row.active, true);

  // Cross-tenant resource IDs are 404, and the body tenantId was ignored.
  assert.equal((await scim('GET', '/Users/' + created.body.id, undefined, TOKEN_B)).status, 404);
  assert.equal((await scim('PATCH', '/Users/' + created.body.id, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'replace', path: 'active', value: false }] }, TOKEN_B)).status, 404);
  assert.equal((await scim('DELETE', '/Users/' + created.body.id, undefined, TOKEN_B)).status, 404);
  assert.equal((await scim('GET', '/Users/' + created.body.id)).status, 200);

  // Duplicate userName (case-insensitive), externalId and email are 409 SCIM errors.
  const dupName = await scim('POST', '/Users', { schemas: [SCHEMA_USER], userName: 'SCIM-ALICE@EXAMPLE.TEST' });
  assert.equal(dupName.status, 409);
  assert.equal(dupName.body.schemas[0], SCHEMA_ERROR);
  assert.equal(dupName.body.status, '409');
  const dupExt = await scim('POST', '/Users', { schemas: [SCHEMA_USER], userName: 'other@example.test', externalId: 'ext-scim-alice' });
  assert.equal(dupExt.status, 409);
  const dupEmail = await scim('POST', '/Users', { schemas: [SCHEMA_USER], userName: 'other2@example.test', emails: [{ value: 'scim-alice@example.test', type: 'work', primary: true }] });
  assert.equal(dupEmail.status, 409);

  const filterName = await scim('GET', '/Users?filter=' + encodeURIComponent('userName eq "SCIM-ALICE@EXAMPLE.TEST"'));
  assert.equal(filterName.status, 200);
  assert.equal(filterName.body.totalResults, 1);
  assert.equal(filterName.body.Resources[0].id, created.body.id);
  const filterExt = await scim('GET', '/Users?filter=' + encodeURIComponent('externalId eq "ext-scim-alice"'));
  assert.equal(filterExt.body.totalResults, 1);
  const noMatch = await scim('GET', '/Users?filter=' + encodeURIComponent('userName eq "nobody@example.test"'));
  assert.equal(noMatch.status, 200);
  assert.equal(noMatch.body.totalResults, 0);
  assert.equal(noMatch.body.schemas[0], SCHEMA_LIST);
  const page = await scim('GET', '/Users?startIndex=1&count=1');
  assert.equal(page.status, 200);
  assert.ok(page.body.Resources.length <= 1);
  assert.equal(page.body.itemsPerPage, page.body.Resources.length);

  assert.equal(await countRows(db, 'audit_event', "action = 'scim.user.create' and object_id = $1 and outcome = 'success'", [created.body.id]), 1);
  assert.equal(await countRows(db, 'outbox_event', "event_type = 'scim.user.created' and aggregate_id = $1", [created.body.id]), 1);
  const auditText = (await db.read((q) => q("select coalesce(string_agg(detail::text, ' '), '') as t from rock.audit_event where action like 'scim.%'"))).rows[0].t as string;
  assert.ok(!auditText.includes(TOKEN_A) && !auditText.includes(TOKEN_B), 'audit details must never contain bearer tokens');
});

test('SCIM single-token environment alternative (ROCK_SCIM_TOKEN + ROCK_SCIM_TENANT_ID) works', async () => {
  const savedTokens = process.env.ROCK_SCIM_TOKENS;
  const savedToken = process.env.ROCK_SCIM_TOKEN;
  const savedTenant = process.env.ROCK_SCIM_TENANT_ID;
  const single = 'rock-scim-single-' + randomBytes(8).toString('hex');
  delete process.env.ROCK_SCIM_TOKENS;
  process.env.ROCK_SCIM_TOKEN = single;
  process.env.ROCK_SCIM_TENANT_ID = TENANT;
  try {
    const ok = await scim('GET', '/Users', undefined, single);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.schemas[0], SCHEMA_LIST);
    assert.equal((await scim('GET', '/Users', undefined, TOKEN_A)).status, 401);
  } finally {
    process.env.ROCK_SCIM_TOKENS = savedTokens;
    if (savedToken === undefined) delete process.env.ROCK_SCIM_TOKEN; else process.env.ROCK_SCIM_TOKEN = savedToken;
    if (savedTenant === undefined) delete process.env.ROCK_SCIM_TENANT_ID; else process.env.ROCK_SCIM_TENANT_ID = savedTenant;
  }
});

test('SCIM PATCH dialects, PUT replacement, logical DELETE, and immediate session revocation', async () => {
  const user = await createScimUser('scim-bob@example.test', { externalId: 'ext-scim-bob', name: { givenName: 'Bob', familyName: 'Tester' } });
  const id = user.id;
  const rawSession = randomBytes(32).toString('base64url');
  await db.write((q) => q(
    "insert into rock.user_session (tenant_id, user_id, token_hash, auth_method, provider, expires_at) values ($1, $2, $3, 'oidc', 'test', now() + interval '1 hour')",
    [TENANT, id, createHash('sha256').update(rawSession).digest('hex')],
  ));
  assert.equal((await fetch(localUrl + '/api/me', { headers: { cookie: cookieHeader(rawSession) } })).status, 200);

  // Entra dialect: Title Case ops, string booleans, nested name/emails paths, enterprise extension ignored.
  const entraPatch = await scim('PATCH', '/Users/' + id, {
    schemas: [SCHEMA_PATCH], Operations: [
      { op: 'Replace', path: 'displayName', value: 'Bob Updated' },
      { op: 'Replace', path: 'name.givenName', value: 'Robert' },
      { op: 'Replace', path: 'name.familyName', value: 'Tester' },
      { op: 'Replace', path: 'active', value: 'True' },
      { op: 'Replace', path: 'emails[type eq "work"].value', value: 'robert@example.test' },
      { op: 'Replace', path: 'title', value: 'Senior Tester' },
      { op: 'Replace', path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department', value: 'QA' },
    ],
  });
  assert.equal(entraPatch.status, 200, JSON.stringify(entraPatch.body));
  assert.deepEqual(entraPatch.body.name, { formatted: 'Robert Tester', givenName: 'Robert', familyName: 'Tester' });
  assert.equal(entraPatch.body.displayName, 'Robert Tester');
  assert.equal(entraPatch.body.active, true);
  assert.equal(entraPatch.body.title, 'Senior Tester');
  assert.equal(entraPatch.body.emails[0].value, 'robert@example.test');
  assert.equal((await fetch(localUrl + '/api/me', { headers: { cookie: cookieHeader(rawSession) } })).status, 200);

  // Okta dialect: path-less replace with an object; active=false revokes sessions in the same transaction.
  const oktaDeactivate = await scim('PATCH', '/Users/' + id, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'replace', value: { active: false } }] });
  assert.equal(oktaDeactivate.status, 200, JSON.stringify(oktaDeactivate.body));
  assert.equal(oktaDeactivate.body.active, false);
  const session = (await db.read((q) => q('select revoked_at from rock.user_session where user_id = $1 order by created_at desc limit 1', [id]))).rows[0];
  assert.ok(session.revoked_at, 'deactivation must revoke existing sessions in the same transaction');
  assert.equal((await fetch(localUrl + '/api/me', { headers: { cookie: cookieHeader(rawSession) } })).status, 401);
  const audit = (await db.read((q) => q("select detail from rock.audit_event where action = 'scim.user.update' and object_id = $1 order by id desc limit 1", [id]))).rows[0];
  assert.equal(audit.detail.sessionsRevoked, true);

  // Entra string "False" also deactivates; reactivation does not resurrect revoked sessions.
  const reactivate = await scim('PATCH', '/Users/' + id, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Replace', path: 'active', value: true }] });
  assert.equal(reactivate.status, 200);
  assert.equal(reactivate.body.active, true);
  const deactivateString = await scim('PATCH', '/Users/' + id, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Replace', path: 'active', value: 'False' }] });
  assert.equal(deactivateString.status, 200);
  assert.equal(deactivateString.body.active, false);
  assert.equal((await fetch(localUrl + '/api/me', { headers: { cookie: cookieHeader(rawSession) } })).status, 401);

  // Okta PUT full replacement.
  const put = await scim('PUT', '/Users/' + id, {
    schemas: [SCHEMA_USER], id, userName: 'scim-bob@example.test', externalId: 'ext-scim-bob-2',
    name: { givenName: 'Bobby', familyName: 'Tables' }, emails: [{ value: 'bobby@example.test', type: 'work', primary: true }],
    active: true, title: 'Lead Tester',
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.externalId, 'ext-scim-bob-2');
  assert.equal(put.body.name.givenName, 'Bobby');
  assert.equal(put.body.name.familyName, 'Tables');
  assert.equal(put.body.emails[0].value, 'bobby@example.test');
  assert.equal(put.body.active, true);
  assert.equal(put.body.title, 'Lead Tester');

  // DELETE is a logical tombstone: row remains inactive, SCIM GET becomes 404, sessions stay revoked.
  const del = await scim('DELETE', '/Users/' + id);
  assert.equal(del.status, 204);
  assert.equal((await scim('GET', '/Users/' + id)).status, 404);
  const tomb = (await db.read((q) => q('select active, user_name, external_id from rock.app_user where id = $1', [id]))).rows[0];
  assert.deepEqual(tomb, { active: false, user_name: null, external_id: null });
  assert.equal(await countRows(db, 'audit_event', "action = 'scim.user.delete' and object_id = $1 and outcome = 'success'", [id]), 1);
  assert.equal(await countRows(db, 'outbox_event', "event_type = 'scim.user.deleted' and aggregate_id = $1", [id]), 1);
});

test('SCIM refuses admin deactivation and never grants admin through the default role', async () => {
  const user = await createScimUser('scim-admin-target@example.test');
  const id = user.id;
  assert.equal((await db.read((q) => q('select is_admin from rock.sales_role where id = $1', [repRoleId]))).rows[0].is_admin, false);
  await db.write((q) => q('update rock.app_user set role_id = $1 where id = $2', [adminRoleId, id]));
  const rawSession = randomBytes(32).toString('base64url');
  await db.write((q) => q(
    "insert into rock.user_session (tenant_id, user_id, token_hash, auth_method, provider, expires_at) values ($1, $2, $3, 'oidc', 'test', now() + interval '1 hour')",
    [TENANT, id, createHash('sha256').update(rawSession).digest('hex')],
  ));
  const patch = await scim('PATCH', '/Users/' + id, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Replace', path: 'active', value: 'False' }] });
  assert.equal(patch.status, 403);
  assert.equal(patch.body.schemas[0], SCHEMA_ERROR);
  const del = await scim('DELETE', '/Users/' + id);
  assert.equal(del.status, 403);
  const put = await scim('PUT', '/Users/' + id, { schemas: [SCHEMA_USER], userName: 'scim-admin-target@example.test', active: false });
  assert.equal(put.status, 403);
  const row = (await db.read((q) => q('select active, user_name from rock.app_user where id = $1', [id]))).rows[0];
  assert.deepEqual(row, { active: true, user_name: 'scim-admin-target@example.test' });
  assert.equal((await fetch(localUrl + '/api/me', { headers: { cookie: cookieHeader(rawSession) } })).status, 200);
  assert.ok(await countRows(db, 'audit_event', "action in ('scim.user.update','scim.user.delete') and outcome = 'denied' and object_id = $1", [id]) >= 2);

  // Default role fallback: lowest non-admin leaf role, never admin.
  const saved = process.env.ROCK_SCIM_DEFAULT_ROLE_ID;
  delete process.env.ROCK_SCIM_DEFAULT_ROLE_ID;
  try {
    const fallback = await createScimUser('scim-default-role@example.test');
    const role = (await db.read((q) => q('select r.id, r.is_admin, r.name from rock.app_user u join rock.sales_role r on r.id = u.role_id where u.id = $1', [fallback.id]))).rows[0];
    assert.equal(role.is_admin, false);
    assert.equal(role.id, leafRoleId);
    assert.equal(role.name, '西日本担当');
  } finally {
    process.env.ROCK_SCIM_DEFAULT_ROLE_ID = saved;
  }
  // An admin role configured as the SCIM default is rejected (fail closed).
  process.env.ROCK_SCIM_DEFAULT_ROLE_ID = adminRoleId;
  try {
    const bad = await scim('POST', '/Users', { schemas: [SCHEMA_USER], userName: 'scim-should-not-exist@example.test' });
    assert.equal(bad.status, 503);
    assert.equal(await countRows(db, 'app_user', 'user_name = $1', ['scim-should-not-exist@example.test']), 0);
  } finally {
    process.env.ROCK_SCIM_DEFAULT_ROLE_ID = repRoleId;
  }
});

test('SCIM Groups: CRUD, role linking only for non-admin role names, member validation, and membership ledger isolation', async () => {
  const g1 = await createScimUser('scim-group-u1@example.test');
  const g2 = await createScimUser('scim-group-u2@example.test');
  const beforeRoles = (await db.read((q) => q('select id, role_id from rock.app_user where id = any($1::uuid[]) order by id', [[g1.id, g2.id]]))).rows;

  const created = await scim('POST', '/Groups', { schemas: [SCHEMA_GROUP], displayName: '東日本担当', externalId: 'grp-east', members: [{ value: g1.id }] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.schemas[0], SCHEMA_GROUP);
  assert.equal(created.body.displayName, '東日本担当');
  assert.equal(created.body.externalId, 'grp-east');
  assert.deepEqual(created.body.members.map((m: any) => m.value), [g1.id]);
  assert.equal(created.body.members[0].display, 'scim-group-u1@example.test');
  assert.equal(created.body.meta.resourceType, 'Group');
  const groupId = created.body.id;
  const groupRow = (await db.read((q) => q('select * from rock.scim_group where id = $1', [groupId]))).rows[0];
  assert.equal(groupRow.role_id, repRoleId);
  assert.equal(await countRows(db, 'scim_group_member', 'group_id = $1', [groupId]), 1);
  assert.equal(await countRows(db, 'audit_event', "action = 'scim.group.create' and object_id = $1 and outcome = 'success'", [groupId]), 1);
  assert.equal(await countRows(db, 'outbox_event', "event_type = 'scim.group.created' and aggregate_id = $1", [groupId]), 1);

  // Admin role name is never linked.
  const adminNamed = await scim('POST', '/Groups', { schemas: [SCHEMA_GROUP], displayName: '営業部長' });
  assert.equal(adminNamed.status, 201, JSON.stringify(adminNamed.body));
  assert.equal((await db.read((q) => q('select role_id from rock.scim_group where id = $1', [adminNamed.body.id]))).rows[0].role_id, null);

  // A non-admin role can be linked to only one group.
  const conflict = await scim('POST', '/Groups', { schemas: [SCHEMA_GROUP], displayName: '東日本担当' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.schemas[0], SCHEMA_ERROR);

  // Unknown members are 400 and create no group.
  const unknownId = randomUUID();
  const badCreate = await scim('POST', '/Groups', { schemas: [SCHEMA_GROUP], displayName: 'Unknown Members', members: [{ value: unknownId }] });
  assert.equal(badCreate.status, 400);
  assert.equal(await countRows(db, 'scim_group', 'display_name = $1', ['Unknown Members']), 0);

  // Entra dialect: add/remove members with value arrays.
  const addEntra = await scim('PATCH', '/Groups/' + groupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Add', path: 'members', value: [{ value: g2.id }] }] });
  assert.equal(addEntra.status, 200, JSON.stringify(addEntra.body));
  assert.deepEqual(addEntra.body.members.map((m: any) => m.value).sort(), [g1.id, g2.id].sort());
  const badAdd = await scim('PATCH', '/Groups/' + groupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Add', path: 'members', value: [{ value: unknownId }] }] });
  assert.equal(badAdd.status, 400);
  assert.equal(await countRows(db, 'scim_group_member', 'group_id = $1', [groupId]), 2);
  const removeEntra = await scim('PATCH', '/Groups/' + groupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Remove', path: 'members', value: [{ value: g1.id }] }] });
  assert.equal(removeEntra.status, 200, JSON.stringify(removeEntra.body));
  assert.deepEqual(removeEntra.body.members.map((m: any) => m.value), [g2.id]);

  // Okta dialect: add array, then remove with a filter path.
  const addOkta = await scim('PATCH', '/Groups/' + groupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'add', path: 'members', value: [{ value: g1.id }] }] });
  assert.equal(addOkta.status, 200);
  assert.equal(addOkta.body.members.length, 2);
  const removeOkta = await scim('PATCH', '/Groups/' + groupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'remove', path: 'members[value eq "' + g1.id + '"]' }] });
  assert.equal(removeOkta.status, 200, JSON.stringify(removeOkta.body));
  assert.deepEqual(removeOkta.body.members.map((m: any) => m.value), [g2.id]);

  // PUT replaces displayName, role link and members.
  const put = await scim('PUT', '/Groups/' + groupId, { schemas: [SCHEMA_GROUP], displayName: '西日本担当', externalId: 'grp-west', members: [{ value: g1.id }, { value: g2.id }] });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal(put.body.displayName, '西日本担当');
  assert.equal(put.body.externalId, 'grp-west');
  assert.deepEqual(put.body.members.map((m: any) => m.value).sort(), [g1.id, g2.id].sort());
  assert.equal((await db.read((q) => q('select role_id from rock.scim_group where id = $1', [groupId]))).rows[0].role_id, westRoleId);

  // Membership changes are ledger-only: app_user.role_id is untouched.
  const afterRoles = (await db.read((q) => q('select id, role_id from rock.app_user where id = any($1::uuid[]) order by id', [[g1.id, g2.id]]))).rows;
  assert.deepEqual(afterRoles, beforeRoles);

  // PATCH displayName to an admin role name unlinks the role.
  const unlink = await scim('PATCH', '/Groups/' + groupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Replace', path: 'displayName', value: '営業部長' }] });
  assert.equal(unlink.status, 200, JSON.stringify(unlink.body));
  assert.equal((await db.read((q) => q('select role_id from rock.scim_group where id = $1', [groupId]))).rows[0].role_id, null);

  // Cross-tenant group IDs are 404.
  const groupB = await scim('POST', '/Groups', { schemas: [SCHEMA_GROUP], displayName: 'Tenant B Group' }, TOKEN_B);
  assert.equal(groupB.status, 201, JSON.stringify(groupB.body));
  assert.equal((await scim('GET', '/Groups/' + groupB.body.id)).status, 404);
  assert.equal((await scim('DELETE', '/Groups/' + groupB.body.id)).status, 404);

  const del = await scim('DELETE', '/Groups/' + groupId);
  assert.equal(del.status, 204);
  assert.equal((await scim('GET', '/Groups/' + groupId)).status, 404);
  assert.equal(await countRows(db, 'scim_group_member', 'group_id = $1', [groupId]), 0);
  assert.equal(await countRows(db, 'audit_event', "action = 'scim.group.delete' and object_id = $1 and outcome = 'success'", [groupId]), 1);
  assert.equal(await countRows(db, 'outbox_event', "event_type = 'scim.group.deleted' and aggregate_id = $1", [groupId]), 1);
});

test('SCIM group role sync is opt-in: enabling applies mapped members, membership changes update/revert roles, conflicts are audited, manual changes win', async () => {
  // Admin and manager sessions in SSO mode for the settings API.
  const adminSess = await db.write((q) => createSession(q, { tenantId: TENANT, userId: USER.director, authMethod: 'oidc', provider: 'test' }));
  const managerSess = await db.write((q) => createSession(q, { tenantId: TENANT, userId: USER.east, authMethod: 'oidc', provider: 'test' }));
  const adminHeaders = { cookie: cookieHeader(adminSess.token), 'content-type': 'application/json', origin: new URL(localUrl).origin };
  const managerHeaders = { cookie: cookieHeader(managerSess.token), 'content-type': 'application/json', origin: new URL(localUrl).origin };
  const api = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => { const r = await fetch(localUrl + '/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await readJsonSafe(r) }; };
  assert.equal((await fetch(localUrl + '/api/admin/scim-settings')).status, 401);
  assert.equal((await api(managerHeaders, 'GET', '/admin/scim-settings')).status, 403);
  assert.equal((await api(managerHeaders, 'PUT', '/admin/scim-settings', { roleSyncEnabled: true })).status, 403);
  assert.ok(await countRows(db, 'audit_event', "action = 'scim.settings.update' and outcome = 'denied'") >= 1);
  const initial = await api(adminHeaders, 'GET', '/admin/scim-settings');
  assert.equal(initial.status, 200, JSON.stringify(initial.body)); assert.equal(initial.body.roleSyncEnabled, false);
  assert.ok(initial.body.roles.some((r: any) => r.id === westRoleId && r.name === '西日本担当'));

  const u1 = await createScimUser('scim-sync-u1@example.test');
  const u2 = await createScimUser('scim-sync-u2@example.test');
  const roleOf = async (id: string) => (await db.read((q) => q('select role_id, scim_role_synced from rock.app_user where id=$1', [id]))).rows[0];
  assert.deepEqual([(await roleOf(u1.id)).role_id, (await roleOf(u2.id)).role_id], [repRoleId, repRoleId]);

  // Sync disabled by default: creating a mapped group records role_id on the group but leaves user roles untouched.
  const westGroup = await scim('POST', '/Groups', { schemas: [SCHEMA_GROUP], displayName: '西日本担当', externalId: 'grp-sync-west', members: [{ value: u1.id }] });
  assert.equal(westGroup.status, 201, JSON.stringify(westGroup.body));
  const westGroupId = westGroup.body.id;
  assert.equal((await roleOf(u1.id)).role_id, repRoleId, 'group creation must not change roles while sync is disabled');
  assert.equal(await countRows(db, 'audit_event', "action = 'scim.role_sync'"), 0);

  // Enabling via the admin API applies existing mapped memberships immediately.
  assert.equal((await api(adminHeaders, 'PUT', '/admin/scim-settings', { roleSyncEnabled: 'yes' })).status, 422);
  const enabled = await api(adminHeaders, 'PUT', '/admin/scim-settings', { roleSyncEnabled: true });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body)); assert.equal(enabled.body.roleSyncEnabled, true);
  let r1 = await roleOf(u1.id);
  assert.deepEqual([r1.role_id, r1.scim_role_synced], [westRoleId, true]);
  assert.equal(await countRows(db, 'audit_event', "action = 'scim.role_sync' and outcome = 'success' and object_id = $1", [u1.id]), 1);
  assert.ok(await countRows(db, 'outbox_event', "event_type = 'user.updated' and aggregate_id = $1 and payload->>'source' = 'scim'", [u1.id]) >= 1);
  // Admins are never demoted by SCIM role sync.
  const u3 = await createScimUser('scim-sync-admin@example.test');
  await db.write((q) => q('update rock.app_user set role_id = $2 where id = $1', [u3.id, adminRoleId]));
  const addAdmin = await scim('PATCH', '/Groups/' + westGroupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Add', path: 'members', value: [{ value: u3.id }] }] });
  assert.equal(addAdmin.status, 200, JSON.stringify(addAdmin.body));
  assert.equal((await roleOf(u3.id)).role_id, adminRoleId, 'SCIM sync must never demote an admin');

  // Adding a member through SCIM PATCH applies the mapped role; adding them to a second mapped group with a different role is a conflict (no change, audited).
  const addU2 = await scim('PATCH', '/Groups/' + westGroupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Add', path: 'members', value: [{ value: u2.id }] }] });
  assert.equal(addU2.status, 200, JSON.stringify(addU2.body));
  assert.deepEqual([(await roleOf(u2.id)).role_id, (await roleOf(u2.id)).scim_role_synced], [westRoleId, true]);
  const eastGroup = await scim('POST', '/Groups', { schemas: [SCHEMA_GROUP], displayName: '東日本担当', externalId: 'grp-sync-east', members: [{ value: u2.id }] });
  assert.equal(eastGroup.status, 201, JSON.stringify(eastGroup.body));
  assert.equal((await roleOf(u2.id)).role_id, westRoleId, 'ambiguous multi-group mapping keeps the current role');
  assert.equal(await countRows(db, 'audit_event', "action = 'scim.role_sync_conflict' and outcome = 'failure' and object_id = $1", [u2.id]), 1);
  // Removing the conflicting group re-evaluates u2 and keeps the remaining mapped west role.
  assert.equal((await scim('DELETE', '/Groups/' + eastGroup.body.id)).status, 204);
  assert.equal((await roleOf(u2.id)).role_id, westRoleId);

  // Removing u1 from the mapped group reverts the SCIM-synced role to the default role and revokes sessions.
  const userSess = await db.write((q) => createSession(q, { tenantId: TENANT, userId: u1.id, authMethod: 'oidc', provider: 'test' }));
  assert.equal((await fetch(localUrl + '/api/me', { headers: { cookie: cookieHeader(userSess.token) } })).status, 200);
  const removeU1 = await scim('PATCH', '/Groups/' + westGroupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Remove', path: 'members[value eq "' + u1.id + '"]' }] });
  assert.equal(removeU1.status, 200, JSON.stringify(removeU1.body));
  r1 = await roleOf(u1.id);
  assert.deepEqual([r1.role_id, r1.scim_role_synced], [repRoleId, false]);
  assert.equal(await countRows(db, 'audit_event', "action = 'scim.role_sync' and outcome = 'success' and detail->>'reason' = 'no_mapped_group' and object_id = $1", [u1.id]), 1);
  assert.equal((await fetch(localUrl + '/api/me', { headers: { cookie: cookieHeader(userSess.token) } })).status, 401, 'role change revokes sessions');

  // Re-add u1 (synced again), then a manual admin role change clears scim_role_synced; later group removal must not overwrite the manual role.
  const readd = await scim('PATCH', '/Groups/' + westGroupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Add', path: 'members', value: [{ value: u1.id }] }] });
  assert.equal(readd.status, 200, JSON.stringify(readd.body));
  assert.deepEqual([(await roleOf(u1.id)).role_id, (await roleOf(u1.id)).scim_role_synced], [westRoleId, true]);
  const manual = await api(adminHeaders, 'PATCH', '/admin/users/' + u1.id, { roleId: repRoleId });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.deepEqual([(await roleOf(u1.id)).role_id, (await roleOf(u1.id)).scim_role_synced], [repRoleId, false]);
  // Re-adding a manually changed user to a mapped group must not override the administrator's explicit role.
  const readdAfterManual = await scim('PATCH', '/Groups/' + westGroupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Add', path: 'members', value: [{ value: u1.id }] }] });
  assert.equal(readdAfterManual.status, 200, JSON.stringify(readdAfterManual.body));
  assert.equal((await roleOf(u1.id)).role_id, repRoleId, 'explicit manual override survives later group membership changes');
  const removeAgain = await scim('PATCH', '/Groups/' + westGroupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Remove', path: 'members[value eq "' + u1.id + '"]' }] });
  assert.equal(removeAgain.status, 200, JSON.stringify(removeAgain.body));
  assert.equal((await roleOf(u1.id)).role_id, repRoleId, 'manually changed role is not reverted by SCIM sync');

  // Disable sync: future membership changes stop changing roles; existing synced roles stay until manually changed.
  const disabled = await api(adminHeaders, 'PUT', '/admin/scim-settings', { roleSyncEnabled: false });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body)); assert.equal(disabled.body.roleSyncEnabled, false);
  const addWhileOff = await scim('PATCH', '/Groups/' + westGroupId, { schemas: [SCHEMA_PATCH], Operations: [{ op: 'Add', path: 'members', value: [{ value: u1.id }] }] });
  assert.equal(addWhileOff.status, 200, JSON.stringify(addWhileOff.body));
  assert.equal((await roleOf(u1.id)).role_id, repRoleId);
  assert.equal((await roleOf(u2.id)).role_id, westRoleId, 'existing synced role remains when sync is disabled');
  const cleanup = await scim('DELETE', '/Groups/' + westGroupId);
  assert.equal(cleanup.status, 204);
  assert.equal((await roleOf(u2.id)).role_id, westRoleId, 'deleting a group while sync is disabled does not change roles');
});
