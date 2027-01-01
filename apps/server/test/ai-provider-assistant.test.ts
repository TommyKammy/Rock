import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';
import { startLocalLiteLlmServer, LOCAL_PROVIDER_MOCK, type StartedLocalLiteLlm } from '../src/litellm-local.ts';
import { safeRequest, UnsafeProviderHostError, isPublicAddress } from '../src/ai-safe-http.ts';
import { openaiEffortsFor, isOpenAiReasoningModel, parseProviderModels } from '../src/modules/ai-gateway.ts';
import { assistantTimeoutMs, assistantTotalTimeoutMs } from '../src/modules/ai-assistant.ts';

const DB = 'rock_mvp_test_ai_providers';
const ADMIN_KEY = 'sk-test-provider-admin-key';
const OPENAI_KEY = LOCAL_PROVIDER_MOCK.openai.sampleKey;
const OPENCODE_GO_KEY = LOCAL_PROVIDER_MOCK.opencodeGo.sampleKey;
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy({ externalAi: true });
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let local: StartedLocalLiteLlm;
const started: Server[] = [];
before(async () => {
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  local = await startLocalLiteLlmServer({ port: 0, adminKey: ADMIN_KEY, seedDemoData: false });
});
after(async () => {
  process.env.ROCK_ENV = 'test';
  delete process.env.ROCK_AI_ENCRYPTION_KEY; delete process.env.ROCK_AI_ALLOWED_HOSTS; delete process.env.ROCK_AI_REMOTE_TIMEOUT_MS; delete process.env.ROCK_AI_ASSISTANT_TIMEOUT_MS; delete process.env.ROCK_AI_PROVIDER_TIMEOUT_MS;
  for (const s of started) await new Promise<void>((ok) => s.close(() => ok()));
  await db.close(); await local.close();
});
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const ok = async (user: string, method: string, path: string, body?: unknown, status = 200) => { const r = await call(user, method, path, body); assert.equal(r.status, status, method + ' ' + path + ' -> ' + r.status + ' ' + r.text); return r.body; };
const raw = (method: string, path: string, token: string) => fetch(local.url + path, { method, headers: { authorization: 'Bearer ' + token } });
const assistantKeys = async () => { const j = await (await raw('GET', '/key/list?return_full_object=true&page=1&size=100', ADMIN_KEY)).json() as any; return j.keys.filter((k: any) => String(k.key_alias).startsWith('rock-assistant-')); };
const chat = (user: string, content: string, sessionId?: string) => call(user, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content }], ...(sessionId ? { sessionId } : {}) });
const startCapture = async (handler: (req: any, res: any, body: any, url: string) => void) => {
  const server = createServer(async (req, res) => { let b = ''; for await (const c of req) b += c; let parsed: any = null; try { parsed = b ? JSON.parse(b) : null; } catch { parsed = null; } handler(req, res, parsed, req.url ?? '/'); });
  started.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port; return { url: 'http://127.0.0.1:' + port, port };
};
const json = (res: any, status: number, body: unknown) => { const p = JSON.stringify(body); res.writeHead(status, { 'content-type': 'application/json' }); res.end(p); };

test('provider connections: encrypted key entry, model discovery, validation and lifecycle', async () => {
  const initial = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(initial.configured, false);
  assert.deepEqual(initial.providers, []);
  assert.equal(initial.assistant.configured, false);
  assert.equal((await call(USER.aoki, 'POST', '/ai-gateway/providers', { provider: 'openai', apiKey: OPENAI_KEY })).status, 403);
  assert.equal((await call(null, 'POST', '/ai-gateway/providers', { provider: 'openai', apiKey: OPENAI_KEY })).status, 401);
  for (const bad of [
    {}, { provider: 'unknown', apiKey: OPENAI_KEY }, { provider: 'openai', apiKey: 'short' }, { provider: 'openai', apiKey: OPENAI_KEY, baseUrl: 'http://example.com/v1' },
    { provider: 'openai', apiKey: OPENAI_KEY, baseUrl: 'https://user:pass@example.com/v1' }, { provider: 'openai', apiKey: OPENAI_KEY, baseUrl: 'https://example.com/v1?x=1' }, { provider: 'custom', apiKey: OPENAI_KEY },
    { provider: 'openai', apiKey: OPENAI_KEY, label: 'x'.repeat(61) }, { provider: 'openai', apiKey: OPENAI_KEY, extra: 1 },
  ]) assert.equal((await call(USER.director, 'POST', '/ai-gateway/providers', bad)).status, 422, JSON.stringify(bad));
  const wrongKey = await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', apiKey: 'sk-wrong-key-00000000', baseUrl: local.url + '/mock/openai/v1' });
  assert.equal(wrongKey.status, 422); assert.ok(!wrongKey.text.includes('sk-wrong-key-00000000'));
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).providers.length, 0);

  const openai = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: 'ChatGPT API（検証）', baseUrl: local.url + '/mock/openai/v1', apiKey: OPENAI_KEY }, 201);
  const p1 = openai.provider;
  assert.equal(p1.provider, 'openai'); assert.equal(p1.label, 'ChatGPT API（検証）'); assert.equal(p1.keyLast4, OPENAI_KEY.slice(-4)); assert.match(p1.baseUrl, /\/mock\/openai\/v1$/);
  const ids = p1.models.map((m: any) => m.id);
  assert.ok(ids.includes('gpt-5-mini') && ids.includes('gpt-5') && ids.includes('gpt-4.1-mini'));
  assert.ok(!ids.includes('text-embedding-3-small'));
  assert.deepEqual(p1.models.find((m: any) => m.id === 'gpt-5-mini').efforts, ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(p1.models.find((m: any) => m.id === 'gpt-4.1-mini').efforts, [], 'non-reasoning OpenAI models expose auto-only Effort');
  assert.ok(!('apiKey' in p1) && !('api_key_cipher' in p1)); assert.ok(!JSON.stringify(openai).includes(OPENAI_KEY));
  const row = (await db.read((q) => q('select api_key_cipher, api_key_last4 from rock.ai_provider_connection where id = $1', [p1.id]))).rows[0] as any;
  assert.ok(row.api_key_cipher.startsWith('v1.') && !row.api_key_cipher.includes(OPENAI_KEY)); assert.equal(row.api_key_last4, OPENAI_KEY.slice(-4));
  const audit = JSON.stringify((await db.read((q) => q("select object_id, detail from rock.audit_event where action like 'ai_gateway.provider%'"))).rows);
  assert.ok(!audit.includes(OPENAI_KEY) && audit.includes(p1.id));
  assert.equal((await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: 'ChatGPT API（検証）', baseUrl: local.url + '/mock/openai/v1', apiKey: OPENAI_KEY })).status, 422, 'duplicate label rejected');

  const refreshed = await ok(USER.director, 'POST', '/ai-gateway/providers/' + p1.id + '/refresh');
  assert.equal(refreshed.provider.models.length, p1.models.length);
  assert.equal((await call(USER.aoki, 'POST', '/ai-gateway/providers/' + p1.id + '/refresh')).status, 403);
  assert.equal((await call(USER.director, 'PUT', '/ai-gateway/providers/' + p1.id, { apiKey: 'sk-invalid-key-123456' })).status, 422);
  assert.equal((await ok(USER.director, 'POST', '/ai-gateway/providers/' + p1.id + '/refresh')).provider.keyLast4, OPENAI_KEY.slice(-4), 'invalid update keeps old key');

  const go = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'opencode_go', baseUrl: local.url + '/mock/opencode-go', apiKey: OPENCODE_GO_KEY }, 201);
  const pg = go.provider;
  assert.equal(pg.label, 'OpenCode Go'); const gids = pg.models.map((m: any) => m.id);
  assert.deepEqual(gids, ['claude-sonnet-5-5', 'deepseek-v4.1-flash', 'glm-5.3', 'gpt-6.1-sol']);
  assert.deepEqual(pg.models.find((m: any) => m.id === 'claude-sonnet-5-5').efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(pg.models.find((m: any) => m.id === 'glm-5.3').efforts, []);
  assert.equal((await call(USER.director, 'PUT', '/ai-gateway/providers/' + p1.id, { label: 'OpenCode Go' })).status, 422, 'duplicate label on update');
  const rotatedKey = 'oc_sk_local_go_rotated_123';
  const updated = await ok(USER.director, 'PUT', '/ai-gateway/providers/' + pg.id, { apiKey: rotatedKey });
  assert.equal(updated.provider.keyLast4, rotatedKey.slice(-4));
  assert.deepEqual(updated.provider.models.map((m: any) => m.id), pg.models.map((m: any) => m.id), 'key update preserves the refreshed model list');
  const row2 = (await db.read((q) => q('select api_key_cipher from rock.ai_provider_connection where id = $1', [pg.id]))).rows[0] as any;
  assert.notEqual(row2.api_key_cipher, row.api_key_cipher); assert.ok(!row2.api_key_cipher.includes(rotatedKey));
  assert.equal((await ok(USER.director, 'POST', '/ai-gateway/providers/' + pg.id + '/refresh')).provider.keyLast4, rotatedKey.slice(-4));
  const overview = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(overview.providers.length, 2); assert.ok(!JSON.stringify(overview).includes(OPENAI_KEY) && !JSON.stringify(overview).includes(rotatedKey));
  assert.equal((await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + pg.id)).deleted, true);
  assert.equal((await call(USER.director, 'DELETE', '/ai-gateway/providers/' + pg.id)).status, 404);
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).providers.length, 1);
  await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + p1.id);
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).providers.length, 0);
});

test('provider assistant route: model and Effort selection without LiteLLM, encrypted runtime and RLS-grounded chat', async () => {
  const created = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: 'ChatGPT アシスタント用', baseUrl: local.url + '/mock/openai/v1', apiKey: OPENAI_KEY }, 201);
  const pid = created.provider.id;
  assert.equal((await call(USER.aoki, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'gpt-5-mini', effort: 'high' })).status, 403);
  for (const bad of [
    { route: 'provider', providerId: 'not-a-uuid', model: 'gpt-5-mini' }, { route: 'provider', providerId: pid, model: 'missing-model' },
    { route: 'provider', providerId: pid, model: 'gpt-5-mini', effort: 'ultra' }, { route: 'provider', providerId: pid, model: 'gpt-5-mini', effort: 'max' },
    { route: 'provider', providerId: pid, model: 'gpt-5-mini', rotate: true }, { route: 'other', providerId: pid, model: 'gpt-5-mini' }, { route: 'provider', providerId: pid, model: 'gpt-5-mini', extra: 1 },
  ]) assert.equal((await call(USER.director, 'PUT', '/ai-gateway/assistant', bad)).status, 422, JSON.stringify(bad));
  const saved = await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'gpt-5-mini', effort: 'high' });
  assert.equal(saved.assistant.configured, true); assert.equal(saved.assistant.available, true); assert.equal(saved.assistant.route, 'provider');
  assert.equal(saved.assistant.model, 'gpt-5-mini'); assert.equal(saved.assistant.effort, 'high'); assert.equal(saved.assistant.providerLabel, 'ChatGPT アシスタント用');
  const overview = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(overview.configured, false, 'provider route does not require LiteLLM'); assert.equal(overview.providers.find((p: any) => p.id === pid).inUse, true);
  assert.equal(overview.assistant.route, 'provider'); assert.equal(overview.assistant.available, true);
  assert.equal((await call(USER.director, 'DELETE', '/ai-gateway/providers/' + pid)).status, 409, 'in-use provider cannot be deleted');
  const status = await ok(USER.aoki, 'GET', '/ai-assistant/status');
  assert.deepEqual([status.available, status.model, status.effort, status.route, status.providerLabel], [true, 'gpt-5-mini', 'high', 'provider', 'ChatGPT アシスタント用']);
  assert.ok(!JSON.stringify(status).includes(OPENAI_KEY) && !JSON.stringify(status).includes('api_key'));
  assert.equal((await call(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談は？' }], sessionId: 'bad id!' })).status, 422);
  const reply = await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談は？' }], sessionId: 'session-openai-0001' });
  assert.ok(reply.answer.includes('ローカルChatGPTモック（model: gpt-5-mini / effort: high）'), reply.answer);
  assert.ok(reply.answer.includes('パイプライン概要です'));
  assert.deepEqual(reply.steps.map((s: any) => s.name), ['get_pipeline_overview']); assert.equal(reply.effort, 'high');
  assert.ok(!JSON.stringify(reply).includes(OPENAI_KEY));
  const chatAudit = (await db.read((q) => q("select detail from rock.audit_event where action = 'ai_assistant.chat' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.equal(chatAudit.detail.route, 'provider'); assert.equal(chatAudit.detail.providerId, pid); assert.equal(chatAudit.detail.effort, 'high'); assert.ok(!JSON.stringify(chatAudit).includes(OPENAI_KEY));
  assert.ok(!JSON.stringify(chatAudit).includes('今月の商談'));

  assert.equal((await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'gpt-5', effort: null })).assistant.effort, null);
  assert.deepEqual([(await ok(USER.aoki, 'GET', '/ai-assistant/status')).model, (await ok(USER.aoki, 'GET', '/ai-assistant/status')).effort], ['gpt-5', null]);
  const autoReply = await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談は？' }] });
  assert.ok(autoReply.answer.includes('ローカルChatGPTモック（model: gpt-5）からの回答です。'), autoReply.answer);
  assert.equal(autoReply.effort, null);
  await ok(USER.director, 'DELETE', '/ai-gateway/assistant');
  const afterDisable = await ok(USER.aoki, 'GET', '/ai-assistant/status');
  assert.deepEqual([afterDisable.available, afterDisable.reason, afterDisable.model, afterDisable.effort, afterDisable.route], [false, 'not_configured', null, null, null]);
  assert.equal((await chat(USER.aoki, '今月の商談は？')).status, 409);
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).providers.find((p: any) => p.id === pid).inUse, false);
  await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + pid);
});

test('OpenCode Go sends Effort, own User-Agent and stable x-opencode-session; auto omits effort', async () => {
  const seen: { headers: any; body: any; url: string }[] = [];
  const capture = await startCapture((req, res, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') {
      assert.equal(req.headers.authorization, 'Bearer oc_sk_capture_demo_key'); assert.equal(req.headers['user-agent'], 'Rock-CRM-AI/0.1');
      json(res, 200, { object: 'list', data: [{ id: 'capture-model', name: 'Capture Model', type: 'chat', capabilities: { tools: { supported: true }, reasoning: { supported: true, effort: ['low', 'high'] } } }] }); return;
    }
    if (req.method === 'POST' && url === '/openai/v1/chat/completions') {
      seen.push({ headers: req.headers, body, url });
      const trailing = Array.isArray(body.messages) && body.messages.at(-1)?.role === 'tool';
      if (trailing) { json(res, 200, { id: 'cap-' + seen.length, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'OpenCode Go キャプチャ応答' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }); return; }
      json(res, 200, { id: 'cap-' + seen.length, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_cap', type: 'function', function: { name: 'get_pipeline_overview', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }); return;
    }
    json(res, 404, { error: 'not found' });
  });
  const created = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'opencode_go', label: 'OpenCode Go キャプチャ', baseUrl: capture.url, apiKey: 'oc_sk_capture_demo_key' }, 201);
  const pid = created.provider.id;
  assert.deepEqual(created.provider.models, [{ id: 'capture-model', name: 'Capture Model', tools: true, efforts: ['low', 'high'] }]);
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'capture-model', effort: 'high' });
  const r1 = await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談は？' }], sessionId: 'session-opencode-0001', historyVersion: 2 });
  assert.equal(r1.answer, 'OpenCode Go キャプチャ応答'); assert.equal(r1.effort, 'high'); assert.equal(seen.length, 2);
  assert.match(seen[0].headers['x-opencode-session'], /^ses_[a-f0-9]{32}$/); assert.equal(seen[0].headers['x-opencode-session'], seen[1].headers['x-opencode-session']);
  for (const s of seen) {
    assert.equal(s.url, '/openai/v1/chat/completions'); assert.equal(s.headers.authorization, 'Bearer oc_sk_capture_demo_key'); assert.equal(s.headers['user-agent'], 'Rock-CRM-AI/0.1');
    assert.equal(s.body.model, 'capture-model'); assert.equal(s.body.reasoning_effort, 'high'); assert.ok(Array.isArray(s.body.tools) && s.body.tools.length >= 5);
  }
  assert.equal(JSON.parse(seen[1].body.messages.at(-1).content).kpi.open_count > 0, true);
  const sid1 = seen[0].headers['x-opencode-session'];
  await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談は？' }], sessionId: 'session-opencode-0002', historyVersion: 2 });
  assert.equal(seen.length, 4); assert.equal(seen[2].headers['x-opencode-session'], seen[3].headers['x-opencode-session']); assert.notEqual(seen[2].headers['x-opencode-session'], sid1);
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'capture-model', effort: 'low' });
  await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談は？' }] });
  assert.equal(seen.at(-1)!.body.reasoning_effort, 'low');
  await ok(USER.director, 'DELETE', '/ai-gateway/assistant');
  await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + pid);

  const go = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'opencode_go', label: 'OpenCode Go ローカル', baseUrl: local.url + '/mock/opencode-go', apiKey: OPENCODE_GO_KEY }, 201);
  assert.equal((await call(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: go.provider.id, model: 'glm-5.3', effort: 'high' })).status, 422, 'model without reasoning rejects Effort');
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: go.provider.id, model: 'glm-5.3', effort: null });
  const auto = await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談は？' }], sessionId: 'session-go-auto-0001' });
  assert.ok(auto.answer.includes('ローカルOpenCode Goモック（model: glm-5.3）からの回答です。'), auto.answer); assert.equal(auto.effort, null);
  await ok(USER.director, 'DELETE', '/ai-gateway/assistant');
  await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + go.provider.id);
});

test('provider key rotation, SSRF and upstream error handling never leak keys', async () => {
  const created = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: '暗号化ローテーション用', baseUrl: local.url + '/mock/openai/v1', apiKey: OPENAI_KEY }, 201);
  const pid = created.provider.id;
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'gpt-5-mini', effort: 'medium' });
  process.env.ROCK_AI_ENCRYPTION_KEY = 'rotated-provider-encryption-key-for-tests-0123456789';
  const overview = await ok(USER.director, 'GET', '/ai-gateway');
  assert.ok(overview.providers[0].keyError.includes('復号できません'));
  assert.equal(overview.assistant.available, false); assert.ok(overview.assistant.error.includes('復号できません'));
  assert.equal((await ok(USER.aoki, 'GET', '/ai-assistant/status')).reason, 'unavailable');
  assert.equal((await chat(USER.aoki, '今月の商談は？')).status, 503);
  assert.equal((await call(USER.director, 'POST', '/ai-gateway/providers/' + pid + '/refresh')).status, 503);
  assert.equal((await call(USER.director, 'DELETE', '/ai-gateway/providers/' + pid)).status, 409, 'still in use');
  await ok(USER.director, 'DELETE', '/ai-gateway/assistant');
  delete process.env.ROCK_AI_ENCRYPTION_KEY;
  await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + pid);

  // Redirects and hangs are mapped safely.
  const redirect = await startCapture((req, res) => { res.writeHead(302, { location: 'http://127.0.0.1:9/other' }); res.end(); });
  const redir = await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', baseUrl: redirect.url + '/v1', apiKey: 'sk-custom-test-key-123456' });
  assert.equal(redir.status, 502); assert.ok(!redir.text.includes('sk-custom-test-key-123456'));
  const hang = await startCapture(() => { /* never responds */ });
  process.env.ROCK_AI_PROVIDER_TIMEOUT_MS = '1000';
  const startedAt = Date.now();
  const timed = await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', baseUrl: hang.url + '/v1', apiKey: 'sk-custom-timeout-key-123456' });
  delete process.env.ROCK_AI_PROVIDER_TIMEOUT_MS;
  assert.equal(timed.status, 504); assert.ok(Date.now() - startedAt < 5000); assert.ok(!timed.text.includes('sk-custom-timeout-key-123456'));
  const serverError = await startCapture((req, res) => { json(res, 500, { error: { message: 'upstream failed' } }); });
  const failed = await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', baseUrl: serverError.url + '/v1', apiKey: 'sk-custom-server-key-123456' });
  assert.equal(failed.status, 502); assert.ok(!failed.text.includes('sk-custom-server-key-123456'));

  // Production private-host policy rejects internal provider targets unless explicitly allowlisted.
  process.env.ROCK_ENV = 'production'; process.env.ROCK_AI_ENCRYPTION_KEY = 'production-provider-test-encryption-key-0123456789';
  const privateHost = await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', baseUrl: 'https://10.0.0.5/v1', apiKey: 'sk-custom-private-key-123456' });
  assert.equal(privateHost.status, 422); assert.ok(privateHost.text.includes('ROCK_AI_ALLOWED_HOSTS'));
  process.env.ROCK_ENV = 'test'; delete process.env.ROCK_AI_ENCRYPTION_KEY;
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).providers.length, 0);
});

test('switching between LiteLLM virtual-key route and provider route revokes old keys and keeps Effort', async () => {
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 5 });
  const provider = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: '切替用ChatGPT', baseUrl: local.url + '/mock/openai/v1', apiKey: OPENAI_KEY }, 201);
  const litellm = await ok(USER.director, 'PUT', '/ai-gateway/assistant', { model: 'rock-fast', effort: 'medium' });
  assert.deepEqual([litellm.assistant.route, litellm.assistant.available, litellm.assistant.effort], ['litellm', true, 'medium']);
  assert.equal((await assistantKeys()).length, 1);
  const legacyReply = await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談は？' }] });
  assert.ok(legacyReply.answer.includes('ローカル互換API（model: rock-fast）'), legacyReply.answer);
  const legacyAudit = (await db.read((q) => q("select detail from rock.audit_event where action = 'ai_assistant.chat' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.equal(legacyAudit.detail.route, 'litellm'); assert.equal(legacyAudit.detail.effort, 'medium');

  const switched = await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: provider.provider.id, model: 'gpt-5-mini', effort: 'high' });
  assert.equal(switched.assistant.route, 'provider'); assert.equal(switched.assistant.available, true); assert.equal(switched.oldKeyRevoked, true);
  assert.equal((await assistantKeys()).length, 0, 'legacy LiteLLM virtual key revoked when moving to provider route');
  const gwRow = (await db.read((q) => q('select assistant_model, assistant_key_cipher, assistant_key_alias from rock.ai_gateway_settings'))).rows[0] as any;
  assert.deepEqual([gwRow.assistant_model, gwRow.assistant_key_cipher, gwRow.assistant_key_alias], [null, null, null]);
  const cfg = (await db.read((q) => q('select route, provider_id, model, effort from rock.ai_assistant_config'))).rows[0] as any;
  assert.deepEqual([cfg.route, cfg.provider_id, cfg.model, cfg.effort], ['provider', provider.provider.id, 'gpt-5-mini', 'high']);

  const back = await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'litellm', model: 'rock-reasoning', effort: 'low' });
  assert.equal(back.assistant.route, 'litellm'); assert.equal(back.assistant.effort, 'low'); assert.equal((await assistantKeys()).length, 1);
  const status = await ok(USER.aoki, 'GET', '/ai-assistant/status');
  assert.deepEqual([status.available, status.route, status.model, status.effort, status.providerLabel], [true, 'litellm', 'rock-reasoning', 'low', null]);
  await ok(USER.director, 'DELETE', '/ai-gateway/assistant');
  assert.equal((await assistantKeys()).length, 0);
  assert.equal((await ok(USER.aoki, 'GET', '/ai-assistant/status')).reason, 'not_configured');
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).providers[0].inUse, false);
  await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + provider.provider.id);
});

test('provider security: destination changes require a new key, URL smuggling is rejected, label-only updates preserve credentials and DNS safety rejects private/rebound targets', async () => {
  assert.equal(isPublicAddress('93.184.216.34'), true);
  assert.equal(isPublicAddress('2606:2800:220:1:248:1893:25c8:1946'), true);
  for (const bad of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::', '::7f00:1', 'fec0::1', '2001:db8::1', '2001:11::1', '2001:1f::1', '2001:21::1', '2001:2f::1', '3fff::1', '3fff:0fff::1', 'not-an-ip']) assert.equal(isPublicAddress(bad), false, bad);
  let lookupCalls = 0;
  await assert.rejects(() => safeRequest('https://rebind.example/v1/models', { timeoutMs: 1000, maxBytes: 1024, lookupImpl: ((_host: string, _opts: any, cb: any) => { lookupCalls++; cb(null, [{ address: '127.0.0.1', family: 4 }]); }) as any }), (e: any) => e instanceof UnsafeProviderHostError);
  await assert.rejects(() => safeRequest('https://rebind.example/v1/models', { timeoutMs: 1000, maxBytes: 1024, lookupImpl: ((_host: string, _opts: any, cb: any) => { lookupCalls++; cb(null, [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }]); }) as any }), (e: any) => e instanceof UnsafeProviderHostError);
  assert.equal(lookupCalls, 2, 'private DNS answers are rejected in the lookup hook before any connection is attempted');

  for (const badUrl of [
    'http://127.0.0.1:4010/mock/openai/v1?', 'http://127.0.0.1:4010/mock/openai/v1#', 'https://user@example.com/v1', 'https://:@example.com/v1', 'https://exa\tmple.com/v1', 'https://example.com/v1\n',
  ]) assert.equal((await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', label: '不正URL-' + badUrl.slice(0, 12), baseUrl: badUrl, apiKey: 'sk-custom-invalid-url-123456' })).status, 422, JSON.stringify(badUrl));
  assert.equal((await call(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', apiKey: 'sk-local-openai-bad\nkey', baseUrl: local.url + '/mock/openai/v1' })).status, 422, 'control characters in API keys are rejected');

  let hits = 0;
  const target = await startCapture((req, res) => { hits++; json(res, 200, { object: 'list', data: [{ id: 'capture-model', name: 'Capture', type: 'chat' }] }); });
  let evilHits = 0;
  const evil = await startCapture((req, res) => { evilHits++; json(res, 200, { object: 'list', data: [{ id: 'capture-evil', name: 'Evil', type: 'chat' }] }); });
  const created = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', label: '安全更新テスト', baseUrl: target.url + '/v1', apiKey: 'sk-custom-safe-key-123456' }, 201);
  const pid = created.provider.id; assert.equal(hits, 1);
  const exfil = await call(USER.director, 'PUT', '/ai-gateway/providers/' + pid, { baseUrl: evil.url + '/v1' });
  assert.equal(exfil.status, 422); assert.match(exfil.body.error, /新しいAPIキー/); assert.equal(evilHits, 0, 'changing baseUrl without a new key never sends the stored key to the new host');
  const labelOnly = await ok(USER.director, 'PUT', '/ai-gateway/providers/' + pid, { label: '安全更新テスト（改名）' });
  assert.equal(hits, 1, 'label-only update does not call the provider'); assert.equal(labelOnly.provider.label, '安全更新テスト（改名）'); assert.equal(labelOnly.provider.keyLast4, '3456'); assert.deepEqual(labelOnly.provider.models.map((m: any) => m.id), ['capture-model']);
  const sameUrl = await ok(USER.director, 'PUT', '/ai-gateway/providers/' + pid, { baseUrl: target.url + '/v1/', label: '安全更新テスト2' });
  assert.equal(hits, 1, 'same canonical baseUrl with no new key does not fetch or leak the stored key'); assert.equal(sameUrl.provider.baseUrl, target.url + '/v1'); assert.equal(sameUrl.provider.keyLast4, '3456');
  const rotated = await ok(USER.director, 'PUT', '/ai-gateway/providers/' + pid, { baseUrl: evil.url + '/v1', apiKey: 'sk-custom-rotated-key-7890' });
  assert.equal(evilHits, 1); assert.equal(rotated.provider.baseUrl, evil.url + '/v1'); assert.equal(rotated.provider.keyLast4, '7890'); assert.deepEqual(rotated.provider.models.map((m: any) => m.id), ['capture-evil']);
  assert.equal((await call(USER.director, 'PUT', '/ai-gateway/providers/' + pid, { apiKey: 'sk-custom-bad\tkey-123456' })).status, 422);
  await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + pid);
});

test('OpenAI reasoning models use the Responses API for tools and Effort, non-reasoning models keep Chat Completions, and tool/Effort conflicts are mapped to an actionable message', async () => {
  const responses: any[] = []; let chatHits = 0;
  const capture = await startCapture((req, res, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') {
      json(res, 200, { object: 'list', data: [{ id: 'gpt-6.1-terra', object: 'model', owned_by: 'openai' }, { id: 'gpt-4.1-mini', object: 'model', owned_by: 'openai' }, { id: 'babbage-002', object: 'model', owned_by: 'openai' }, { id: 'davinci-002', object: 'model', owned_by: 'openai' }, { id: 'gpt-3.5-turbo-instruct', object: 'model', owned_by: 'openai' }, { id: 'o3-deep-research', object: 'model', owned_by: 'openai' }, { id: 'gpt-5-search-api', object: 'model', owned_by: 'openai' }] }); return;
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      chatHits++;
      if (body.model === 'gpt-4.1-mini') { json(res, 200, { id: 'chat-nonreason', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'Chat Completions経由の回答です' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 } }); return; }
      json(res, 400, { error: { message: "On this model, function tools conflict with the requested 'reasoning_effort' in Chat Completions. To disable reasoning in Chat, set 'reasoning_effort' to 'none'.", type: 'invalid_request_error', param: 'reasoning_effort', code: null } }); return;
    }
    if (req.method === 'POST' && url === '/v1/responses') {
      responses.push({ headers: req.headers, body });
      assert.equal(req.headers.authorization, 'Bearer sk-local-openai-demo-key');
      assert.equal(req.headers['user-agent'], 'Rock-CRM-AI/0.1');
      assert.equal(body.model, 'gpt-6.1-terra'); assert.equal(body.store, false);
      assert.ok(typeof body.instructions === 'string' && body.instructions.length > 100);
      assert.deepEqual(body.tools.map((t: any) => t.name), ['get_pipeline_overview', 'search_deals', 'get_deal_details', 'list_tasks', 'search_accounts']);
      assert.ok(body.tools.every((t: any) => t.type === 'function' && !('function' in t) && t.strict === false));
      const hasToolOutput = Array.isArray(body.input) && body.input.some((i: any) => i.type === 'function_call_output');
      if (!hasToolOutput) {
        json(res, 200, { id: 'resp_1', object: 'response', status: 'completed', model: 'gpt-6.1-terra', output: [
          { type: 'message', id: 'msg_pre_1', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: '確認します。', annotations: [] }] },
          { type: 'reasoning', id: 'rs_test_1', summary: [{ type: 'summary_text', text: '確認中' }], extraReasoningField: 'kept' },
          { type: 'function_call', id: 'fc_test_1', call_id: 'call_resp_1', name: 'get_pipeline_overview', arguments: '{}', status: 'completed' },
        ], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }); return;
      }
      const input = body.input;
      const preIdx = input.findIndex((i: any) => i.type === 'message' && i.id === 'msg_pre_1');
      const reasoningIdx = input.findIndex((i: any) => i.type === 'reasoning' && i.id === 'rs_test_1');
      const callIdx = input.findIndex((i: any) => i.type === 'function_call' && i.id === 'fc_test_1');
      const outIdx = input.findIndex((i: any) => i.type === 'function_call_output' && i.call_id === 'call_resp_1');
      assert.ok(preIdx > 0 && preIdx < reasoningIdx && reasoningIdx < callIdx && callIdx < outIdx, 'all output items are passed back in original order before tool output');
      assert.equal(input[preIdx].phase, 'commentary'); assert.deepEqual(input[preIdx].content[0], { type: 'output_text', text: '確認します。', annotations: [] });
      assert.equal(input[reasoningIdx].extraReasoningField, 'kept');
      assert.equal(input[callIdx].call_id, 'call_resp_1'); assert.equal(input[callIdx].status, 'completed');
      const out = input.find((i: any) => i.type === 'function_call_output' && i.call_id === 'call_resp_1');
      assert.ok(out && JSON.parse(out.output).kpi.open_count > 0, 'tool output from the real CRM handler is sent to the model');
      json(res, 200, { id: 'resp_2', object: 'response', status: 'completed', model: 'gpt-6.1-terra', output: [
        { type: 'reasoning', id: 'rs_test_2', summary: [] },
        { type: 'message', id: 'msg_test_commentary', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: '確認結果をまとめます。', annotations: [] }] },
        { type: 'message', id: 'msg_test_2', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'Responses API経由の回答です', annotations: [] }] },
      ], usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27 } }); return;
    }
    json(res, 404, { error: 'not found' });
  });
  const provider = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: 'ChatGPT Responses検証', baseUrl: capture.url + '/v1', apiKey: 'sk-local-openai-demo-key' }, 201);
  const pid = provider.provider.id;
  assert.deepEqual(provider.provider.models.map((m: any) => m.id).sort(), ['gpt-4.1-mini', 'gpt-6.1-terra'], 'legacy completion-only OpenAI models are filtered out');
  assert.deepEqual(provider.provider.models.find((m: any) => m.id === 'gpt-6.1-terra').efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(provider.provider.models.find((m: any) => m.id === 'gpt-4.1-mini').efforts, []);
  const nonToolFiltered = parseProviderModels([{ id: 'chat-latest', name: 'chat-latest', tools: true, efforts: ['minimal'] }, { id: 'o3-deep-research', tools: true, efforts: [] }, { id: 'gpt-5-search-api', tools: true, efforts: [] }], 'openai');
  assert.deepEqual(nonToolFiltered, [{ id: 'chat-latest', name: 'chat-latest', tools: true, efforts: [] }], 'research/search models are filtered out; chat-latest remains without Effort candidates');
  // Pure capability mapping + stale cache normalization (an older build stored minimal/low/medium/high for gpt-6.1-terra).
  assert.deepEqual(openaiEffortsFor('gpt-5-mini'), ['minimal', 'low', 'medium', 'high']);
  assert.deepEqual(openaiEffortsFor('gpt-5.1'), ['low', 'medium', 'high']);
  assert.deepEqual(openaiEffortsFor('gpt-5.4'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(openaiEffortsFor('gpt-5.6-terra'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(openaiEffortsFor('gpt-6.1-terra'), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(openaiEffortsFor('gpt-5.2-pro'), ['medium', 'high', 'xhigh']);
  assert.deepEqual(openaiEffortsFor('gpt-5.4-pro'), ['medium', 'high', 'xhigh']);
  assert.deepEqual(openaiEffortsFor('gpt-5-pro'), ['high']);
  for (const noEffort of ['gpt-5-chat-latest', 'o3-deep-research', 'gpt-5-search-api']) assert.deepEqual(openaiEffortsFor(noEffort), [], noEffort);
  assert.deepEqual(openaiEffortsFor('o3'), ['low', 'medium', 'high']);
  assert.deepEqual(openaiEffortsFor('gpt-7-preview'), ['low', 'medium', 'high'], 'unknown future reasoning models use a conservative set');
  assert.equal(isOpenAiReasoningModel('gpt-7-preview'), true); assert.equal(isOpenAiReasoningModel('gpt-4.1-mini'), false);
  assert.deepEqual(parseProviderModels([{ id: 'gpt-6.1-terra', name: 'gpt-6.1-terra', tools: true, efforts: ['minimal', 'low', 'medium', 'high'] }], 'openai')[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max'], 'old cached OpenAI effort lists are corrected on read');
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'gpt-6.1-terra', effort: 'low' });
  const reply = await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談状況は？' }], sessionId: 'responses-session-0001' });
  assert.equal(reply.answer, 'Responses API経由の回答です'); assert.equal(reply.effort, 'low'); assert.deepEqual(reply.steps.map((s: any) => s.name), ['get_pipeline_overview']);
  assert.deepEqual([reply.usage.promptTokens, reply.usage.completionTokens, reply.usage.totalTokens], [30, 12, 42]);
  assert.equal(chatHits, 0, 'reasoning-capable OpenAI models do not use Chat Completions for tools');
  assert.equal(responses.length, 2); assert.deepEqual(responses[0].body.reasoning, { effort: 'low' });
  assert.equal(responses[0].body.input.length, 1);
  const chatAudit = (await db.read((q) => q("select detail from rock.audit_event where action = 'ai_assistant.chat' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.equal(chatAudit.detail.apiStyle, 'responses'); assert.equal(chatAudit.detail.effort, 'low');

  // Auto (no effort) omits reasoning entirely; the model still gets Responses API tools.
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'gpt-6.1-terra', effort: null });
  await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談状況は？' }] });
  assert.equal(responses.length, 4); assert.equal('reasoning' in responses[2].body, false, 'auto effort omits reasoning instead of forcing none for Responses API');
  // Non-reasoning OpenAI models keep using Chat Completions.
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'gpt-4.1-mini', effort: null });
  const plain = await ok(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: 'こんにちは' }] });
  assert.equal(plain.answer, 'Chat Completions経由の回答です'); assert.equal(chatHits, 1); assert.equal(responses.length, 4);
  await ok(USER.director, 'DELETE', '/ai-gateway/assistant'); await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + pid);

  // A Chat Completions provider that rejects reasoning_effort with tools gets an actionable, secret-free message.
  const conflictServer = await startCapture((req, res, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') { json(res, 200, { object: 'list', data: [{ id: 'conflict-model', type: 'chat' }] }); return; }
    if (req.method === 'POST' && url === '/v1/chat/completions') { json(res, 400, { error: { message: "On this model, function tools conflict with the requested 'reasoning_effort' in Chat Completions. To disable reasoning in Chat, set 'reasoning_effort' to 'none'.", type: 'invalid_request_error', param: 'reasoning_effort', code: null } }); return; }
    json(res, 404, { error: 'not found' });
  });
  const custom = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', label: '競合エラー検証', baseUrl: conflictServer.url + '/v1', apiKey: 'sk-custom-conflict-key-123456' }, 201);
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: custom.provider.id, model: 'conflict-model', effort: 'high' });
  const conflict = await call(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '今月の商談状況は？' }] });
  assert.equal(conflict.status, 502); assert.match(conflict.body.error, /Chat Completionsでツール呼び出しと推論Effortを併用できません/); assert.match(conflict.body.error, /OpenAI公式プロバイダー/); assert.match(conflict.body.error, /別のモデル/);
  assert.ok(!conflict.text.includes('sk-custom-conflict-key-123456') && !conflict.text.includes('On this model'));
  await ok(USER.director, 'DELETE', '/ai-gateway/assistant'); await ok(USER.director, 'DELETE', '/ai-gateway/providers/' + custom.provider.id);
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).providers.length, 0);
});

test('assistant model-call timeouts scale with Effort and total timeout is bounded', () => {
  const prevCall = process.env.ROCK_AI_ASSISTANT_TIMEOUT_MS; const prevTotal = process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS;
  delete process.env.ROCK_AI_ASSISTANT_TIMEOUT_MS; delete process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS;
  try {
    assert.equal(assistantTimeoutMs(null), 60_000);
    assert.equal(assistantTimeoutMs('minimal'), 60_000);
    assert.equal(assistantTimeoutMs('low'), 60_000);
    assert.equal(assistantTimeoutMs('medium'), 90_000);
    assert.equal(assistantTimeoutMs('high'), 180_000);
    assert.equal(assistantTimeoutMs('xhigh'), 240_000);
    assert.equal(assistantTimeoutMs('max'), 300_000);
    assert.equal(assistantTotalTimeoutMs(), 360_000);
    process.env.ROCK_AI_ASSISTANT_TIMEOUT_MS = '1500'; assert.equal(assistantTimeoutMs('max'), 1500, 'explicit per-call override still wins');
    process.env.ROCK_AI_ASSISTANT_TIMEOUT_MS = '999999'; assert.equal(assistantTimeoutMs('low'), 60_000, 'out-of-range env falls back to Effort default');
    process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS = '5000'; assert.equal(assistantTotalTimeoutMs(), 5000);
    process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS = '1000'; assert.equal(assistantTotalTimeoutMs(), 1000);
    process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS = '10'; assert.equal(assistantTotalTimeoutMs(), 360_000, 'out-of-range total env falls back to default');
  } finally {
    if (prevCall === undefined) delete process.env.ROCK_AI_ASSISTANT_TIMEOUT_MS; else process.env.ROCK_AI_ASSISTANT_TIMEOUT_MS = prevCall;
    if (prevTotal === undefined) delete process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS; else process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS = prevTotal;
  }
});

test('provider assistant disable rejects a concurrent configuration change with 409 and preserves the newer setting', async () => {
  const created = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: '無効化競合検証', baseUrl: local.url + '/mock/openai/v1', apiKey: OPENAI_KEY }, 201);
  const pid = created.provider.id;
  try {
    await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model: 'gpt-5-mini', effort: 'high' });
    let enteredResolve!: () => void; const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseHold!: () => void; const hold = new Promise<void>((resolve) => { releaseHold = resolve; });
    const tx = db.write(async (q) => {
      const updated = await q("update rock.ai_assistant_config set model = 'gpt-5', effort = 'medium', updated_at = now() where route = 'provider' returning tenant_id");
      assert.equal(updated.rows.length, 1);
      enteredResolve();
      await hold;
    });
    await entered;
    const pending = call(USER.director, 'DELETE', '/ai-gateway/assistant');
    let early: Awaited<typeof pending> | null = null; void pending.then((value) => { early = value; });
    let waitingOnRowLock = false;
    const waitDeadline = Date.now() + 3000;
    while (Date.now() < waitDeadline && !early) {
      const waiting = (await db.read((q) => q("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query ilike '%ai_assistant_config%' and pid <> pg_backend_pid()"))).rows[0] as { n?: number } | undefined;
      if (Number(waiting?.n) > 0) { waitingOnRowLock = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    releaseHold();
    await tx;
    const res = early ?? await pending;
    assert.equal(waitingOnRowLock, true, 'DELETE blocks on the held row lock before the concurrent update commits');
    assert.equal(res.status, 409, 'stale provider disable is rejected: ' + res.text);
    const cfg = (await db.read((q) => q("select route, provider_id, model, effort from rock.ai_assistant_config where route = 'provider'"))).rows[0] as any;
    assert.deepEqual([cfg.route, cfg.provider_id, cfg.model, cfg.effort], ['provider', pid, 'gpt-5', 'medium'], 'the newer concurrent configuration is not deleted');
  } finally {
    await call(USER.director, 'DELETE', '/ai-gateway/assistant');
    await call(USER.director, 'DELETE', '/ai-gateway/providers/' + pid);
  }
});

test('assistant total time budget bounds a slow provider call and returns 504', async () => {
  const slow = await startCapture((req, res, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') { json(res, 200, { object: 'list', data: [{ id: 'slow-model', type: 'chat' }] }); return; }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) json(res, 200, { model: 'slow-model', choices: [{ index: 0, message: { role: 'assistant', content: 'too late' }, finish_reason: 'stop' }] }); }, 3000);
      timer.unref(); req.on('close', () => clearTimeout(timer)); return;
    }
    json(res, 404, { error: 'not found' });
  });
  const provider = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', label: '全体タイムアウト検証', baseUrl: slow.url + '/v1', apiKey: 'sk-custom-total-timeout-1234' }, 201);
  const prevTotal = process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS;
  try {
    await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: provider.provider.id, model: 'slow-model', effort: null });
    process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS = '1000';
    const started = Date.now();
    const res = await call(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '遅い応答を返して' }] });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 504, res.text); assert.match(res.body.error, /タイムアウト/);
    assert.ok(elapsed < 2600, 'total time budget aborts well before the slow provider finishes (elapsed ' + elapsed + 'ms)');
  } finally {
    if (prevTotal === undefined) delete process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS; else process.env.ROCK_AI_ASSISTANT_TOTAL_TIMEOUT_MS = prevTotal;
    await call(USER.director, 'DELETE', '/ai-gateway/assistant');
    await call(USER.director, 'DELETE', '/ai-gateway/providers/' + provider.provider.id);
  }
});

test('aborting the client chat request closes the upstream provider request', async () => {
  let upstreamAborted = false; let chatHits = 0;
  let seenResolve!: () => void; const seen = new Promise<void>((resolve) => { seenResolve = resolve; });
  const upstream = await startCapture((req, res, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') { json(res, 200, { object: 'list', data: [{ id: 'abort-model', type: 'chat' }] }); return; }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      chatHits += 1; seenResolve();
      res.on('close', () => { if (!res.writableEnded) upstreamAborted = true; });
      const timer = setTimeout(() => { if (!res.destroyed && !res.writableEnded) json(res, 200, { model: 'abort-model', choices: [{ index: 0, message: { role: 'assistant', content: 'too late' }, finish_reason: 'stop' }] }); }, 3000);
      timer.unref(); req.on('close', () => clearTimeout(timer)); return;
    }
    json(res, 404, { error: 'not found' });
  });
  const provider = await ok(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', label: '中断検証', baseUrl: upstream.url + '/v1', apiKey: 'sk-custom-abort-key-123456' }, 201);
  try {
    await ok(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: provider.provider.id, model: 'abort-model', effort: null });
    const ac = new AbortController();
    const pending = Promise.resolve(app.request('/api/ai-assistant/chat', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki }, body: JSON.stringify({ messages: [{ role: 'user', content: '切断テスト' }] }), signal: ac.signal })).catch((error: unknown) => ({ abortedError: error }));
    await Promise.race([seen, new Promise((_, reject) => setTimeout(() => reject(new Error('upstream was never reached')), 1500))]);
    ac.abort();
    await pending;
    const deadline = Date.now() + 1500;
    while (!upstreamAborted && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(chatHits, 1);
    assert.equal(upstreamAborted, true, 'upstream socket is closed after the browser aborts');
    let auditStatus: unknown = null;
    const auditDeadline = Date.now() + 1000;
    while (auditStatus !== 499 && Date.now() < auditDeadline) {
      const row = (await db.read((q) => q("select detail from rock.audit_event where action = 'ai_assistant.chat' and outcome = 'failure' order by id desc limit 1"))).rows[0] as any;
      auditStatus = row?.detail?.status ?? null;
      if (auditStatus !== 499) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(auditStatus, 499, 'aborted request is audited as a failed 499 request');
  } finally {
    await call(USER.director, 'DELETE', '/ai-gateway/assistant');
    await call(USER.director, 'DELETE', '/ai-gateway/providers/' + provider.provider.id);
  }
});
