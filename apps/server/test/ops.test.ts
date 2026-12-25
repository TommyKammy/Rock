import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { validateRuntimeConfig, type RuntimeEnv } from '../src/runtime-config.ts';

const DB = 'rock_mvp_test_ops';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });

const validProduction = (): RuntimeEnv => ({
  ROCK_ENV: 'production', ROCK_AUTH_MODE: 'sso', ROCK_PUBLIC_URL: 'https://rock.example.jp',
  ROCK_TENANT_ID: '11111111-1111-4111-8111-111111111111',
  ROCK_APP_URL: 'postgres://rock_app@db.internal:5432/rock_mvp', ROCK_APP_PASSWORD: 'not-the-default-password-123',
  ROCK_TIMELINE_CURSOR_SECRET: 's'.repeat(32), ROCK_AI_ENCRYPTION_KEY: 'a'.repeat(32), ROCK_OIDC_ISSUER: 'https://idp.example.jp', ROCK_OIDC_CLIENT_ID: 'rock',
});

test('runtime config: development accepts defaults; production rejects dev auth and insecure/missing settings', () => {
  assert.deepEqual(validateRuntimeConfig({}), []);
  assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development' }), []);
  assert.deepEqual(validateRuntimeConfig(validProduction()), []);
  assert.match(validateRuntimeConfig({ ROCK_ENV: 'staging' }).join('\n'), /ROCK_ENV/);

  const emptyProd = validateRuntimeConfig({ ROCK_ENV: 'production' }).join('\n');
  for (const expected of ['ROCK_AUTH_MODE=sso', 'ROCK_PUBLIC_URL', 'ROCK_TENANT_ID', 'ROCK_APP_URL', 'ROCK_APP_PASSWORD', 'ROCK_TIMELINE_CURSOR_SECRET', 'ROCK_AI_ENCRYPTION_KEY', 'OIDC']) {
    assert.ok(emptyProd.includes(expected), 'missing production error: ' + expected);
  }
  const cases: [string, Partial<RuntimeEnv>, RegExp][] = [
    ['dev auth', { ROCK_AUTH_MODE: 'dev' }, /ROCK_AUTH_MODE=sso/],
    ['http public url', { ROCK_PUBLIC_URL: 'http://rock.example.jp' }, /https/],
    ['invalid tenant', { ROCK_TENANT_ID: 'demo' }, /ROCK_TENANT_ID/],
    ['owner app url', { ROCK_APP_URL: 'postgres://postgres@db:5432/rock_mvp' }, /rock_app/],
    ['default password', { ROCK_APP_PASSWORD: 'rock_app_local_only' }, /ROCK_APP_PASSWORD/],
    ['short password', { ROCK_APP_PASSWORD: 'short' }, /ROCK_APP_PASSWORD/],
    ['insecure cookie', { ROCK_SESSION_COOKIE_SECURE: 'false' }, /ROCK_SESSION_COOKIE_SECURE/],
    ['weak cursor secret', { ROCK_TIMELINE_CURSOR_SECRET: 'short' }, /ROCK_TIMELINE_CURSOR_SECRET/],
    ['missing ai encryption key', { ROCK_AI_ENCRYPTION_KEY: '' }, /ROCK_AI_ENCRYPTION_KEY/],
    ['short ai encryption key', { ROCK_AI_ENCRYPTION_KEY: 'too-short' }, /ROCK_AI_ENCRYPTION_KEY/],
    ['no identity provider', { ROCK_OIDC_ISSUER: '', ROCK_OIDC_CLIENT_ID: '' }, /OIDC/],
  ];
  for (const [name, patch, pattern] of cases) {
    const errors = validateRuntimeConfig({ ...validProduction(), ...patch });
    assert.ok(errors.some((e) => pattern.test(e)), name + ' should fail: ' + JSON.stringify(errors));
  }
  // NODE_ENV=production is treated the same as ROCK_ENV=production.
  assert.match(validateRuntimeConfig({ NODE_ENV: 'production' }).join('\n'), /ROCK_AUTH_MODE=sso/);
  // W2: the legacy minutes assistant flag is never allowed in production, but stays opt-in in isolated development/test environments.
  assert.match(validateRuntimeConfig({ ...validProduction(), ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }).join('\n'), /ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED/);
  assert.deepEqual(validateRuntimeConfig({ ...validProduction(), ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: '1' }), []);
  assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }), []);
});

test('WP4/D10/D35/D41: apply flag requires SSO, proposal flag, legacy OFF and a valid synthetic declaration in every environment', () => {
  const synthetic = {
    ROCK_DATA_MODE: 'synthetic-only', ROCK_SYNTHETIC_ONLY_APPROVER: 'Automated Test Owner', ROCK_SYNTHETIC_ONLY_PURPOSE: 'proposal apply entry test',
    ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2099-12-31T23:59:59Z', ROCK_EXTERNAL_AI_ENABLED: 'false', ROCK_MCP_ENABLED: 'false',
  };
  const validApply = { ROCK_ENV: 'development', ROCK_AUTH_MODE: 'sso', ROCK_P0_3_PROPOSALS_ENABLED: 'true', ROCK_P0_3_APPLY_ENABLED: 'true', ...synthetic };
  assert.deepEqual(validateRuntimeConfig(validApply), []);
  // Apply prerequisites are checked before the production-only early return (the G2 environment may not be production).
  assert.match(validateRuntimeConfig({ ...validApply, ROCK_AUTH_MODE: 'dev' }).join('\n'), /ROCK_P0_3_APPLY_ENABLED.*ROCK_AUTH_MODE=sso|ROCK_AUTH_MODE=sso/);
  assert.match(validateRuntimeConfig({ ...validApply, ROCK_P0_3_PROPOSALS_ENABLED: undefined }).join('\n'), /ROCK_P0_3_PROPOSALS_ENABLED/);
  assert.match(validateRuntimeConfig({ ...validApply, ROCK_P0_3_PROPOSALS_ENABLED: 'TRUE' }).join('\n'), /ROCK_P0_3_PROPOSALS_ENABLED/);
  assert.match(validateRuntimeConfig({ ...validApply, ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }).join('\n'), /ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED/);
  assert.match(validateRuntimeConfig({ ...validApply, ...validProduction(), ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }).join('\n'), /ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED/);
  // L6: even with every apply prerequisite satisfied, production + apply flag is a startup error until an approved 2b change.
  const prodApplyErrors = validateRuntimeConfig({ ...validApply, ...validProduction() }).join('\n');
  assert.match(prodApplyErrors, /本番構成.*ROCK_P0_3_APPLY_ENABLED=true.*使用できません/);
  assert.doesNotMatch(prodApplyErrors, /ROCK_AUTH_MODE=sso が必要|ROCK_P0_3_PROPOSALS_ENABLED=true が必要|合成データ専用宣言/);
  for (const patch of [
    { ROCK_DATA_MODE: undefined }, { ROCK_DATA_MODE: 'real' }, { ROCK_SYNTHETIC_ONLY_APPROVER: undefined }, { ROCK_SYNTHETIC_ONLY_PURPOSE: '' }, { ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2000-01-01T00:00:00Z' },
  ]) {
    const errors = validateRuntimeConfig({ ...validApply, ...patch }).join('\n');
    assert.ok(errors.length > 0, JSON.stringify(patch) + ' must block apply startup');
  }
  // Only the exact string true enables the apply flag; any other value leaves it off and requires nothing extra.
  for (const value of ['TRUE', '1', 'true ', undefined]) {
    assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_P0_3_APPLY_ENABLED: value }), [], String(value));
  }
  // Production + legacy remains forbidden even without the apply flag.
  assert.match(validateRuntimeConfig({ ...validProduction(), ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }).join('\n'), /ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED/);
});

test('the real entrypoint refuses to start in production with dev auth (exit 1, no listener)', () => {
  const serverDir = fileURLToPath(new URL('../', import.meta.url));
  const r = spawnSync(process.execPath, ['src/main.ts'], {
    cwd: serverDir, encoding: 'utf8', timeout: 10000,
    env: { PATH: process.env.PATH, ROCK_ENV: 'production', ROCK_AUTH_MODE: 'dev', PORT: '0' },
  });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /ROCK_AUTH_MODE=sso/);
});

test('GET /api/healthz is an unauthenticated readiness probe and the app still requires auth elsewhere', async () => {
  const health = await app.request('/api/healthz');
  assert.equal(health.status, 200);
  const body = await health.json() as any;
  assert.equal(body.ok, true); assert.equal(body.db, 'ok');
  const denied = await app.request('/api/deals');
  assert.equal(denied.status, 401);
});
