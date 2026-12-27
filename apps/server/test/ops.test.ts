import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  PRODUCTION_FORBIDDEN_DEV_FLAGS,
  isProduction,
  isTestIdpUrl,
  resolveRuntimeEnv,
  validateDevAuthConfig,
  validateRuntimeConfig,
  verifyRuntimeDbRole,
  type RuntimeEnv,
} from '../src/runtime-config.ts';

const DB = 'rock_mvp_test_ops';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });

const validProduction = (): RuntimeEnv => ({
  ROCK_ENV: 'production',
  ROCK_AUTH_MODE: 'sso',
  ROCK_PUBLIC_URL: 'https://rock.example.jp',
  ROCK_TENANT_ID: '11111111-1111-4111-8111-111111111111',
  ROCK_APP_URL: 'postgres://rock_app@db.internal:5432/rock_mvp',
  ROCK_APP_PASSWORD: 'Xk9#mPq2!vLn7@rTz4',
  ROCK_TIMELINE_CURSOR_SECRET: 'J7$nR4&wQ2*kM9#xP5!vB8@tL3^zC6%h',
  ROCK_AI_ENCRYPTION_KEY: 'F4!qW8#mN2$pK7@xL9^rT5&bV3*zH6',
  ROCK_OIDC_ISSUER: 'https://idp.corp.jp',
  ROCK_OIDC_CLIENT_ID: 'rock-prod-client',
});

test('runtime env resolution fails closed when unset or unknown; explicit dev/test stay non-production', () => {
  assert.deepEqual(resolveRuntimeEnv({}), { mode: 'production', errors: [] });
  assert.equal(isProduction({}), true);
  assert.deepEqual(resolveRuntimeEnv({ ROCK_ENV: 'development' }), { mode: 'development', errors: [] });
  assert.deepEqual(resolveRuntimeEnv({ ROCK_ENV: 'test' }), { mode: 'test', errors: [] });
  assert.deepEqual(resolveRuntimeEnv({ NODE_ENV: 'development' }), { mode: 'development', errors: [] });
  assert.deepEqual(resolveRuntimeEnv({ NODE_ENV: 'test' }), { mode: 'test', errors: [] });
  assert.deepEqual(resolveRuntimeEnv({ ROCK_ENV: 'production', NODE_ENV: 'development' }), { mode: 'production', errors: [] });
  assert.deepEqual(resolveRuntimeEnv({ ROCK_ENV: 'development', NODE_ENV: 'production' }), { mode: 'production', errors: [] });
  const badRock = resolveRuntimeEnv({ ROCK_ENV: 'staging' });
  assert.equal(badRock.mode, 'production');
  assert.match(badRock.errors.join('\n'), /ROCK_ENV/);
  const badNode = resolveRuntimeEnv({ NODE_ENV: 'staging' });
  assert.equal(badNode.mode, 'production');
  assert.match(badNode.errors.join('\n'), /NODE_ENV/);
});

const validLocalSynthetic = (): RuntimeEnv => ({
  ROCK_DATA_MODE: 'synthetic-only',
  ROCK_SYNTHETIC_ONLY_APPROVER: 'local-dev-owner',
  ROCK_SYNTHETIC_ONLY_PURPOSE: 'local-synthetic-testing',
  ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2099-12-31T23:59:59Z',
});

test('runtime config: unset env runs full production checks; unknown env fails; valid prod passes', () => {
  assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development', ...validLocalSynthetic() }), []);
  assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'test', ...validLocalSynthetic() }), []);
  assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_AUTH_MODE: 'sso' }), []);
  assert.deepEqual(validateRuntimeConfig(validProduction()), []);
  assert.match(validateRuntimeConfig({ ROCK_ENV: 'staging' }).join('\n'), /ROCK_ENV/);
  assert.match(validateRuntimeConfig({ NODE_ENV: 'staging' }).join('\n'), /NODE_ENV/);

  const unsetErrors = validateRuntimeConfig({}).join('\n');
  const emptyProd = validateRuntimeConfig({ ROCK_ENV: 'production' }).join('\n');
  assert.equal(unsetErrors, emptyProd, 'unset env must execute identical production checks');
  for (const expected of ['ROCK_AUTH_MODE=sso', 'ROCK_PUBLIC_URL', 'ROCK_TENANT_ID', 'ROCK_APP_URL', 'ROCK_APP_PASSWORD', 'ROCK_TIMELINE_CURSOR_SECRET', 'ROCK_AI_ENCRYPTION_KEY', 'OIDC']) {
    assert.ok(emptyProd.includes(expected), 'missing production error: ' + expected);
  }
  assert.match(validateRuntimeConfig({ NODE_ENV: 'production' }).join('\n'), /ROCK_AUTH_MODE=sso/);
});

test('production rejects EVERY single dev/prototype/mock/RLS-bypass setting individually', () => {
  for (const flag of PRODUCTION_FORBIDDEN_DEV_FLAGS) {
    for (const val of ['true', '1', 'yes']) {
      const errors = validateRuntimeConfig({ ...validProduction(), [flag]: val });
      assert.ok(errors.some((e) => e.includes(flag)), `${flag}=${val} must fail: ${JSON.stringify(errors)}`);
    }
  }
  const singleOverrides: [string, Partial<RuntimeEnv>, RegExp][] = [
    ['dev auth', { ROCK_AUTH_MODE: 'dev' }, /ROCK_AUTH_MODE=sso/],
    ['http public url', { ROCK_PUBLIC_URL: 'http://rock.example.jp' }, /https/],
    ['invalid tenant', { ROCK_TENANT_ID: 'demo' }, /ROCK_TENANT_ID/],
    ['owner app url', { ROCK_APP_URL: 'postgres://postgres@db:5432/rock_mvp' }, /rock_app/],
    ['app url row_security override', { ROCK_APP_URL: 'postgres://rock_app@db:5432/rock_mvp?options=-c%20row_security%3Doff' }, /row_security/],
    ['PGOPTIONS row_security override', { PGOPTIONS: '-c row_security=off' }, /PGOPTIONS.*row_security/],
    ['owner admin url present', { ROCK_ADMIN_URL: 'postgres://postgres:x@db:5432/postgres' }, /ROCK_ADMIN_URL/],
    ['invalid approval engine', { ROCK_APPROVAL_ENGINE: 'invalid-engine' }, /ROCK_APPROVAL_ENGINE/],
    ['synthetic data mode', { ROCK_DATA_MODE: 'synthetic-only' }, /ROCK_DATA_MODE=synthetic-only/],
    ['insecure cookie', { ROCK_SESSION_COOKIE_SECURE: 'false' }, /ROCK_SESSION_COOKIE_SECURE/],
    ['unsigned SAML assertion', { ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED: 'false' }, /ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED/],
    ['litellm local key', { ROCK_LITELLM_LOCAL_ADMIN_KEY: 'sk-rock-local-admin' }, /ROCK_LITELLM_LOCAL_ADMIN_KEY/],
    ['litellm local port', { ROCK_LITELLM_LOCAL_PORT: '4010' }, /ROCK_LITELLM_LOCAL_PORT/],
    ['litellm local state file', { ROCK_LITELLM_LOCAL_STATE_FILE: '.local/state.json' }, /ROCK_LITELLM_LOCAL_STATE_FILE/],
    ['invalid session TTL', { ROCK_SESSION_TTL_SECONDS: '0' }, /ROCK_SESSION_TTL_SECONDS/],
    ['no identity provider', { ROCK_OIDC_ISSUER: '', ROCK_OIDC_CLIENT_ID: '' }, /OIDC/],
  ];
  for (const [name, patch, pattern] of singleOverrides) {
    const errors = validateRuntimeConfig({ ...validProduction(), ...patch });
    assert.ok(errors.some((e) => pattern.test(e)), `${name} should fail: ${JSON.stringify(errors)}`);
  }
});

test('production rejects weak/local/sample/short secrets without ever echoing secret values', () => {
  const weakCases: [string, Partial<RuntimeEnv>, string][] = [
    ['default app password', { ROCK_APP_PASSWORD: 'rock_app_local_only' }, 'rock_app_local_only'],
    ['sample app password', { ROCK_APP_PASSWORD: 'changeme-super-long-value' }, 'changeme-super-long-value'],
    ['short app password', { ROCK_APP_PASSWORD: 'short' }, 'short'],
    ['repeated app password', { ROCK_APP_PASSWORD: 'aaaaaaaaaaaaaaaaaaaa' }, 'aaaaaaaaaaaaaaaaaaaa'],
    ['embedded weak url password', { ROCK_APP_URL: 'postgres://rock_app:rock_local_only@db.internal:5432/rock_mvp' }, 'rock_local_only'],
    ['short cursor secret', { ROCK_TIMELINE_CURSOR_SECRET: 'short' }, 'short'],
    ['repeated cursor secret', { ROCK_TIMELINE_CURSOR_SECRET: 's'.repeat(32) }, 's'.repeat(32)],
    ['placeholder cursor secret', { ROCK_TIMELINE_CURSOR_SECRET: 'replace-me-with-real-random-cursor-secret-0123' }, 'replace-me-with-real-random-cursor-secret-0123'],
    ['missing ai encryption key', { ROCK_AI_ENCRYPTION_KEY: '' }, ''],
    ['local ai encryption key', { ROCK_AI_ENCRYPTION_KEY: 'rock-local-development-ai-key' }, 'rock-local-development-ai-key'],
    ['repeated ai encryption key', { ROCK_AI_ENCRYPTION_KEY: 'a'.repeat(32) }, 'a'.repeat(32)],
    ['weak oidc client secret', { ROCK_OIDC_CLIENT_SECRET: 'changeme-oidc-secret-value' }, 'changeme-oidc-secret-value'],
    ['short oidc client secret', { ROCK_OIDC_CLIENT_SECRET: 'Ab1#Cd2$' }, 'Ab1#Cd2$'],
    ['placeholder saml cert', { ROCK_SAML_IDP_CERT: '-----BEGIN CERTIFICATE-----\nEXAMPLE_SAMPLE_CERT\n-----END CERTIFICATE-----' }, 'EXAMPLE_SAMPLE_CERT'],
    ['weak single scim token', { ROCK_SCIM_TOKEN: 'dev-secret-scim-token-123456', ROCK_SCIM_TENANT_ID: '11111111-1111-4111-8111-111111111111' }, 'dev-secret-scim-token-123456'],
    ['weak multi scim token', { ROCK_SCIM_TOKENS: JSON.stringify({ 'placeholder-scim-token-value-1234': '11111111-1111-4111-8111-111111111111' }) }, 'placeholder-scim-token-value-1234'],
  ];
  for (const [name, patch, leak] of weakCases) {
    const errors = validateRuntimeConfig({ ...validProduction(), ...patch });
    assert.ok(errors.length > 0, `${name} must fail`);
    const joined = errors.join('\n');
    if (leak && leak.length >= 6) {
      assert.equal(joined.includes(leak), false, `${name} must not leak secret value in error: ${joined}`);
    }
  }

  // Strong SCIM configuration passes.
  assert.deepEqual(validateRuntimeConfig({
    ...validProduction(),
    ROCK_OIDC_CLIENT_SECRET: 'Q7!mZ2#rT9$vK4&wP8@nL5^xB3',
    ROCK_SCIM_TOKEN: 'M8#vK2!rQ9$tZ4&wL7@pN5^xB3*cH6',
    ROCK_SCIM_TENANT_ID: '11111111-1111-4111-8111-111111111111',
  }), []);
});

test('test/mock/loopback/HTTP IdP endpoints are allowed only in ROCK_ENV=test', () => {
  for (const url of ['http://127.0.0.1:7070/t/okta', 'https://mock-idp:7070/t/okta', 'https://host.docker.internal/t/okta', 'http://idp.corp.jp/realms/main', 'https://idp.test/realms/main']) {
    assert.equal(isTestIdpUrl(url), true, url);
    assert.ok(validateRuntimeConfig({ ...validProduction(), ROCK_OIDC_ISSUER: url }).some((e) => e.includes('ROCK_ENV=test')), `prod OIDC ${url}`);
    assert.ok(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_AUTH_MODE: 'sso', ROCK_OIDC_ISSUER: url, ROCK_OIDC_CLIENT_ID: 'c' }).some((e) => e.includes('ROCK_ENV=test')), `dev OIDC ${url}`);
    assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'test', ROCK_AUTH_MODE: 'sso', ROCK_OIDC_ISSUER: url, ROCK_OIDC_CLIENT_ID: 'c' }), [], `test OIDC ${url}`);
  }
  assert.equal(isTestIdpUrl('https://idp.corp.jp/oauth2/default'), false);
  // NODE_ENV=test alone (or ROCK_ENV=test paired with NODE_ENV=production) must NOT allow test IdPs.
  assert.ok(validateRuntimeConfig({ NODE_ENV: 'test', ROCK_AUTH_MODE: 'sso', ROCK_OIDC_ISSUER: 'http://127.0.0.1:7070/t/okta', ROCK_OIDC_CLIENT_ID: 'c' }).some((e) => e.includes('ROCK_ENV=test')));
  assert.ok(validateRuntimeConfig({ ROCK_ENV: 'test', NODE_ENV: 'production', ROCK_AUTH_MODE: 'sso', ROCK_OIDC_ISSUER: 'http://127.0.0.1:7070/t/okta', ROCK_OIDC_CLIENT_ID: 'c' }).some((e) => e.includes('ROCK_ENV=test')));
  assert.ok(validateRuntimeConfig({ ...validProduction(), ROCK_SAML_ENTRY_POINT: 'http://127.0.0.1:7070/saml' }).some((e) => e.includes('ROCK_ENV=test')));
});

test('WP4/D10/D35/D41: apply flag requires SSO, proposal flag, legacy OFF and a valid synthetic declaration in every environment', () => {
  const synthetic = {
    ROCK_DATA_MODE: 'synthetic-only', ROCK_SYNTHETIC_ONLY_APPROVER: 'Automated Test Owner', ROCK_SYNTHETIC_ONLY_PURPOSE: 'proposal apply entry test',
    ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2099-12-31T23:59:59Z', ROCK_EXTERNAL_AI_ENABLED: 'false', ROCK_MCP_ENABLED: 'false',
  };
  const validApply = { ROCK_ENV: 'development', ROCK_AUTH_MODE: 'sso', ROCK_P0_3_PROPOSALS_ENABLED: 'true', ROCK_P0_3_APPLY_ENABLED: 'true', ...synthetic };
  assert.deepEqual(validateRuntimeConfig(validApply), []);
  assert.match(validateRuntimeConfig({ ...validApply, ROCK_AUTH_MODE: 'dev' }).join('\n'), /ROCK_P0_3_APPLY_ENABLED.*ROCK_AUTH_MODE=sso|ROCK_AUTH_MODE=sso/);
  assert.match(validateRuntimeConfig({ ...validApply, ROCK_P0_3_PROPOSALS_ENABLED: undefined }).join('\n'), /ROCK_P0_3_PROPOSALS_ENABLED/);
  assert.match(validateRuntimeConfig({ ...validApply, ROCK_P0_3_PROPOSALS_ENABLED: 'TRUE' }).join('\n'), /ROCK_P0_3_PROPOSALS_ENABLED/);
  assert.match(validateRuntimeConfig({ ...validApply, ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }).join('\n'), /ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED/);
  assert.match(validateRuntimeConfig({ ...validApply, ...validProduction(), ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }).join('\n'), /ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED/);
  // Even with every apply prerequisite satisfied, production + apply flag is a startup error.
  const prodApplyErrors = validateRuntimeConfig({ ...validApply, ...validProduction() }).join('\n');
  assert.match(prodApplyErrors, /ROCK_P0_3_APPLY_ENABLED/);
  for (const patch of [
    { ROCK_DATA_MODE: undefined }, { ROCK_DATA_MODE: 'real' }, { ROCK_SYNTHETIC_ONLY_APPROVER: undefined }, { ROCK_SYNTHETIC_ONLY_PURPOSE: '' }, { ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2000-01-01T00:00:00Z' },
  ]) {
    const errors = validateRuntimeConfig({ ...validApply, ...patch }).join('\n');
    assert.ok(errors.length > 0, JSON.stringify(patch) + ' must block apply startup');
  }
  for (const value of ['TRUE', '1', 'true ', undefined]) {
    assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_P0_3_APPLY_ENABLED: value, ...validLocalSynthetic() }), [], String(value));
  }
  assert.match(validateRuntimeConfig({ ...validProduction(), ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }).join('\n'), /ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED/);
  assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true', ...validLocalSynthetic() }), []);
});

test('Issue #8: dev login requires BOTH valid synthetic-only declaration AND loopback-only host/URL', () => {
  const baseDev: RuntimeEnv = { ROCK_ENV: 'development', ROCK_AUTH_MODE: 'dev', ...validLocalSynthetic() };
  assert.deepEqual(validateRuntimeConfig(baseDev), []);
  for (const host of ['127.0.0.1', 'localhost', '::1']) {
    assert.deepEqual(validateRuntimeConfig({ ...baseDev, ROCK_HOST: host, ROCK_PUBLIC_URL: `http://${host === '::1' ? '[::1]' : host}:8790` }), [], host);
  }
  // Missing, real, invalid, or expired declaration blocks dev login.
  for (const [label, patch] of [
    ['missing declaration', { ROCK_DATA_MODE: undefined, ROCK_SYNTHETIC_ONLY_APPROVER: undefined, ROCK_SYNTHETIC_ONLY_PURPOSE: undefined, ROCK_SYNTHETIC_ONLY_EXPIRES_AT: undefined }],
    ['real mode', { ROCK_DATA_MODE: 'real' }],
    ['missing approver', { ROCK_SYNTHETIC_ONLY_APPROVER: '' }],
    ['expired declaration', { ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z' }],
  ] as [string, Partial<RuntimeEnv>][]) {
    const errors = validateRuntimeConfig({ ...baseDev, ...patch });
    assert.ok(errors.length > 0, `${label} must block dev login`);
    assert.ok(validateDevAuthConfig({ ...baseDev, ...patch }).length > 0, `${label} must fail runtime dev gate`);
  }
  // Non-loopback ROCK_HOST or ROCK_PUBLIC_URL blocks dev login even with a valid declaration.
  for (const host of ['0.0.0.0', '::', '192.168.1.10', 'rock.example.jp']) {
    const errors = validateRuntimeConfig({ ...baseDev, ROCK_HOST: host });
    assert.ok(errors.some((e) => e.includes('ROCK_HOST')), `ROCK_HOST=${host} must block dev login`);
  }
  for (const pub of ['https://rock.example.jp', 'http://192.168.1.10:8790', 'http://0.0.0.0:8790']) {
    const errors = validateRuntimeConfig({ ...baseDev, ROCK_PUBLIC_URL: pub });
    assert.ok(errors.some((e) => e.includes('ROCK_PUBLIC_URL')), `ROCK_PUBLIC_URL=${pub} must block dev login`);
  }

  // Real entrypoint refuses dev login without synthetic declaration or with non-loopback ROCK_HOST.
  const serverDir = fileURLToPath(new URL('../', import.meta.url));
  const noDecl = spawnSync(process.execPath, ['src/main.ts'], {
    cwd: serverDir, encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, ROCK_ENV: 'development', ROCK_AUTH_MODE: 'dev', PORT: '0' },
  });
  assert.equal(noDecl.status, 1, noDecl.stderr);
  assert.match(noDecl.stderr, /合成データ専用宣言/);

  const wideHost = spawnSync(process.execPath, ['src/main.ts'], {
    cwd: serverDir, encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, ROCK_ENV: 'development', ROCK_AUTH_MODE: 'dev', ROCK_HOST: '0.0.0.0', PORT: '0', ...validLocalSynthetic() },
  });
  assert.equal(wideHost.status, 1, wideHost.stderr);
  assert.match(wideHost.stderr, /ROCK_HOST/);
});

test('Issue #8 runtime gate blocks expired declaration mid-run and ignores spoofed tenant/role headers', async () => {
  const keys = ['ROCK_ENV', 'ROCK_AUTH_MODE', 'ROCK_HOST', 'ROCK_PUBLIC_URL', 'ROCK_DATA_MODE', 'ROCK_SYNTHETIC_ONLY_APPROVER', 'ROCK_SYNTHETIC_ONLY_PURPOSE', 'ROCK_SYNTHETIC_ONLY_EXPIRES_AT'] as const;
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  const gatedApp = createApp(db, { enforceDevRuntimeGate: true });
  try {
    process.env.ROCK_ENV = 'development';
    process.env.ROCK_AUTH_MODE = 'dev';
    process.env.ROCK_HOST = '127.0.0.1';
    delete process.env.ROCK_PUBLIC_URL;
    process.env.ROCK_DATA_MODE = 'synthetic-only';
    process.env.ROCK_SYNTHETIC_ONLY_APPROVER = 'local-dev-owner';
    process.env.ROCK_SYNTHETIC_ONLY_PURPOSE = 'runtime-dev-gate-test';
    process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT = '2099-12-31T23:59:59Z';

    // Valid synthetic + loopback works, and spoofed tenant/admin/role headers are ignored (DB decides).
    const otherTenant = '99999999-9999-4999-8999-999999999999';
    const otherAccount = '99999999-9999-4999-8999-999999990001';
    const otherRole = '99999999-9999-4999-8999-999999990002';
    const otherUser = '99999999-9999-4999-8999-999999990003';
    const otherDeal = '99999999-9999-4999-8999-999999990004';
    await db.write(async (q) => {
      await q(`insert into rock.tenant (id, name) values ($1, '他社テストテナント') on conflict (id) do nothing`, [otherTenant]);
      await q(`insert into rock.sales_role (id, tenant_id, name, is_admin) values ($1, $2, '他社営業', false) on conflict (id) do nothing`, [otherRole, otherTenant]);
      await q(`insert into rock.app_user (id, tenant_id, role_id, name, sort, active) values ($1, $2, $3, '他社担当', 1, true) on conflict (id) do nothing`, [otherUser, otherTenant, otherRole]);
      await q(`insert into rock.account (id, tenant_id, name, owner_id) values ($1, $2, '他社取引先', $3) on conflict (id) do nothing`, [otherAccount, otherTenant, otherUser]);
      await q(`insert into rock.deal (id, tenant_id, account_id, name, stage, amount, close_date, owner_id) values ($1, $2, $3, '他社秘密商談', 'proposal', 5000000, '2027-06-01', $4) on conflict (id) do nothing`, [otherDeal, otherTenant, otherAccount, otherUser]);
    });
    try {
      const spoofHeaders = {
        'x-rock-user': USER.aoki,
        'x-rock-tenant': otherTenant,
        'x-rock-admin': 'true',
        'x-rock-role': 'admin',
      };
      const okRes = await gatedApp.request('/api/me', { headers: spoofHeaders });
      assert.equal(okRes.status, 200);
      const me = await okRes.json() as any;
      assert.equal(me.user.id, USER.aoki);
      assert.equal(me.user.role, '東日本担当');
      assert.equal(me.isAdmin, false, 'server must ignore spoofed admin header');
      assert.equal(me.isManager, false, 'server must resolve manager flag from DB');

      // Spoofed admin/role header must not grant admin endpoints.
      const adminRes = await gatedApp.request('/api/admin/org/users', { headers: spoofHeaders });
      assert.equal(adminRes.status, 403);

      // Spoofed tenant header must not expose another tenant's deals.
      const dealsRes = await gatedApp.request('/api/deals', { headers: spoofHeaders });
      assert.equal(dealsRes.status, 200);
      const deals = await dealsRes.json() as any[];
      assert.ok(deals.length > 0 && deals.every((d) => d.owner_id === USER.aoki));
      assert.equal(deals.some((d) => d.id === otherDeal || d.name === '他社秘密商談'), false);
    } finally {
      await db.write(async (q) => {
        await q('delete from rock.deal where tenant_id = $1', [otherTenant]);
        await q('delete from rock.account where tenant_id = $1', [otherTenant]);
        await q('delete from rock.app_user where tenant_id = $1', [otherTenant]);
        await q('delete from rock.sales_role where tenant_id = $1', [otherTenant]);
        await q('delete from rock.tenant where id = $1', [otherTenant]);
      });
    }

    // Expiring the declaration immediately disables dev login at runtime (403 DEV_AUTH_DISABLED).
    process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT = '2020-01-01T00:00:00Z';
    const expiredRes = await gatedApp.request('/api/me', { headers: { 'x-rock-user': USER.aoki } });
    assert.equal(expiredRes.status, 403);
    const expiredBody = await expiredRes.json() as any;
    assert.equal(expiredBody.code, 'DEV_AUTH_DISABLED');
  } finally {
    for (const k of keys) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('verifyRuntimeDbRole accepts least-privilege rock_app and rejects superuser, BYPASSRLS, admin member, table owner, and owner member', async () => {
  assert.deepEqual(await verifyRuntimeDbRole(db.app!), [], 'rock_app must pass least-privilege role check');

  const ownerErrors = await verifyRuntimeDbRole(db);
  assert.ok(ownerErrors.some((e) => e.includes('SUPERUSER')), JSON.stringify(ownerErrors));
  assert.ok(ownerErrors.some((e) => e.includes('所有者') || e.includes('所有しています')), JSON.stringify(ownerErrors));

  const suffix = String(Date.now());
  const bypassRole = `rock_tmp_bypass_${suffix}`;
  const adminMemberRole = `rock_tmp_admin_m_${suffix}`;
  const ownerRole = `rock_tmp_owner_${suffix}`;
  const ownerMemberRole = `rock_tmp_owner_m_${suffix}`;
  const tmpPw = 'TmpCheck!9xK2#qL7';

  const checkAsRole = (role: string) =>
    verifyRuntimeDbRole({
      read: (fn) => db.read(async (q) => {
        await q(`set local role ${role}`);
        return fn(q);
      }),
      write: async () => { throw new Error('unused'); },
      close: async () => undefined,
    });

  try {
    await db.write(async (q) => {
      await q(`create role ${bypassRole} login bypassrls password '${tmpPw}'`);
      await q(`create role ${adminMemberRole} login password '${tmpPw}'`);
      await q(`grant postgres to ${adminMemberRole}`);
      await q(`create role ${ownerRole} nologin`);
      await q(`create table rock.tmp_owner_probe_${suffix} (id int)`);
      await q(`alter table rock.tmp_owner_probe_${suffix} owner to ${ownerRole}`);
      await q(`create role ${ownerMemberRole} login password '${tmpPw}'`);
      await q(`grant ${ownerRole} to ${ownerMemberRole}`);
    });

    const bypassErrors = await checkAsRole(bypassRole);
    assert.ok(bypassErrors.some((e) => e.includes('BYPASSRLS')), JSON.stringify(bypassErrors));

    const adminMemberErrors = await checkAsRole(adminMemberRole);
    assert.ok(adminMemberErrors.some((e) => e.includes('管理者権限ロール')), JSON.stringify(adminMemberErrors));

    const directOwnerErrors = await checkAsRole(ownerRole);
    assert.ok(directOwnerErrors.some((e) => e.includes('所有しています')), JSON.stringify(directOwnerErrors));

    const ownerMemberErrors = await checkAsRole(ownerMemberRole);
    assert.ok(ownerMemberErrors.some((e) => e.includes('表所有者ロール')), JSON.stringify(ownerMemberErrors));
  } finally {
    await db.write(async (q) => {
      await q(`drop table if exists rock.tmp_owner_probe_${suffix}`);
      await q(`revoke ${ownerRole} from ${ownerMemberRole}`).catch(() => undefined);
      await q(`revoke postgres from ${adminMemberRole}`).catch(() => undefined);
      await q(`drop role if exists ${ownerMemberRole}`);
      await q(`drop role if exists ${ownerRole}`);
      await q(`drop role if exists ${adminMemberRole}`);
      await q(`drop role if exists ${bypassRole}`);
    }).catch(() => undefined);
  }
});

test('the real entrypoint refuses to start with unset ROCK_ENV or production+dev auth (exit 1, no listener)', () => {
  const serverDir = fileURLToPath(new URL('../', import.meta.url));
  for (const env of [
    { PATH: process.env.PATH, PORT: '0' },
    { PATH: process.env.PATH, ROCK_ENV: 'production', ROCK_AUTH_MODE: 'dev', PORT: '0' },
  ]) {
    const r = spawnSync(process.execPath, ['src/main.ts'], { cwd: serverDir, encoding: 'utf8', timeout: 10000, env });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /ROCK_AUTH_MODE=sso/);
  }
});

test('GET /api/healthz is an unauthenticated readiness probe and the app still requires auth elsewhere', async () => {
  const health = await app.request('/api/healthz');
  assert.equal(health.status, 200);
  const body = await health.json() as any;
  assert.equal(body.ok, true); assert.equal(body.db, 'ok');
  const denied = await app.request('/api/deals');
  assert.equal(denied.status, 401);
});
