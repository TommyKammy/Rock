import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveDataPolicy, externalAiGateForPolicy, mcpGateForPolicy, readAiPolicyStatus, DATA_POLICY_MESSAGES } from '../src/data-policy.ts';
import { validateRuntimeConfig, type RuntimeEnv } from '../src/runtime-config.ts';

const NOW = new Date('2026-12-24T00:00:00.000Z');
const synthetic = (overrides: Record<string, string | undefined> = {}) => ({
  ROCK_DATA_MODE: 'synthetic-only',
  ROCK_SYNTHETIC_ONLY_APPROVER: 'セキュリティ責任者',
  ROCK_SYNTHETIC_ONLY_PURPOSE: '合成データでのAI評価',
  ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2026-12-31T23:59:59+09:00',
  ...overrides,
});
const okControl = { ok: true as const, runtimeStopped: false, stoppedAt: null, stoppedBy: null, updatedAt: null };

test('data policy: unset/unknown modes are real; real environments reject external AI and MCP switches', () => {
  const unset = resolveDataPolicy({}, NOW);
  assert.deepEqual([unset.declaredMode, unset.effectiveMode, unset.syntheticOnly, unset.externalAiEnvEnabled, unset.mcpEnvEnabled, unset.errors], ['unset', 'real', null, false, false, []]);
  assert.equal(externalAiGateForPolicy(unset, okControl).allowed, false);
  assert.equal(externalAiGateForPolicy(unset, okControl).reason, 'real_data_policy_not_ready');
  assert.equal(mcpGateForPolicy(unset, okControl).reason, 'real_data_mcp_disabled');

  const invalidMode = resolveDataPolicy({ ROCK_DATA_MODE: 'demo' }, NOW);
  assert.equal(invalidMode.declaredMode, 'invalid'); assert.equal(invalidMode.effectiveMode, 'real');
  assert.match(invalidMode.errors.join('\n'), /ROCK_DATA_MODE/);

  const realWithSwitches = resolveDataPolicy({ ROCK_DATA_MODE: 'real', ROCK_EXTERNAL_AI_ENABLED: 'true', ROCK_MCP_ENABLED: 'true' }, NOW);
  assert.equal(realWithSwitches.effectiveMode, 'real'); assert.equal(realWithSwitches.errors.length, 2);
  assert.match(realWithSwitches.errors.join('\n'), /ROCK_EXTERNAL_AI_ENABLED/);
  assert.match(realWithSwitches.errors.join('\n'), /ROCK_MCP_ENABLED/);
  assert.equal(externalAiGateForPolicy(realWithSwitches, okControl).allowed, false);

  const invalidSwitch = resolveDataPolicy({ ROCK_EXTERNAL_AI_ENABLED: 'yes', ROCK_MCP_ENABLED: '1' }, NOW);
  assert.equal(invalidSwitch.externalAiEnvEnabled, false); assert.equal(invalidSwitch.mcpEnvEnabled, false);
  assert.equal(invalidSwitch.errors.length, 2);
});

test('data policy: synthetic-only declaration requires approver, purpose and an unexpired timezone-qualified expiry', () => {
  for (const key of ['ROCK_SYNTHETIC_ONLY_APPROVER', 'ROCK_SYNTHETIC_ONLY_PURPOSE', 'ROCK_SYNTHETIC_ONLY_EXPIRES_AT']) {
    const p = resolveDataPolicy(synthetic({ [key]: '' }), NOW);
    assert.equal(p.effectiveMode, 'real'); assert.equal(p.syntheticOnly, null);
    assert.ok(p.errors.some((e) => e.includes(key)), 'missing field should be named: ' + key);
  }
  for (const bad of ['2026-12-31', '2026-12-31T23:59:59', 'not-a-date', '2026-12-31T23:59:59']) {
    const p = resolveDataPolicy(synthetic({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: bad }), NOW);
    assert.equal(p.effectiveMode, 'real'); assert.match(p.errors.join('\n'), /ROCK_SYNTHETIC_ONLY_EXPIRES_AT/);
  }
  // Expired or exactly-at-expiry declarations degrade to a real-data environment.
  for (const expired of ['2026-12-23T23:59:59+09:00', '2026-12-24T00:00:00Z']) {
    const p = resolveDataPolicy(synthetic({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: expired }), NOW);
    assert.equal(p.effectiveMode, 'real'); assert.equal(p.syntheticOnly, null);
    assert.match(p.errors.join('\n'), /有効期限が切れています/);
    assert.equal(externalAiGateForPolicy(p, okControl).allowed, false);
  }
  const tooLong = resolveDataPolicy(synthetic({ ROCK_SYNTHETIC_ONLY_PURPOSE: 'x'.repeat(501), ROCK_SYNTHETIC_ONLY_APPROVER: 'a'.repeat(201) }), NOW);
  assert.equal(tooLong.effectiveMode, 'real'); assert.equal(tooLong.errors.length, 2);
});

test('data policy: valid synthetic-only environment is allowed only with explicit switches and not stopped', () => {
  const valid = resolveDataPolicy(synthetic(), NOW);
  assert.equal(valid.declaredMode, 'synthetic-only'); assert.equal(valid.effectiveMode, 'synthetic-only'); assert.deepEqual(valid.errors, []);
  assert.deepEqual(valid.syntheticOnly, { approver: 'セキュリティ責任者', purpose: '合成データでのAI評価', expiresAt: '2026-12-31T14:59:59.000Z' });
  assert.equal(externalAiGateForPolicy(valid, okControl).reason, 'external_ai_disabled');
  assert.equal(mcpGateForPolicy(valid, okControl).reason, 'mcp_disabled');

  const enabled = resolveDataPolicy(synthetic({ ROCK_EXTERNAL_AI_ENABLED: 'true', ROCK_MCP_ENABLED: 'true' }), NOW);
  assert.deepEqual(enabled.errors, []);
  const ext = externalAiGateForPolicy(enabled, okControl);
  assert.deepEqual([ext.allowed, ext.reason, ext.routeClass, ext.message], [true, 'allowed', 'unknown', null]);
  const mcp = mcpGateForPolicy(enabled, okControl);
  assert.deepEqual([mcp.allowed, mcp.reason, mcp.message], [true, 'allowed', null]);

  const stopped = externalAiGateForPolicy(enabled, { ok: true, runtimeStopped: true, stoppedAt: '2026-12-24T00:00:00.000Z', stoppedBy: 'u1', updatedAt: '2026-12-24T00:00:00.000Z' });
  assert.deepEqual([stopped.allowed, stopped.reason, stopped.message], [false, 'emergency_stopped', DATA_POLICY_MESSAGES.emergencyStopped]);
  assert.equal(mcpGateForPolicy(enabled, { ok: true, runtimeStopped: true, stoppedAt: null, stoppedBy: null, updatedAt: null }).reason, 'emergency_stopped');
  const unavailable = externalAiGateForPolicy(enabled, { ok: false, error: 'policy_store_unavailable' });
  assert.deepEqual([unavailable.allowed, unavailable.reason, unavailable.message], [false, 'policy_store_unavailable', DATA_POLICY_MESSAGES.policyStoreUnavailable]);
  assert.equal(mcpGateForPolicy(enabled, { ok: false, error: 'policy_store_unavailable' }).reason, 'policy_store_unavailable');
});

test('data policy: WebUI external AI override wins over the env default while real-data/expiry/emergency gates stay authoritative', () => {
  const ok = { ok: true as const, runtimeStopped: false, stoppedAt: null, stoppedBy: null, updatedAt: null };
  const envOff = resolveDataPolicy(synthetic(), NOW);
  const envOn = resolveDataPolicy(synthetic({ ROCK_EXTERNAL_AI_ENABLED: 'true' }), NOW);
  const on = externalAiGateForPolicy(envOff, { ...ok, externalAiOverride: true });
  assert.deepEqual([on.allowed, on.reason], [true, 'allowed']);
  const off = externalAiGateForPolicy(envOn, { ...ok, externalAiOverride: false });
  assert.deepEqual([off.allowed, off.reason, off.message], [false, 'external_ai_disabled', DATA_POLICY_MESSAGES.externalAiDisabled]);
  assert.match(DATA_POLICY_MESSAGES.externalAiDisabled, /AIゲートウェイ/); assert.match(DATA_POLICY_MESSAGES.externalAiDisabled, /ROCK_EXTERNAL_AI_ENABLED/);
  assert.equal(externalAiGateForPolicy(envOff, { ...ok, externalAiOverride: null }).reason, 'external_ai_disabled');
  assert.equal(externalAiGateForPolicy(envOff, ok).reason, 'external_ai_disabled');
  assert.equal(externalAiGateForPolicy(envOff, { ...ok, runtimeStopped: true, externalAiOverride: true }).reason, 'emergency_stopped');
  const real = resolveDataPolicy({ ROCK_DATA_MODE: 'real' }, NOW);
  assert.equal(externalAiGateForPolicy(real, { ...ok, externalAiOverride: true }).reason, 'real_data_policy_not_ready');
  const expired = resolveDataPolicy(synthetic({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z' }), NOW);
  assert.equal(externalAiGateForPolicy(expired, { ...ok, externalAiOverride: true }).reason, 'real_data_policy_not_ready');
});

test('data policy: readAiPolicyStatus marks policy store outages as unavailable instead of env fallback', async () => {
  const failingDb = { read: async () => { throw new Error('db down'); } } as any;
  const origError = console.error;
  console.error = () => {};
  try {
    const status = await readAiPolicyStatus(failingDb, { env: synthetic({ ROCK_EXTERNAL_AI_ENABLED: 'true', ROCK_MCP_ENABLED: 'true' }), now: NOW });
    assert.deepEqual([
      status.policyStoreAvailable, status.externalAiSource, status.externalAiOverride, status.externalAiEnabled,
      status.externalAiAllowed, status.externalAiReason, status.mcpAllowed, status.mcpReason, status.runtimeStopped,
    ], [
      false, 'unavailable', null, false,
      false, 'policy_store_unavailable', false, 'policy_store_unavailable', true,
    ]);
    assert.equal(status.externalAiMessage, DATA_POLICY_MESSAGES.policyStoreUnavailable);
  } finally {
    console.error = origError;
  }
});

test('startup validation includes data-policy errors in every environment and still accepts safe defaults', () => {
  const production: RuntimeEnv = {
    ROCK_ENV: 'production', ROCK_AUTH_MODE: 'sso', ROCK_PUBLIC_URL: 'https://rock.example.jp',
    ROCK_TENANT_ID: '11111111-1111-4111-8111-111111111111', ROCK_APP_URL: 'postgres://rock_app@db.internal:5432/rock_mvp',
    ROCK_APP_PASSWORD: 'Xk9#mPq2!vLn7@rTz4', ROCK_TIMELINE_CURSOR_SECRET: 'J7$nR4&wQ2*kM9#xP5!vB8@tL3^zC6%h',
    ROCK_AI_ENCRYPTION_KEY: 'F4!qW8#mN2$pK7@xL9^rT5&bV3*zH6', ROCK_OIDC_ISSUER: 'https://idp.example.jp', ROCK_OIDC_CLIENT_ID: 'rock',
  };
  assert.deepEqual(validateRuntimeConfig(production), []);
  assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development', ...synthetic({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2099-12-31T23:59:59Z' }) }), []);
  assert.match(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_DATA_MODE: 'synthetic-only' }).join('\n'), /ROCK_SYNTHETIC_ONLY_APPROVER/);
  assert.match(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_SYNTHETIC_ONLY_APPROVER: 'x', ROCK_SYNTHETIC_ONLY_PURPOSE: 'y', ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z', ROCK_DATA_MODE: 'synthetic-only' }).join('\n'), /有効期限が切れています/);
  const validSynthetic = synthetic({ ROCK_EXTERNAL_AI_ENABLED: 'true', ROCK_MCP_ENABLED: 'true', ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2099-12-31T23:59:59Z' });
  assert.deepEqual(validateRuntimeConfig({ ROCK_ENV: 'development', ...validSynthetic }), []);
  const prodRealWithSwitch = validateRuntimeConfig({ ...production, ROCK_ENV: 'development', ROCK_AUTH_MODE: 'dev', ROCK_EXTERNAL_AI_ENABLED: 'true' }).join('\n');
  assert.match(prodRealWithSwitch, /ROCK_EXTERNAL_AI_ENABLED=true/);
});
