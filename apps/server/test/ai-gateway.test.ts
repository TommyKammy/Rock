import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { startLocalLiteLlmServer, type StartedLocalLiteLlm } from '../src/litellm-local.ts';

const DB = 'rock_mvp_test_ai_gateway';
const ADMIN_KEY = 'sk-test-admin-key';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let local: StartedLocalLiteLlm;
before(async () => {
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  local = await startLocalLiteLlmServer({ port: 0, adminKey: ADMIN_KEY, seedDemoData: false });
});
after(async () => { await db.close(); await local.close(); });
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const ok = async (user: string, method: string, path: string, body?: unknown, status = 200) => { const r = await call(user, method, path, body); assert.equal(r.status, status, method + ' ' + path + ' -> ' + r.status + ' ' + r.text); return r.body; };
const raw = (method: string, path: string, token: string, body?: unknown) => fetch(local.url + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('AI gateway: admin-only settings, encrypted admin key, validation and safe updates', async () => {
  assert.equal((await call(null, 'GET', '/ai-gateway')).status, 401);
  assert.equal((await call(USER.aoki, 'GET', '/ai-gateway')).status, 403);
  assert.equal((await call(USER.east, 'GET', '/ai-gateway')).status, 403);
  const initial = await ok(USER.director, 'GET', '/ai-gateway');
  assert.deepEqual([initial.configured, initial.settings.hasAdminKey, initial.settings.monthlyBudgetUsd, initial.models.length, initial.keys.length, initial.usage.totalSpendUsd], [false, false, null, 0, 0, 0]);
  for (const bad of [
    { baseUrl: 'ftp://127.0.0.1:4000' }, { baseUrl: 'http://user:pass@127.0.0.1:4000' }, { baseUrl: 'http://127.0.0.1:4000/?x=1' }, { baseUrl: 'http://127.0.0.1:4000/#x' },
    { baseUrl: local.url, monthlyBudgetUsd: -1 }, { baseUrl: local.url, monthlyBudgetUsd: 1_000_001 }, { baseUrl: local.url, adminKey: 'short' },
    { baseUrl: local.url, adminKey: 'sk-12345678', clearAdminKey: true }, { baseUrl: local.url, extra: true }, { baseUrl: local.url, clearAdminKey: 'yes' },
  ]) assert.equal((await call(USER.director, 'PUT', '/ai-gateway/settings', bad)).status, 422, JSON.stringify(bad));
  const saved = await call(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url + '/', adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual([saved.body.settings.baseUrl, saved.body.settings.hasAdminKey, saved.body.settings.adminKeyLast4, saved.body.settings.monthlyBudgetUsd], [local.url, true, '-key', 2.5]);
  assert.ok(!saved.text.includes(ADMIN_KEY), 'raw admin key is never returned');
  const row = (await db.read((q) => q('select admin_key_cipher, admin_key_last4, monthly_budget_usd from rock.ai_gateway_settings'))).rows[0] as any;
  assert.ok(row.admin_key_cipher.startsWith('v1.')); assert.ok(!row.admin_key_cipher.includes(ADMIN_KEY), 'admin key encrypted at rest');
  assert.equal(row.admin_key_last4, '-key');
  const audit = (await db.read((q) => q("select detail from rock.audit_event where action='ai_gateway.settings_update' and outcome='success' order by id desc limit 1"))).rows[0];
  assert.ok(!JSON.stringify(audit.detail).includes(ADMIN_KEY)); assert.equal(audit.detail.adminKeyChanged, true);
  // Update budget only: existing key is preserved.
  const budgetOnly = await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, monthlyBudgetUsd: 2.5 });
  assert.equal(budgetOnly.settings.hasAdminKey, true); assert.equal(budgetOnly.settings.adminKeyLast4, '-key');
  // Clearing the key removes it; connection overview reports the missing key without calling LiteLLM.
  const cleared = await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, clearAdminKey: true, monthlyBudgetUsd: 2.5 });
  assert.equal(cleared.settings.hasAdminKey, false);
  const noKeyOverview = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(noKeyOverview.connection.connected, false); assert.ok(noKeyOverview.connection.error.includes('管理者キー'));
  // Save again for the remaining tests; response and audit must stay secret-free.
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
});

test('local compatible API implements the LiteLLM HTTP contract (health, model info, auth errors, key lifecycle)', async () => {
  const live = await raw('GET', '/health/liveliness', ''); assert.equal(live.status, 200); assert.deepEqual(await live.json(), { status: 'healthy' });
  const unauth = await raw('GET', '/model/info', 'sk-wrong'); assert.equal(unauth.status, 401); const ue = (await unauth.json()) as any; assert.equal(typeof ue.error.message, 'string'); assert.equal(ue.error.code, 401);
  const info = await raw('GET', '/model/info', ADMIN_KEY); assert.equal(info.status, 200); const ij = (await info.json()) as any;
  assert.ok(Array.isArray(ij.data) && ij.data.length === 3); assert.ok(ij.data.every((m: any) => typeof m.model_name === 'string' && typeof m.litellm_params?.model === 'string' && typeof m.model_info?.id === 'string'));
  const gen = await raw('POST', '/key/generate', ADMIN_KEY, { key_alias: 'Contract Test', models: ['rock-fast'], max_budget: 1.25, budget_duration: '30d', duration: '7d', rpm_limit: 60 }); assert.equal(gen.status, 200); const g = (await gen.json()) as any;
  assert.match(g.key, /^sk-local-[0-9a-f]{36}$/); assert.equal(g.key_alias, 'Contract Test'); assert.equal(g.token.startsWith('tok_'), true); assert.equal(g.max_budget, 1.25); assert.equal(g.budget_duration, '30d'); assert.ok(g.expires);
  const list = await raw('GET', '/key/list?return_full_object=true&page=1&size=100', ADMIN_KEY); assert.equal(list.status, 200); const lj = (await list.json()) as any;
  const found = lj.keys.find((k: any) => k.token === g.token); assert.ok(found); assert.equal(found.key_alias, 'Contract Test'); assert.deepEqual(found.models, ['rock-fast']); assert.equal(found.max_budget, 1.25); assert.equal(found.key_prefix, g.key.slice(-4));
  const models = await raw('GET', '/v1/models', g.key); assert.equal(models.status, 200); const mj = (await models.json()) as any; assert.deepEqual(mj.data.map((m: any) => m.id), ['rock-fast']);
  const del = await raw('POST', '/key/delete', ADMIN_KEY, { keys: [g.token] }); assert.equal(del.status, 200); const dj = (await del.json()) as any; assert.equal(dj.deleted_count, 1);
  const infoAfter = await raw('GET', '/key/info?key=' + encodeURIComponent(g.token), ADMIN_KEY); assert.equal(infoAfter.status, 404);
});

test('AI gateway overview, virtual keys, spend logs, budget states and revocation work end-to-end', async () => {
  const overview = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(overview.configured, true); assert.equal(overview.connection.connected, true); assert.equal(typeof overview.connection.latencyMs, 'number'); assert.equal(overview.connection.error, null);
  assert.deepEqual(overview.models.map((m: any) => m.name).sort(), ['rock-embedding', 'rock-fast', 'rock-reasoning']);
  assert.equal(overview.keys.length, 0); assert.equal(overview.usage.totalSpendUsd, 0); assert.equal(overview.usage.monthlyBudgetUsd, 2.5);
  assert.ok(!JSON.stringify(overview).includes(ADMIN_KEY));
  // Key validation.
  for (const bad of [{}, { alias: 'x', models: ['nope'] }, { alias: 'x', maxBudgetUsd: -1 }, { alias: 'x', budgetDuration: '2w' }, { alias: 'x', expiresDays: 0 }, { alias: 'x', rpmLimit: 1.5 }, { alias: 'x', surplus: 1 }]) {
    assert.equal((await call(USER.director, 'POST', '/ai-gateway/keys', bad)).status, 422, JSON.stringify(bad));
  }
  assert.equal((await call(USER.aoki, 'POST', '/ai-gateway/keys', { alias: 'forbidden' })).status, 403);
  // Create key 1 with model restriction, budget and expiry.
  const key1 = await ok(USER.director, 'POST', '/ai-gateway/keys', { alias: 'Sales Bot', models: ['rock-fast'], maxBudgetUsd: 0.01, budgetDuration: '30d', expiresDays: 30, rpmLimit: 60 }, 201);
  assert.match(key1.key, /^sk-local-/); assert.equal(key1.token.startsWith('tok_'), true); assert.equal(key1.alias, 'Sales Bot'); assert.ok(key1.notice.includes('この画面でのみ'));
  let overview1 = await ok(USER.director, 'GET', '/ai-gateway'); assert.equal(overview1.keys.length, 1);
  assert.deepEqual([overview1.keys[0].alias, overview1.keys[0].models, overview1.keys[0].spendUsd, overview1.keys[0].maxBudgetUsd, overview1.keys[0].budgetDuration, overview1.keys[0].status], ['Sales Bot', ['rock-fast'], 0, 0.01, '30d', 'active']);
  // Usage: two successful chat completions with the issued virtual key increase key spend, logs and model breakdown.
  const chat = await raw('POST', '/v1/chat/completions', key1.key, { model: 'rock-fast', messages: [{ role: 'user', content: '週次の商談レビューを要約して' }] });
  assert.equal(chat.status, 200); const cj = (await chat.json()) as any; assert.equal(cj.object, 'chat.completion'); assert.ok(cj.usage.total_tokens > 0); assert.ok(cj.choices[0].message.content.includes('rock-fast'));
  await sleep(5);
  const chat2 = await raw('POST', '/v1/chat/completions', key1.key, { model: 'rock-fast', messages: [{ role: 'user', content: '次の一手を提案して' }] }); assert.equal(chat2.status, 200);
  const wrongModel = await raw('POST', '/v1/chat/completions', key1.key, { model: 'rock-reasoning', messages: [{ role: 'user', content: 'x' }] }); assert.equal(wrongModel.status, 403);
  let overview2 = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(overview2.usage.totalRequests, 2); assert.ok(overview2.usage.totalSpendUsd > 0); assert.ok(overview2.usage.totalTokens > 0);
  assert.ok(overview2.keys[0].spendUsd > 0); assert.equal(overview2.usage.logs.length, 2); assert.equal(overview2.usage.logs[0].keyAlias, 'Sales Bot');
  assert.deepEqual([overview2.usage.byModel[0].model, overview2.usage.byModel[0].requests], ['rock-fast', 2]); assert.equal(overview2.usage.byKey[0].alias, 'Sales Bot');
  assert.ok(overview2.usage.budgetUsedPct > 0 && overview2.usage.budgetUsedPct < 100); assert.ok(overview2.usage.budgetRemainingUsd < 2.5); assert.equal(overview2.usage.overBudget, false);
  // Per-key max budget is enforced by the local compatible API.
  const tiny = await ok(USER.director, 'POST', '/ai-gateway/keys', { alias: 'Tiny Budget', models: ['rock-fast'], maxBudgetUsd: 0.00003 }, 201);
  const t1 = await raw('POST', '/v1/chat/completions', tiny.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'hi' }] });
  if (t1.status === 200) { const t2 = await raw('POST', '/v1/chat/completions', tiny.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'hi' }] }); assert.equal(t2.status, 429); const tj = (await t2.json()) as any; assert.equal(tj.error.type, 'budget_exceeded'); }
  else assert.equal(t1.status, 429);
  // Revoke key 1: removed from list and rejected by chat completions; audit contains no raw key.
  const revoked = await ok(USER.director, 'POST', '/ai-gateway/keys/revoke', { token: key1.token });
  assert.deepEqual(revoked, { revoked: true });
  const afterRevoke = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(afterRevoke.keys.some((k: any) => k.token === key1.token), false);
  const rejected = await raw('POST', '/v1/chat/completions', key1.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'after revoke' }] }); assert.equal(rejected.status, 401);
  assert.equal((await call(USER.director, 'POST', '/ai-gateway/keys/revoke', {})).status, 422);
  const audits = (await db.read((q) => q("select action, detail from rock.audit_event where action like 'ai_gateway.%' and outcome='success' order by id"))).rows;
  assert.ok(audits.some((a) => a.action === 'ai_gateway.key_create')); assert.ok(audits.some((a) => a.action === 'ai_gateway.key_revoke'));
  assert.ok(!JSON.stringify(audits).includes(key1.key), 'raw virtual key is never audited'); assert.ok(!JSON.stringify(audits).includes(ADMIN_KEY));
  // Monthly budget state: lowering it below spend flips overBudget and leaves a negative remainder.
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, monthlyBudgetUsd: 0 });
  const over = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(over.usage.monthlyBudgetUsd, 0); assert.equal(over.usage.overBudget, true); assert.ok(over.usage.budgetRemainingUsd < 0);
  // Restore a normal budget for the shared demo state.
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, monthlyBudgetUsd: 2.5 });
});

test('AI gateway overview degrades cleanly when LiteLLM is unreachable or rejects the admin key', async () => {
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: 'http://127.0.0.1:1', monthlyBudgetUsd: 2.5 });
  const unreachable = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(unreachable.configured, true); assert.equal(unreachable.connection.connected, false); assert.ok(unreachable.connection.error.includes('接続できません'));
  assert.deepEqual([unreachable.models.length, unreachable.keys.length], [0, 0]); assert.ok(unreachable.errors.models);
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: 'sk-wrong-admin-key', monthlyBudgetUsd: 2.5 });
  const wrong = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(wrong.connection.connected, false); assert.ok(wrong.connection.error.includes('認証に失敗'));
  const createAttempt = await call(USER.director, 'POST', '/ai-gateway/keys', { alias: 'x' }); assert.equal(createAttempt.status, 502);
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).connection.connected, true);
});
