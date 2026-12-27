import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';
import { startLocalLiteLlmServer, type StartedLocalLiteLlm } from '../src/litellm-local.ts';

const DB = 'rock_mvp_test_ai_gateway';
const ADMIN_KEY = 'sk-test-admin-key';
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy({ externalAi: true });
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let local: StartedLocalLiteLlm;
before(async () => {
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  local = await startLocalLiteLlmServer({ port: 0, adminKey: ADMIN_KEY, seedDemoData: false });
});
after(async () => {
  delete process.env.ROCK_AI_ENCRYPTION_KEY; delete process.env.ROCK_AI_ALLOWED_HOSTS; delete process.env.ROCK_AI_REMOTE_TIMEOUT_MS;
  await db.close(); await local.close();
});
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const ok = async (user: string, method: string, path: string, body?: unknown, status = 200) => { const r = await call(user, method, path, body); assert.equal(r.status, status, method + ' ' + path + ' -> ' + r.status + ' ' + r.text); return r.body; };
const raw = (method: string, path: string, token: string, body?: unknown) => fetch(local.url + path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const startMock = (handler: (req: any, res: any) => void): Promise<{ url: string; server: Server }> => new Promise((resolve, reject) => {
  const server = createServer(handler); server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const address = server.address(); const port = typeof address === 'object' && address ? address.port : 0; resolve({ url: 'http://127.0.0.1:' + port, server }); });
});

test('AI gateway: admin-only settings, encrypted admin key, validation and safe updates', async () => {
  assert.equal((await call(null, 'GET', '/ai-gateway')).status, 401);
  assert.equal((await call(USER.aoki, 'GET', '/ai-gateway')).status, 403);
  assert.equal((await call(USER.east, 'GET', '/ai-gateway')).status, 403);
  const initial = await ok(USER.director, 'GET', '/ai-gateway');
  assert.deepEqual([initial.configured, initial.settings.hasAdminKey, initial.settings.monthlyBudgetUsd, initial.models.length, initial.keys.length, initial.usage.totalSpendUsd], [false, false, null, 0, 0, 0]);
  for (const bad of [
    { baseUrl: 'ftp://127.0.0.1:4000' }, { baseUrl: 'http://user:pass@127.0.0.1:4000' }, { baseUrl: 'http://127.0.0.1:4000/?x=1' }, { baseUrl: 'http://127.0.0.1:4000/#x' },
    { baseUrl: 'http://example.com:4000' }, { baseUrl: 'http://litellm.internal:4000' },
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
  // Update budget only: existing key is preserved. Omitting monthlyBudgetUsd also preserves it; explicit null clears it.
  const budgetOnly = await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, monthlyBudgetUsd: 2.5 });
  assert.equal(budgetOnly.settings.hasAdminKey, true); assert.equal(budgetOnly.settings.adminKeyLast4, '-key');
  const omittedBudget = await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url });
  assert.equal(omittedBudget.settings.monthlyBudgetUsd, 2.5, 'omitting budget does not delete it');
  const clearedBudget = await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, monthlyBudgetUsd: null });
  assert.equal(clearedBudget.settings.monthlyBudgetUsd, null, 'explicit null clears the budget');
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, monthlyBudgetUsd: 2.5 });
  // M1: changing only the origin must require re-entering the saved admin key.
  const originChange = await call(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: 'http://127.0.0.1:1', monthlyBudgetUsd: 2.5 });
  assert.equal(originChange.status, 422); assert.match(originChange.body.error, /再入力/);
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
  const dup = await raw('POST', '/key/generate', ADMIN_KEY, { key_alias: 'Contract Test' }); assert.equal(dup.status, 400); const de = (await dup.json()) as any; assert.match(de.error.message, /already exists/);
  const list = await raw('GET', '/key/list?return_full_object=true&page=1&size=100', ADMIN_KEY); assert.equal(list.status, 200); const lj = (await list.json()) as any;
  const found = lj.keys.find((k: any) => k.token === g.token); assert.ok(found); assert.equal(found.key_alias, 'Contract Test'); assert.deepEqual(found.models, ['rock-fast']); assert.equal(found.max_budget, 1.25); assert.equal(found.key_name, 'sk-...' + g.key.slice(-4)); assert.equal('key_prefix' in found, false); assert.equal(found.blocked, false);
  const models = await raw('GET', '/v1/models', g.key); assert.equal(models.status, 200); const mj = (await models.json()) as any; assert.deepEqual(mj.data.map((m: any) => m.id), ['rock-fast']);
  const del = await raw('POST', '/key/delete', ADMIN_KEY, { keys: [g.token] }); assert.equal(del.status, 200); const dj = (await del.json()) as any; assert.equal(dj.deleted_count, 1);
  assert.equal((await raw('POST', '/key/delete', ADMIN_KEY, { keys: [g.token] })).status, 404, 'deleting a missing key returns 404 like LiteLLM');
  const infoAfter = await raw('GET', '/key/info?key=' + encodeURIComponent(g.token), ADMIN_KEY); assert.equal(infoAfter.status, 404);
});

test('AI gateway overview, virtual keys, spend logs v2 aggregation, budget states and revocation work end-to-end', async () => {
  const overview = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(overview.configured, true); assert.equal(overview.connection.connected, true); assert.equal(typeof overview.connection.latencyMs, 'number'); assert.equal(overview.connection.error, null);
  assert.deepEqual(overview.models.map((m: any) => m.name).sort(), ['rock-embedding', 'rock-fast', 'rock-reasoning']);
  assert.equal(overview.keys.length, 0); assert.equal(overview.usage.totalSpendUsd, 0); assert.equal(overview.usage.monthlyBudgetUsd, 2.5); assert.equal(overview.usage.truncated, false);
  assert.ok(!JSON.stringify(overview).includes(ADMIN_KEY));
  // Key validation.
  for (const bad of [{}, { alias: 'x', models: ['nope'] }, { alias: 'x', maxBudgetUsd: -1 }, { alias: 'x', maxBudgetUsd: 0.0000001 }, { alias: 'x', budgetDuration: '2w' }, { alias: 'x', expiresDays: 0 }, { alias: 'x', rpmLimit: 1.5 }, { alias: 'x', surplus: 1 }]) {
    assert.equal((await call(USER.director, 'POST', '/ai-gateway/keys', bad)).status, 422, JSON.stringify(bad));
  }
  assert.equal((await call(USER.aoki, 'POST', '/ai-gateway/keys', { alias: 'forbidden' })).status, 403);
  // Create key 1 with model restriction, budget and expiry.
  const key1 = await ok(USER.director, 'POST', '/ai-gateway/keys', { alias: 'Sales Bot', models: ['rock-fast'], maxBudgetUsd: 0.01, budgetDuration: '30d', expiresDays: 30, rpmLimit: 60 }, 201);
  assert.match(key1.key, /^sk-local-/); assert.equal(key1.token.startsWith('tok_'), true); assert.equal(key1.alias, 'Sales Bot'); assert.ok(key1.notice.includes('この画面でのみ'));
  const dupAlias = await call(USER.director, 'POST', '/ai-gateway/keys', { alias: 'Sales Bot' }); assert.equal(dupAlias.status, 422, dupAlias.text); assert.match(dupAlias.body.error, /拒否/);
  let overview1 = await ok(USER.director, 'GET', '/ai-gateway'); assert.equal(overview1.keys.length, 1);
  assert.deepEqual([overview1.keys[0].alias, overview1.keys[0].models, overview1.keys[0].spendUsd, overview1.keys[0].maxBudgetUsd, overview1.keys[0].budgetDuration, overview1.keys[0].status], ['Sales Bot', ['rock-fast'], 0, 0.01, '30d', 'active']);
  assert.equal(overview1.keys[0].keyPrefix, 'sk-...' + key1.key.slice(-4), 'key hint comes from LiteLLM key_name, not a hash suffix');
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
  assert.equal(overview2.usage.truncated, false); assert.equal(overview2.usage.logLimit, 2000);
  // Direct contract checks for LiteLLM spend log shapes used by Rock (v2) and reproduced by local v1 compatibility.
  const now = new Date(); const monthStartDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10); const todayDate = now.toISOString().slice(0, 10);
  const v1Default = await raw('GET', '/spend/logs?start_date=' + monthStartDate + '&end_date=' + todayDate, ADMIN_KEY); assert.equal(v1Default.status, 200); const sum = (await v1Default.json()) as any[];
  assert.ok(Array.isArray(sum) && sum.length > 0); assert.ok(sum.every((x) => typeof x.startTime === 'string' && typeof x.spend === 'number' && typeof x.models === 'object' && typeof x.users === 'object' && !('request_id' in x)), 'v1 defaults to daily summary objects');
  assert.ok(sum.some((x) => (x.models['rock-fast'] ?? 0) > 0), 'summary includes per-model spend');
  const v1Raw = await raw('GET', '/spend/logs?start_date=' + monthStartDate + '&end_date=' + todayDate + '&summarize=false', ADMIN_KEY); const rawRows = (await v1Raw.json()) as any[];
  assert.ok(Array.isArray(rawRows) && rawRows.length >= 2 && rawRows.some((x) => x.request_id && x.model === 'rock-fast'));
  const v2 = await raw('GET', '/spend/logs/v2?start_date=' + encodeURIComponent(monthStartDate + ' 00:00:00') + '&end_date=' + encodeURIComponent(todayDate + ' 23:59:59') + '&page=1&page_size=1&sort_by=startTime&sort_order=desc', ADMIN_KEY);
  assert.equal(v2.status, 200); const page1 = (await v2.json()) as any; assert.deepEqual(Object.keys(page1).sort(), ['data', 'page', 'page_size', 'total', 'total_is_capped', 'total_pages']);
  assert.equal(page1.data.length, 1); assert.ok(page1.total >= 2); assert.ok(page1.total_pages >= 2); assert.equal(page1.page, 1); assert.equal(page1.page_size, 1); assert.equal(page1.total_is_capped, false);
  const v2p2 = await raw('GET', '/spend/logs/v2?start_date=' + encodeURIComponent(monthStartDate + ' 00:00:00') + '&end_date=' + encodeURIComponent(todayDate + ' 23:59:59') + '&page=2&page_size=1', ADMIN_KEY); const page2 = (await v2p2.json()) as any;
  assert.equal(page2.data.length, 1); assert.notEqual(page2.data[0].request_id, page1.data[0].request_id);
  assert.equal((await raw('GET', '/spend/logs/v2?start_date=bad-date&end_date=' + todayDate, ADMIN_KEY)).status, 400);
  // Per-key max budget is enforced after usage accumulates (not rounded down to zero): first call succeeds, second exceeds.
  const tiny = await ok(USER.director, 'POST', '/ai-gateway/keys', { alias: 'Tiny Budget', models: ['rock-fast'], maxBudgetUsd: 0.00004 }, 201);
  const t1 = await raw('POST', '/v1/chat/completions', tiny.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'hi' }] }); assert.equal(t1.status, 200, 'first tiny-budget call succeeds');
  const t2 = await raw('POST', '/v1/chat/completions', tiny.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'hi' }] }); assert.equal(t2.status, 429); const tj = (await t2.json()) as any; assert.equal(tj.error.type, 'budget_exceeded');
  // RPM limit is enforced by the local compatible API (rolling one-minute window).
  const rpmKey = await ok(USER.director, 'POST', '/ai-gateway/keys', { alias: 'RPM One', models: ['rock-fast'], rpmLimit: 1 }, 201);
  assert.equal((await raw('POST', '/v1/chat/completions', rpmKey.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'first' }] })).status, 200);
  const rpmSecond = await raw('POST', '/v1/chat/completions', rpmKey.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'second' }] }); assert.equal(rpmSecond.status, 429); const rj = (await rpmSecond.json()) as any; assert.equal(rj.error.type, 'rate_limit_error');
  const tpmKey = await ok(USER.director, 'POST', '/ai-gateway/keys', { alias: 'TPM One', models: ['rock-fast'], tpmLimit: 1 }, 201);
  const tpmFirst = await raw('POST', '/v1/chat/completions', tpmKey.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'too many tokens' }] }); assert.equal(tpmFirst.status, 429); const tmj = (await tpmFirst.json()) as any; assert.equal(tmj.error.type, 'rate_limit_error');
  // Revoke key 1: removed from list and rejected by chat completions; audit contains no raw key.
  const revoked = await ok(USER.director, 'POST', '/ai-gateway/keys/revoke', { token: key1.token });
  assert.deepEqual(revoked, { revoked: true });
  const afterRevoke = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(afterRevoke.keys.some((k: any) => k.token === key1.token), false);
  const rejected = await raw('POST', '/v1/chat/completions', key1.key, { model: 'rock-fast', messages: [{ role: 'user', content: 'after revoke' }] }); assert.equal(rejected.status, 401);
  assert.equal((await call(USER.director, 'POST', '/ai-gateway/keys/revoke', {})).status, 422);
  const missingRevoke = await call(USER.director, 'POST', '/ai-gateway/keys/revoke', { token: 'tok_does_not_exist' }); assert.equal(missingRevoke.status, 404); assert.match(missingRevoke.body.error, /見つかりません/);
  const audits = (await db.read((q) => q("select action, outcome, detail from rock.audit_event where action like 'ai_gateway.%'"))).rows;
  for (const action of ['ai_gateway.key_create_requested', 'ai_gateway.key_create', 'ai_gateway.key_revoke_requested', 'ai_gateway.key_revoke']) assert.ok(audits.some((a) => a.action === action && a.outcome === 'success'), 'audit includes ' + action);
  assert.ok(audits.some((a) => a.action === 'ai_gateway.key_revoke_failed' && a.outcome === 'failure'), 'missing key revocation is audited as failed');
  assert.ok(!JSON.stringify(audits).includes(key1.key), 'raw virtual key is never audited'); assert.ok(!JSON.stringify(audits).includes(ADMIN_KEY));
  // Monthly budget state: lowering it below spend flips overBudget and leaves a negative remainder.
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, monthlyBudgetUsd: 0 });
  const over = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(over.usage.monthlyBudgetUsd, 0); assert.equal(over.usage.overBudget, true); assert.ok(over.usage.budgetRemainingUsd < 0);
  // Restore a normal budget for the shared demo state.
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, monthlyBudgetUsd: 2.5 });
});

test('AI gateway paginates key lists so keys beyond the first 100 can still be listed and revoked', async () => {
  for (let i = 0; i < 105; i++) {
    const r = await raw('POST', '/key/generate', ADMIN_KEY, { key_alias: 'Bulk ' + String(i).padStart(3, '0') });
    assert.equal(r.status, 200, 'generate bulk key ' + i);
  }
  const overview = await ok(USER.director, 'GET', '/ai-gateway');
  assert.ok(overview.keys.length >= 105, 'all pages are loaded: ' + overview.keys.length);
  assert.equal(new Set(overview.keys.map((k: any) => k.token)).size, overview.keys.length);
  assert.ok(overview.keys.some((k: any) => k.alias === 'Bulk 104'));
  const last = overview.keys.find((k: any) => k.alias === 'Bulk 104');
  await ok(USER.director, 'POST', '/ai-gateway/keys/revoke', { token: last.token });
  const after = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(after.keys.some((k: any) => k.alias === 'Bulk 104'), false);
});

test('AI gateway degrades cleanly when LiteLLM is unreachable or rejects the admin key, and audits failed creation', async () => {
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: 'http://127.0.0.1:1', adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
  const unreachable = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(unreachable.configured, true); assert.equal(unreachable.connection.connected, false); assert.ok(unreachable.connection.error.includes('接続できません'));
  assert.deepEqual([unreachable.models.length, unreachable.keys.length], [0, 0]); assert.ok(unreachable.errors.models);
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: 'sk-wrong-admin-key', monthlyBudgetUsd: 2.5 });
  const wrong = await ok(USER.director, 'GET', '/ai-gateway');
  assert.equal(wrong.connection.connected, false); assert.ok(wrong.connection.error.includes('認証に失敗'));
  const before = (await db.read((q) => q("select count(*)::int as n from rock.audit_event where action = 'ai_gateway.key_create_failed'"))).rows[0].n;
  const createAttempt = await call(USER.director, 'POST', '/ai-gateway/keys', { alias: 'x' }); assert.equal(createAttempt.status, 502);
  const after = (await db.read((q) => q("select action, outcome from rock.audit_event where action in ('ai_gateway.key_create_requested','ai_gateway.key_create_failed') order by id"))).rows;
  assert.ok(after.some((a) => a.action === 'ai_gateway.key_create_requested')); assert.equal((await db.read((q) => q("select count(*)::int as n from rock.audit_event where action = 'ai_gateway.key_create_failed'"))).rows[0].n, before + 1);
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).connection.connected, true);
});

test('H1/M2: production ROCK_ENV alone blocks the fallback key, decrypt failure is recoverable, and private destinations need an allowlist', async () => {
  const savedEnv = { ROCK_AI_ENCRYPTION_KEY: process.env.ROCK_AI_ENCRYPTION_KEY, ROCK_ENV: process.env.ROCK_ENV, NODE_ENV: process.env.NODE_ENV, ROCK_AI_ALLOWED_HOSTS: process.env.ROCK_AI_ALLOWED_HOSTS };
  try {
    delete process.env.ROCK_AI_ENCRYPTION_KEY; process.env.ROCK_ENV = 'test'; delete process.env.NODE_ENV; delete process.env.ROCK_AI_ALLOWED_HOSTS;
    // Re-save under the development fallback key.
    await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    // A changed encryption key makes decryption fail, but GET stays 200 and the UI can re-enter the admin key.
    process.env.ROCK_AI_ENCRYPTION_KEY = 'different-encryption-key-1234';
    const broken = await ok(USER.director, 'GET', '/ai-gateway');
    assert.equal(broken.configured, true); assert.equal(broken.settings.hasAdminKey, true); assert.equal(broken.connection.connected, false); assert.match(broken.connection.error, /復号/);
    const blockedCreate = await call(USER.director, 'POST', '/ai-gateway/keys', { alias: 'unused' }); assert.equal(blockedCreate.status, 503); assert.match(blockedCreate.body.error, /復号/);
    const recovered = await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    assert.equal(recovered.settings.hasAdminKey, true);
    assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).connection.connected, true);
    // ROCK_ENV=production without NODE_ENV must not use the hard-coded development fallback key.
    delete process.env.ROCK_AI_ENCRYPTION_KEY; process.env.ROCK_ENV = 'production'; process.env.ROCK_AI_ALLOWED_HOSTS = '127.0.0.1';
    const prodGet = await ok(USER.director, 'GET', '/ai-gateway');
    assert.equal(prodGet.connection.connected, false); assert.match(prodGet.connection.error, /ROCK_AI_ENCRYPTION_KEY/);
    const prodSave = await call(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    assert.equal(prodSave.status, 503); assert.match(prodSave.body.error, /ROCK_AI_ENCRYPTION_KEY/);
    // With a real key, production works for an allowlisted host but refuses a private destination that is not allowlisted.
    process.env.ROCK_AI_ENCRYPTION_KEY = 'different-encryption-key-1234';
    const noAllow = await call(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: 'https://litellm.internal:4000', adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    assert.equal(noAllow.status, 422); assert.match(noAllow.body.error, /ROCK_AI_ALLOWED_HOSTS/);
    assert.equal((await call(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: 'http://litellm.internal:4000', adminKey: ADMIN_KEY })).status, 422, 'plain HTTP is limited to loopback');
    for (const privateUrl of ['https://[::ffff:10.0.0.1]:4000', 'https://litellm:4000', 'https://169.254.169.254:4000']) {
      const r = await call(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: privateUrl, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
      assert.equal(r.status, 422, privateUrl + ' -> ' + r.status); assert.match(r.body.error, /ROCK_AI_ALLOWED_HOSTS/);
    }
    const fcDomain = await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: 'https://fc-corp.example:4000', adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    assert.equal(fcDomain.settings.baseUrl, 'https://fc-corp.example:4000', 'a public domain starting with fc is not mistaken for a private IPv6 address');
    process.env.ROCK_AI_ALLOWED_HOSTS = '127.0.0.1,litellm.internal';
    const allowed = await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: 'https://litellm.internal:4000', adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    assert.equal(allowed.settings.baseUrl, 'https://litellm.internal:4000');
    await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).connection.connected, true);
  } finally {
    if (savedEnv.ROCK_AI_ENCRYPTION_KEY === undefined) delete process.env.ROCK_AI_ENCRYPTION_KEY; else process.env.ROCK_AI_ENCRYPTION_KEY = savedEnv.ROCK_AI_ENCRYPTION_KEY;
    if (savedEnv.ROCK_ENV === undefined) delete process.env.ROCK_ENV; else process.env.ROCK_ENV = savedEnv.ROCK_ENV;
    if (savedEnv.NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv.NODE_ENV;
    if (savedEnv.ROCK_AI_ALLOWED_HOSTS === undefined) delete process.env.ROCK_AI_ALLOWED_HOSTS; else process.env.ROCK_AI_ALLOWED_HOSTS = savedEnv.ROCK_AI_ALLOWED_HOSTS;
  }
  // Re-encrypt with the development fallback for any later test.
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
});

test('L1/M8: redirects are refused, oversized responses are cut off while streaming, and slow upstreams time out', async () => {
  let mode: 'redirect' | 'huge' | 'slow' = 'redirect';
  const mock = await startMock((req, res) => {
    if (mode === 'redirect') { res.writeHead(302, { location: local.url + req.url }); res.end(); return; }
    if (mode === 'huge') {
      res.writeHead(200, { 'content-type': 'application/json' }); let n = 0; const chunk = 'x'.repeat(256 * 1024);
      const pump = () => { while (n < 12) { n += 1; if (!res.write(chunk)) { res.once('drain', pump); return; } } res.end(); }; res.on('error', () => undefined); pump(); return;
    }
    const timer = setTimeout(() => { if (!res.writableEnded) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); } }, 800);
    req.on('close', () => clearTimeout(timer));
  });
  try {
    await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: mock.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    const redirect = await ok(USER.director, 'GET', '/ai-gateway');
    assert.equal(redirect.connection.connected, false); assert.match(redirect.connection.error, /リダイレクト/);
    mode = 'huge';
    const huge = await ok(USER.director, 'GET', '/ai-gateway');
    assert.equal(huge.connection.connected, false); assert.match(huge.connection.error, /大きすぎます/); assert.match(huge.errors.keys, /大きすぎます/);
    mode = 'slow'; process.env.ROCK_AI_REMOTE_TIMEOUT_MS = '150';
    const slow = await ok(USER.director, 'GET', '/ai-gateway');
    assert.equal(slow.connection.connected, false); assert.match(slow.connection.error, /タイムアウト/);
    const unknownCreate = await call(USER.director, 'POST', '/ai-gateway/keys', { alias: 'Timeout Unknown Create' });
    assert.equal(unknownCreate.status, 504); assert.match(unknownCreate.body.error, /発行済みの可能性/);
    const unknownRevoke = await call(USER.director, 'POST', '/ai-gateway/keys/revoke', { token: 'tok_timeout_check' });
    assert.equal(unknownRevoke.status, 504); assert.match(unknownRevoke.body.error, /失効が完了したか不明/);
    const unknownAudits = (await db.read((q) => q("select action, detail from rock.audit_event where action in ('ai_gateway.key_create_result_unknown','ai_gateway.key_revoke_result_unknown')"))).rows;
    assert.ok(unknownAudits.some((a) => a.action === 'ai_gateway.key_create_result_unknown' && a.detail.reason === 'timeout_result_unknown'));
    assert.ok(unknownAudits.some((a) => a.action === 'ai_gateway.key_revoke_result_unknown' && a.detail.reason === 'timeout_result_unknown'));
    delete process.env.ROCK_AI_REMOTE_TIMEOUT_MS;
  } finally {
    delete process.env.ROCK_AI_REMOTE_TIMEOUT_MS;
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
  }
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway')).connection.connected, true);
});


test('M3/M8: audit write failure after key creation removes the upstream key and records the failure', async () => {
  const appDb = db.app ?? db;
  const wrappedDb = new Proxy(appDb, {
    get(target, prop) {
      if (prop === 'write') return (fn: any) => target.write(async (q: any) => fn(async (sql: any, params?: any[]) => {
        if (typeof sql === 'string' && sql.includes('rock.audit_event') && params?.[3] === 'ai_gateway.key_create') throw new Error('simulated audit failure');
        return q(sql, params);
      }));
      const value = (target as any)[prop]; return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const wrappedApp = createApp(wrappedDb as any);
  const wcall = async (user: string, method: string, path: string, body?: unknown) => { const r = await wrappedApp.request('/api' + path, { method, headers: { 'content-type': 'application/json', 'x-rock-user': user }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json() as any }; };
  const beforeKeys = (await raw('GET', '/key/list?return_full_object=true&page=1&size=100', ADMIN_KEY).then((r) => r.json())) as any;
  const beforeCount = beforeKeys.total_count;
  const failed = await wcall(USER.director, 'POST', '/ai-gateway/keys', { alias: 'Audit Cleanup Bot', models: ['rock-fast'] });
  assert.equal(failed.status, 500, JSON.stringify(failed.body)); assert.match(failed.body.error, /取り消しました/);
  const afterKeys = (await raw('GET', '/key/list?return_full_object=true&page=1&size=100', ADMIN_KEY).then((r) => r.json())) as any;
  assert.equal(afterKeys.total_count, beforeCount, 'upstream key was revoked when the success audit failed');
  assert.ok(!afterKeys.keys.some((k: any) => k.key_alias === 'Audit Cleanup Bot'));
  const audits = (await db.read((q) => q("select action, outcome from rock.audit_event where object_id = 'Audit Cleanup Bot' order by id"))).rows;
  assert.ok(audits.some((a) => a.action === 'ai_gateway.key_create_requested'));
  assert.ok(audits.some((a) => a.action === 'ai_gateway.key_create_failed' && a.outcome === 'failure' && a.action !== 'ai_gateway.key_create'));
  assert.ok(!audits.some((a) => a.action === 'ai_gateway.key_create'));
});

test('L8: local compatible API rolls over a key budget period before enforcing max_budget', async () => {
  const rawKey = 'sk-local-rollover-secret-key'; const token = 'tok_rollover';
  const rollover = await startLocalLiteLlmServer({ port: 0, adminKey: ADMIN_KEY, seedDemoData: false, state: { models: [], logs: [], keys: [{ token, keyHash: createHash('sha256').update(rawKey, 'utf8').digest('hex'), keyPrefix: rawKey.slice(-4), alias: 'Rollover Key', models: ['rock-fast'], maxBudgetUsd: 0.01, budgetDuration: '30d', budgetResetAt: '2020-01-01T00:00:00.000Z', spendUsd: 0.009999, expiresAt: null, createdAt: '2024-01-01T00:00:00.000Z', rpmLimit: null, tpmLimit: null }] } });
  try {
    const chat = await fetch(rollover.url + '/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + rawKey, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'rock-fast', messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(chat.status, 200, 'spend was reset when the 30d budget window rolled over');
    const list = await fetch(rollover.url + '/key/list?return_full_object=true', { headers: { authorization: 'Bearer ' + ADMIN_KEY } }).then((r) => r.json()) as any;
    const key = list.keys.find((k: any) => k.token === token); assert.ok(key.spend > 0 && key.spend < 0.01, 'new window spend only: ' + key.spend);
  } finally { await rollover.close(); }
});


test('H2/M8: truncated usage uses the daily summary for budget totals, deduplicates shifted pages and reports the request cap', async () => {
  let failSummary = false; let v2Calls = 0;
  const mock = await startMock((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1'); res.setHeader('content-type', 'application/json');
    if (u.pathname === '/model/info') { res.end(JSON.stringify({ data: [{ model_name: 'rock-fast', litellm_params: { model: 'local/rock-fast' }, model_info: { id: 'm1' } }] })); return; }
    if (u.pathname === '/key/list') { res.end(JSON.stringify({ keys: [], total_count: 0, total_pages: 1 })); return; }
    if (u.pathname === '/spend/logs/v2') {
      v2Calls += 1; const page = Number(u.searchParams.get('page') ?? '1'); const day = new Date().toISOString().slice(0, 10) + 'T00:00:00';
      const data = Array.from({ length: 100 }, (_, i) => ({ request_id: 'r' + page + '-' + i, api_key: 'tok_demo', model: 'rock-fast', spend: 0.01, prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, startTime: day }));
      if (page === 2) data[0].request_id = 'r1-0'; // a log written during paging shifts a row onto the next page
      res.end(JSON.stringify({ data, total: 2500, page, page_size: 100, total_pages: 25, total_is_capped: true })); return;
    }
    if (u.pathname === '/spend/logs') {
      if (failSummary) { res.statusCode = 502; res.end(JSON.stringify({ error: 'summary unavailable' })); return; }
      res.end(JSON.stringify([{ startTime: new Date().toISOString().slice(0, 10), spend: 99.5, users: {}, models: { 'rock-fast': 99.5 }, tok_demo: 99.5 }])); return;
    }
    res.statusCode = 404; res.end('{}');
  });
  try {
    await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: mock.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 50 });
    const over = await ok(USER.director, 'GET', '/ai-gateway');
    assert.equal(over.connection.connected, true); assert.equal(v2Calls, 20, 'detail rows stop at the 2,000-row cap');
    assert.equal(over.usage.truncated, true); assert.equal(over.usage.requestsCapped, true); assert.equal(over.usage.totalRequests, 2500);
    assert.equal(over.usage.totalSpendUsd, 99.5, 'summary spend covers rows beyond the detail cap'); assert.equal(over.usage.budgetReliable, true);
    assert.equal(over.usage.monthlyBudgetUsd, 50); assert.equal(over.usage.overBudget, true); assert.equal(over.usage.budgetRemainingUsd, -49.5); assert.ok(over.usage.budgetUsedPct >= 199);
    assert.equal(over.usage.byModel[0].spendUsd, 99.5); assert.equal(over.usage.byModel[0].requests, 1999, 'duplicate request id across pages is counted once');
    assert.equal(over.usage.byModel[0].tokens, 3998); assert.equal(over.usage.byKey[0].spendUsd, 99.5);
    failSummary = true;
    const partial = await ok(USER.director, 'GET', '/ai-gateway');
    assert.equal(partial.usage.truncated, true); assert.equal(partial.usage.budgetReliable, false); assert.equal(partial.usage.overBudget, false, 'partial totals never claim an over-budget state');
    assert.equal(partial.usage.budgetUsedPct, null); assert.equal(partial.usage.budgetRemainingUsd, null); assert.equal(partial.usage.totalSpendUsd, 19.99);
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
  }
});

test('L6/M8: key list cap is reported so the UI can warn about keys that cannot be revoked', async () => {
  const mock = await startMock((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1'); res.setHeader('content-type', 'application/json');
    if (u.pathname === '/model/info') { res.end(JSON.stringify({ data: [{ model_name: 'rock-fast', litellm_params: { model: 'local/rock-fast' }, model_info: { id: 'm1' } }] })); return; }
    if (u.pathname === '/key/list') {
      const page = Number(u.searchParams.get('page') ?? '1');
      const keys = Array.from({ length: 100 }, (_, i) => ({ token: 'tok_' + page + '_' + i, key_alias: 'K ' + page + '-' + i, key_name: 'sk-...' + String(i).padStart(4, '0'), models: [], spend: 0, max_budget: null, created_at: new Date().toISOString() }));
      res.end(JSON.stringify({ keys, total_count: 2500, total_pages: 25 })); return;
    }
    if (u.pathname === '/spend/logs/v2') { res.end(JSON.stringify({ data: [], total: 0, page: 1, page_size: 100, total_pages: 1, total_is_capped: false })); return; }
    res.statusCode = 404; res.end('{}');
  });
  try {
    await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: mock.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
    const overview = await ok(USER.director, 'GET', '/ai-gateway');
    assert.equal(overview.connection.connected, true); assert.equal(overview.keys.length, 2000); assert.equal(overview.keysTruncated, true); assert.equal(overview.keyLimit, 2000);
  } finally {
    await new Promise<void>((resolve) => mock.server.close(() => resolve()));
    await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY, monthlyBudgetUsd: 2.5 });
  }
});
