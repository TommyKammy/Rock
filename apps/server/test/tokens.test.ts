import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';
import { dispatchOutbox } from '../src/outbox.ts';

const DB = 'rock_mvp_test_tokens';
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy({ mcp: true });
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); await dispatchOutbox(db.app!); });
after(async () => { await db.close(); });
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];
async function mcp(token: string | null, method: string, params?: unknown, id: unknown = 1): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }; if (token !== null) headers.authorization = 'Bearer ' + token;
  const r = await app.request('/api/mcp', { method: 'POST', headers, body: JSON.stringify(id === undefined ? { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) } : { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
async function tool(token: string, name: string, args?: unknown) {
  const r = await mcp(token, 'tools/call', { name, arguments: args });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.jsonrpc, '2.0'); assert.ok(r.body.result);
  return { isError: r.body.result.isError as boolean, data: r.body.result.isError ? r.body.result.content[0].text as string : JSON.parse(r.body.result.content[0].text) };
}
let adminToken = ''; let aokiToken = ''; let eastToken = '';

test('API tokens: admin-only issuance, validation, hashed storage, secret shown once, revocation', async () => {
  assert.equal((await call(null, 'GET', '/tokens')).status, 401);
  assert.equal((await call(USER.aoki, 'GET', '/tokens')).status, 403);
  assert.equal((await call(USER.east, 'POST', '/tokens', { name: 'x' })).status, 403);
  assert.ok((await one("select count(*)::int as n from rock.audit_event where action='api_token.create' and outcome='denied'"))!.n >= 1);
  for (const b of [{}, { name: '' }, { name: 'a'.repeat(81) }, { name: 'ok', expiresInDays: 0 }, { name: 'ok', expiresInDays: 366 }, { name: 'ok', expiresInDays: 1.5 }, { name: 'ok', userId: 'bad' }, { name: 'ok', extra: 1 }]) {
    assert.equal((await call(USER.director, 'POST', '/tokens', b)).status, 422, JSON.stringify(b));
  }
  const admin = await call(USER.director, 'POST', '/tokens', { name: '管理者エージェント', expiresInDays: 30 });
  assert.equal(admin.status, 201, JSON.stringify(admin.body));
  assert.match(admin.body.token, /^rock_pat_[0-9a-f-]{36}\.[A-Za-z0-9_-]{40,}$/);
  adminToken = admin.body.token;
  const stored = await one('select token_hash, token_prefix, scopes, user_id from rock.api_token where id=$1', [admin.body.id]);
  assert.equal(stored.token_hash, createHash('sha256').update(adminToken).digest('hex')); assert.notEqual(stored.token_hash, adminToken);
  assert.equal(stored.token_prefix, adminToken.slice(-8)); assert.deepEqual(stored.scopes, ['mcp:read']); assert.equal(stored.user_id, USER.director);
  const audit = await one("select detail from rock.audit_event where action='api_token.create' and outcome='success' order by id desc limit 1");
  assert.equal(JSON.stringify(audit.detail).includes(adminToken), false, 'audit never stores the secret');
  const aoki = await call(USER.director, 'POST', '/tokens', { name: '青木の読み取りエージェント', userId: USER.aoki, expiresInDays: 7 });
  assert.equal(aoki.status, 201, JSON.stringify(aoki.body)); aokiToken = aoki.body.token; assert.equal(aoki.body.user_id, USER.aoki);
  const east = await call(USER.director, 'POST', '/tokens', { name: '東課長の読み取りエージェント', userId: USER.east });
  assert.equal(east.status, 201, JSON.stringify(east.body)); eastToken = east.body.token;
  const listed = await get(USER.director, '/tokens');
  assert.ok(listed.items.length >= 3);
  assert.equal(JSON.stringify(listed).includes(aokiToken), false); assert.equal(JSON.stringify(listed).includes('token_hash'), false);
  assert.ok(listed.items.every((t: any) => t.active === true && typeof t.expires_at === 'string'));
  // Invalid active-user target (nonexistent active UUID) is rejected.
  assert.equal((await call(USER.director, 'POST', '/tokens', { name: 'ok', userId: '00000000-0000-4000-8000-000000000099' })).status, 422);
  // Revocation is immediate and audited; invalid/unknown IDs return 404.
  const tmp = await call(USER.director, 'POST', '/tokens', { name: '失効テスト', userId: USER.fujino });
  assert.equal(tmp.status, 201);
  assert.equal((await mcp(tmp.body.token, 'ping', undefined, undefined)).status, 200);
  const del = await call(USER.director, 'DELETE', '/tokens/' + tmp.body.id);
  assert.equal(del.status, 200, JSON.stringify(del.body)); assert.equal(del.body.revoked, true);
  const afterRevoke = await mcp(tmp.body.token, 'ping');
  assert.equal(afterRevoke.status, 401);
  assert.equal((await call(USER.aoki, 'DELETE', '/tokens/' + tmp.body.id)).status, 403);
  assert.equal((await call(USER.director, 'DELETE', '/tokens/not-a-uuid')).status, 404);
  assert.ok((await one("select count(*)::int as n from rock.audit_event where action='api_token.revoke' and outcome='success'"))!.n >= 1);
});

test('MCP endpoint: bearer-only auth, read-only tool list, user-scoped visibility and no manager-note leak', async () => {
  // No session/x-rock-user fallback; malformed/unknown tokens refused.
  assert.equal((await call(USER.aoki, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 401);
  assert.equal((await mcp(null, 'ping')).status, 401);
  assert.equal((await mcp('rock_pat_00000000-0000-4000-8000-000100000001.' + 'a'.repeat(43), 'ping')).status, 401);
  const init = await mcp(aokiToken, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.status, 200); assert.equal(init.body.result.protocolVersion, '2024-11-05'); assert.equal(init.body.result.serverInfo.name, 'rock-readonly');
  assert.ok(init.body.result.capabilities.tools);
  const notified = await mcp(aokiToken, 'notifications/initialized', undefined, undefined);
  assert.equal(notified.status, 202); assert.equal(notified.text, '');
  const listed = await mcp(aokiToken, 'tools/list');
  const names = listed.body.result.tools.map((t: any) => t.name);
  assert.deepEqual(names.sort(), ['get_current_user', 'get_deal', 'get_forecast', 'get_overview', 'list_accounts', 'list_deals'].sort());
  assert.ok(names.every((n: string) => !/update|create|delete|write/.test(n)));
  // Unknown tool/method and invalid arguments are clean errors, never writes.
  assert.equal((await tool(aokiToken, 'update_deal', { id: 'x' })).isError, true);
  assert.equal((await tool(aokiToken, 'list_deals', { limit: 999 })).isError, true);
  assert.equal((await tool(aokiToken, 'get_deal', { id: 'not-a-uuid' })).isError, true);
  assert.equal((await mcp(aokiToken, 'resources/list')).body.error.code, -32601);
  const badJson = await app.request('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + aokiToken }, body: '{bad' });
  assert.equal(badJson.status, 400); assert.equal(((await badJson.json()) as any).error.code, -32700);
  // get_current_user matches the token owner, not the caller header.
  const who = await tool(aokiToken, 'get_current_user');
  assert.equal(who.isError, false); assert.equal(who.data.user.id, USER.aoki); assert.equal(who.data.isAdmin, false);
  // list_deals scopes to token user's visibility; stage/q/limit filters work.
  const aokiDeals = await get(USER.aoki, '/deals');
  const listedDeals = await tool(aokiToken, 'list_deals', { openOnly: false, limit: 50 });
  assert.equal(listedDeals.isError, false); assert.equal(listedDeals.data.total, aokiDeals.length);
  assert.ok(listedDeals.data.items.every((d: any) => d.owner_id === USER.aoki));
  const limited = await tool(aokiToken, 'list_deals', { openOnly: true, limit: 1 });
  assert.equal(limited.data.returned, 1); assert.equal(limited.data.truncated, listedDeals.data.total > 1 || limited.data.total > 1);
  const eastDeals = await get(USER.east, '/deals');
  const eastList = await tool(eastToken, 'list_deals', { openOnly: false, limit: 50 });
  assert.equal(eastList.data.total, eastDeals.length); assert.ok(eastDeals.length > aokiDeals.length);
  assert.ok(eastList.data.items.some((d: any) => d.owner_id !== USER.aoki));
  // get_deal visibility and field projection: west deal is opaque to aoki; secret manager note never leaks to aoki.
  const aokiOpen = aokiDeals.find((d: any) => d.is_open);
  const secret = 'MCP経由で漏れてはいけない上長メモ';
  const noted = await call(USER.east, 'PATCH', '/deals/' + aokiOpen.id, { version: aokiOpen.version, managementNote: secret });
  assert.equal(noted.status, 200, JSON.stringify(noted.body));
  const aokiDetail = await tool(aokiToken, 'get_deal', { id: aokiOpen.id });
  assert.equal(aokiDetail.isError, false);
  assert.equal(JSON.stringify(aokiDetail.data).includes(secret), false, 'rep token never sees management_note or its event');
  assert.equal(Object.hasOwn(aokiDetail.data, 'management_note'), false);
  const eastDetail = await tool(eastToken, 'get_deal', { id: aokiOpen.id });
  assert.equal(eastDetail.isError, false); assert.equal(JSON.stringify(eastDetail.data).includes(secret), true);
  const west = await one('select id from rock.deal where owner_id=$1 and archived_at is null limit 1', [USER.koyanagi]);
  const forbidden = await tool(aokiToken, 'get_deal', { id: west.id });
  assert.equal(forbidden.isError, true); assert.equal(forbidden.data.includes('見つかりません'), true);
  // overview, accounts and forecast match the corresponding human API figures.
  const ov = await tool(aokiToken, 'get_overview');
  const humanOv = await get(USER.aoki, '/overview');
  assert.equal(ov.data.kpi.open_count, humanOv.kpi.open_count); assert.equal(ov.data.attention.length, humanOv.attention.length);
  const accounts = await tool(aokiToken, 'list_accounts', { limit: 5 });
  assert.equal(accounts.isError, false); assert.ok(accounts.data.returned <= 5); assert.equal(accounts.data.total, (await get(USER.aoki, '/accounts')).length);
  const forecast = await tool(eastToken, 'get_forecast');
  const humanForecast = await get(USER.east, '/forecast');
  assert.equal(forecast.data.summary.weighted_amount, humanForecast.summary.weighted_amount);
  assert.deepEqual(forecast.data.probabilityByStage, humanForecast.probabilityByStage);
  // Audit trail and last_used_at for token use; no secret in audit details.
  const used = await one('select last_used_at from rock.api_token where name=$1', ['青木の読み取りエージェント']);
  assert.ok(used.last_used_at);
  const calls = await rows("select outcome, actor_id, detail from rock.audit_event where action='mcp.tool_call' order by id");
  assert.ok(calls.some((c: any) => c.outcome === 'success' && c.actor_id === USER.aoki && c.detail.tool === 'list_deals'));
  assert.ok(calls.some((c: any) => c.outcome === 'failure' && c.actor_id === USER.aoki && c.detail.tool === 'unknown'));
  assert.equal(calls.some((c: any) => c.detail.tool === 'update_deal'), false, 'unknown tool names are normalized to unknown in audit');
  assert.equal(JSON.stringify(calls).includes(aokiToken), false);
  // Expired tokens are refused even if not revoked.
  const exp = await call(USER.director, 'POST', '/tokens', { name: '期限切れ', userId: USER.aoki });
  await db.write((q) => q("update rock.api_token set expires_at = now() - interval '1 minute' where id=$1", [exp.body.id]));
  assert.equal((await mcp(exp.body.token, 'ping')).status, 401);
});
