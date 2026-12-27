import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { startLocalLiteLlmServer, type StartedLocalLiteLlm } from '../src/litellm-local.ts';
import { enableSyntheticTestPolicy, clearTestPolicyEnv } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_ai_external_toggle';
const ADMIN_KEY = 'sk-toggle-test-admin-key';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let local: StartedLocalLiteLlm;

before(async () => {
  // Deliberately env OFF: the WebUI admin toggle must still be able to enable external AI in a valid synthetic-only environment.
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  local = await startLocalLiteLlmServer({ port: 0, adminKey: ADMIN_KEY, seedDemoData: false });
});
after(async () => {
  clearTestPolicyEnv();
  await db.close(); await local.close();
});

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const res = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}
const ok = async (user: string, method: string, path: string, body?: unknown) => { const res = await call(user, method, path, body); assert.equal(res.status, 200, method + ' ' + path + ' -> ' + res.status + ' ' + res.text); return res.body; };
const chat = (user: string, content: string) => call(user, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content }] });
const setEnv = (patch: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };

test('external AI WebUI toggle: admin-only, validated, persisted, audited, env override and fail-closed environment gates', async () => {
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY });
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { model: 'rock-fast' });

  // WebUI override is unset initially: env default (OFF) applies.
  const initial = await ok(USER.director, 'GET', '/ai-gateway/policy');
  assert.deepEqual([initial.externalAiEnvEnabled, initial.externalAiOverride, initial.externalAiEnabled, initial.externalAiSource, initial.externalAiAllowed, initial.externalAiReason], [false, null, false, 'env', false, 'external_ai_disabled']);
  let status = await ok(USER.aoki, 'GET', '/ai-assistant/status');
  assert.deepEqual([status.available, status.reason], [false, 'policy_blocked']); assert.match(status.message, /外部AI送信が無効/);
  let blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text); assert.match(blocked.body.error, /外部AI送信が無効/);

  // Non-admin is denied and audited; the override remains unset.
  const forbidden = await call(USER.aoki, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.equal(forbidden.status, 403, forbidden.text);
  const deniedAudit = (await db.read((q) => q("select actor_id, action, outcome from rock.audit_event where action = 'ai_policy.external_ai_update' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.ok(deniedAudit); assert.equal(deniedAudit.actor_id, USER.aoki);
  assert.equal((await db.read((q) => q('select external_ai_enabled from rock.ai_environment_control where id=1'))).rows[0], undefined);

  // Request body must be exactly {enabled: boolean}; malformed input changes nothing.
  for (const body of [{}, { enabled: 'true' }, { enabled: 1 }, { enabled: true, extra: true }]) {
    const bad = await call(USER.director, 'PUT', '/ai-gateway/external-ai', body);
    assert.equal(bad.status, 422, JSON.stringify(body) + ' ' + bad.text); assert.ok(typeof bad.body.error === 'string' && bad.body.error.length > 0);
  }
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway/policy')).externalAiOverride, null);

  // Admin enables via WebUI even though env default is OFF -> persisted true, immediately effective for chat.
  const on = await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.deepEqual([on.externalAiEnvEnabled, on.externalAiOverride, on.externalAiEnabled, on.externalAiSource, on.externalAiAllowed, on.externalAiReason], [false, true, true, 'webui', true, 'allowed']);
  let row = (await db.read((q) => q('select external_ai_enabled from rock.ai_environment_control where id=1'))).rows[0] as any;
  assert.equal(row.external_ai_enabled, true);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.equal(status.available, true);
  const reply = await chat(USER.aoki, '今月の商談は？'); assert.equal(reply.status, 200, reply.text);
  const onAudit = (await db.read((q) => q("select actor_id, object_type, detail from rock.audit_event where action = 'ai_policy.external_ai_enabled' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.ok(onAudit); assert.equal(onAudit.actor_id, USER.director); assert.equal(onAudit.object_type, 'ai_environment_control');
  assert.deepEqual([onAudit.detail.scope, onAudit.detail.enabled, onAudit.detail.previousOverride, onAudit.detail.source], ['environment', true, null, 'webui']);
  assert.ok(!JSON.stringify(onAudit).includes(ADMIN_KEY));

  // Explicit WebUI OFF overrides even ROCK_EXTERNAL_AI_ENABLED=true; toggling is admin-audited and blocks new calls.
  setEnv({ ROCK_EXTERNAL_AI_ENABLED: 'true' });
  const off = await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  assert.deepEqual([off.externalAiEnvEnabled, off.externalAiOverride, off.externalAiEnabled, off.externalAiSource, off.externalAiAllowed, off.externalAiReason], [true, false, false, 'webui', false, 'external_ai_disabled']);
  row = (await db.read((q) => q('select external_ai_enabled from rock.ai_environment_control where id=1'))).rows[0] as any; assert.equal(row.external_ai_enabled, false);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.deepEqual([status.available, status.reason], [false, 'policy_blocked']);
  blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text);
  const offAudit = (await db.read((q) => q("select actor_id, detail from rock.audit_event where action = 'ai_policy.external_ai_disabled' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.ok(offAudit); assert.equal(offAudit.actor_id, USER.director); assert.deepEqual([offAudit.detail.enabled, offAudit.detail.previousOverride, offAudit.detail.source], [false, true, 'webui']);

  // Emergency stop still wins over WebUI ON and retain the switch value across stop/resume.
  setEnv({ ROCK_EXTERNAL_AI_ENABLED: 'false' });
  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  const stopped = await ok(USER.director, 'POST', '/ai-gateway/emergency-stop');
  assert.deepEqual([stopped.runtimeStopped, stopped.externalAiOverride, stopped.externalAiAllowed, stopped.externalAiReason], [true, true, false, 'emergency_stopped']);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.match(status.message, /緊急停止/);
  const resumed = await ok(USER.director, 'POST', '/ai-gateway/emergency-resume');
  assert.deepEqual([resumed.runtimeStopped, resumed.externalAiOverride, resumed.externalAiAllowed, resumed.externalAiReason], [false, true, true, 'allowed']);
  assert.equal((await chat(USER.aoki, '今月の商談は？')).status, 200);

  // Real-data environment cannot enable via WebUI (409, audited denial, override unchanged); disabling remains possible.
  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  setEnv({ ROCK_DATA_MODE: 'real', ROCK_EXTERNAL_AI_ENABLED: 'true' });
  const realDenied = await call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.equal(realDenied.status, 409, realDenied.text); assert.match(realDenied.body.error, /合成データ専用宣言が有効な環境でのみ/);
  let policy = await ok(USER.director, 'GET', '/ai-gateway/policy');
  assert.deepEqual([policy.externalAiOverride, policy.externalAiEnabled, policy.externalAiAllowed, policy.externalAiReason], [false, false, false, 'real_data_policy_not_ready']);
  const realAudit = (await db.read((q) => q("select actor_id, outcome, detail from rock.audit_event where action = 'ai_policy.external_ai_update' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.equal(realAudit.actor_id, USER.director); assert.equal(realAudit.detail.reason, 'REAL_DATA_ENV');
  const realOff = await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  assert.deepEqual([realOff.externalAiOverride, realOff.externalAiAllowed, realOff.externalAiReason], [false, false, 'real_data_policy_not_ready']);

  // Even an existing DB override true cannot bypass a later real-data/expired declaration.
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  setEnv({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z' });
  policy = await ok(USER.director, 'GET', '/ai-gateway/policy');
  assert.deepEqual([policy.externalAiOverride, policy.externalAiAllowed, policy.externalAiReason], [true, false, 'real_data_policy_not_ready']);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.equal(status.reason, 'policy_blocked'); assert.match(status.message, /実データ環境/);
  blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text);
});
