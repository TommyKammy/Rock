import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { startLocalLiteLlmServer, type StartedLocalLiteLlm } from '../src/litellm-local.ts';
import { enableSyntheticTestPolicy, clearTestPolicyEnv } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_ai_policy';
const ADMIN_KEY = 'sk-policy-test-admin-key';
const OPENAI_LIKE_KEY = 'sk-policy-capture-key-123456';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let local: StartedLocalLiteLlm;
const started: Server[] = [];

before(async () => {
  enableSyntheticTestPolicy({ externalAi: true });
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  local = await startLocalLiteLlmServer({ port: 0, adminKey: ADMIN_KEY, seedDemoData: false });
});
after(async () => {
  clearTestPolicyEnv();
  delete process.env.ROCK_AI_ENCRYPTION_KEY; delete process.env.ROCK_AI_ALLOWED_HOSTS; delete process.env.ROCK_AI_REMOTE_TIMEOUT_MS;
  for (const s of started) await new Promise<void>((ok) => s.close(() => ok()));
  await db.close(); await local.close();
});

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const ok = async (user: string, method: string, path: string, body?: unknown) => { const r = await call(user, method, path, body); assert.equal(r.status, 200, method + ' ' + path + ' -> ' + r.status + ' ' + r.text); return r.body; };
const chat = (user: string, content: string) => call(user, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content }] });
const setEnv = (patch: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
const restoreSynthetic = () => enableSyntheticTestPolicy({ externalAi: true });

test('external AI policy: synthetic eval works only while declared, switched on and not emergency-stopped; stop/resume are audited', async () => {
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY });
  const enabled = await ok(USER.director, 'PUT', '/ai-gateway/assistant', { model: 'rock-fast' });
  assert.deepEqual([enabled.assistant.configured, enabled.assistant.available], [true, true]);
  assert.equal((await ok(USER.aoki, 'GET', '/ai-assistant/status')).available, true);
  const first = await chat(USER.aoki, '今月の商談は？'); assert.equal(first.status, 200, first.text);

  // Policy status is admin-only and reports the unknown route class (gated as external).
  assert.equal((await call(USER.aoki, 'GET', '/ai-gateway/policy')).status, 403);
  const policy = await ok(USER.director, 'GET', '/ai-gateway/policy');
  assert.deepEqual([policy.declaredMode, policy.effectiveMode, policy.externalAiEnvEnabled, policy.externalAiAllowed, policy.externalAiReason, policy.runtimeStopped, policy.routeClass], ['synthetic-only', 'synthetic-only', true, true, 'allowed', false, 'unknown']);
  assert.equal(policy.syntheticOnly.approver, 'automated-tests'); assert.deepEqual(policy.errors, []);
  assert.equal(policy.mcpAllowed, false); // ROCK_MCP_ENABLED is unset in this test

  // Environment switch OFF blocks status and chat without depending on LiteLLM.
  setEnv({ ROCK_EXTERNAL_AI_ENABLED: 'false' });
  let status = await ok(USER.aoki, 'GET', '/ai-assistant/status');
  assert.deepEqual([status.available, status.reason], [false, 'policy_blocked']); assert.match(status.message, /ROCK_EXTERNAL_AI_ENABLED/);
  let blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text); assert.match(blocked.body.error, /ROCK_EXTERNAL_AI_ENABLED/);
  restoreSynthetic();

  // Undeclared environment and expired declaration are treated as real-data environments.
  setEnv({ ROCK_DATA_MODE: undefined });
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.deepEqual([status.available, status.reason], [false, 'policy_blocked']);
  blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text);
  restoreSynthetic();
  setEnv({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z' });
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.equal(status.reason, 'policy_blocked');
  assert.match(status.message, /実データ環境/);
  restoreSynthetic();

  // Emergency stop: non-admin denied; admin stop takes effect immediately; stop/resume are audited.
  assert.equal((await call(USER.aoki, 'POST', '/ai-gateway/emergency-stop')).status, 403);
  const stopped = await ok(USER.director, 'POST', '/ai-gateway/emergency-stop');
  assert.deepEqual([stopped.runtimeStopped, stopped.externalAiAllowed, stopped.externalAiReason], [true, false, 'emergency_stopped']);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status');
  assert.deepEqual([status.available, status.reason], [false, 'policy_blocked']); assert.match(status.message, /緊急停止/);
  blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text); assert.match(blocked.body.error, /緊急停止/);
  const overview = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(overview.assistant.available, false); assert.match(overview.assistant.error, /緊急停止/);
  const stopAudit = (await db.read((q) => q("select actor_id, object_type, detail from rock.audit_event where action = 'ai_policy.emergency_stop' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.ok(stopAudit); assert.equal(stopAudit.actor_id, USER.director); assert.equal(stopAudit.object_type, 'ai_environment_control'); assert.equal(stopAudit.detail.scope, 'environment'); assert.equal(stopAudit.detail.stopped, true);
  assert.ok(!JSON.stringify(stopAudit).includes(ADMIN_KEY));
  const resumed = await ok(USER.director, 'POST', '/ai-gateway/emergency-resume');
  assert.deepEqual([resumed.runtimeStopped, resumed.externalAiAllowed, resumed.externalAiReason], [false, true, 'allowed']);
  const resumeAudit = (await db.read((q) => q("select actor_id, detail from rock.audit_event where action = 'ai_policy.emergency_resume' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.ok(resumeAudit); assert.equal(resumeAudit.actor_id, USER.director); assert.equal(resumeAudit.detail.stopped, false);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.equal(status.available, true);
  const restored = await chat(USER.aoki, '今月の商談は？'); assert.equal(restored.status, 200, restored.text);
});

test('emergency stop halts an in-flight agent loop before the next model call; switch OFF blocks provider calls with zero upstream requests', async () => {
  let modelCalls = 0; let stopStatus = 0;
  const json = (res: any, status: number, body: unknown) => { const payload = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json' }); res.end(payload); };
  const capture = await new Promise<{ url: string }>((resolve) => {
    const server = createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk; let body: any = null; try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      if (req.method === 'GET' && req.url === '/v1/models') { json(res, 200, { object: 'list', data: [{ id: 'capture-model', name: 'Capture Model', type: 'chat' }] }); return; }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        modelCalls += 1;
        if (modelCalls === 1) {
          // The first model response is produced while the request is already in flight; the stop must prevent any second model call.
          const stop = await call(USER.director, 'POST', '/ai-gateway/emergency-stop'); stopStatus = stop.status;
          json(res, 200, { id: 'policy-1', model: body?.model ?? 'capture-model', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_policy', type: 'function', function: { name: 'get_pipeline_overview', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
          return;
        }
        json(res, 200, { id: 'policy-2', model: body?.model ?? 'capture-model', choices: [{ index: 0, message: { role: 'assistant', content: 'should not be reached' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }); return;
      }
      json(res, 404, { error: 'not found' });
    });
    started.push(server);
    server.listen(0, '127.0.0.1', () => { const addr = server.address() as { port: number }; resolve({ url: 'http://127.0.0.1:' + addr.port }); });
  });

  restoreSynthetic();
  const created = await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', label: '緊急停止ループ検証', baseUrl: capture.url + '/v1', apiKey: OPENAI_LIKE_KEY });
  assert.equal(created.status, 201, created.text); const pid = created.body.provider.id;
  const configured = await call(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'capture-model', effort: null });
  assert.equal(configured.status, 200, configured.text);
  assert.equal((await ok(USER.aoki, 'GET', '/ai-assistant/status')).available, true);

  const reply = await chat(USER.aoki, '今月の商談は？');
  assert.equal(stopStatus, 200, 'emergency stop endpoint succeeded during the in-flight model request');
  assert.equal(reply.status, 503, reply.text); assert.match(reply.body.error, /緊急停止/);
  assert.equal(modelCalls, 1, 'the next model call was refused before reaching the provider');

  // Resume, then prove the environment switch OFF also prevents any new upstream request.
  await ok(USER.director, 'POST', '/ai-gateway/emergency-resume');
  setEnv({ ROCK_EXTERNAL_AI_ENABLED: 'false' });
  const blocked = await chat(USER.aoki, '今月の商談は？');
  assert.equal(blocked.status, 503, blocked.text); assert.match(blocked.body.error, /ROCK_EXTERNAL_AI_ENABLED/);
  assert.equal(modelCalls, 1, 'switch OFF prevented the outbound provider request');
  restoreSynthetic();
  await ok(USER.director, 'DELETE', '/ai-gateway/assistant');
  await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + pid);
});
