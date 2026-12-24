import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy, clearTestPolicyEnv } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_mcp_policy';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { enableSyntheticTestPolicy({ mcp: true }); await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { clearTestPolicyEnv(); await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
async function mcp(token: string, method = 'ping', params?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const setEnv = (patch: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
const restoreAllowed = () => enableSyntheticTestPolicy({ mcp: true });

test('MCP policy: synthetic-only declaration + ROCK_MCP_ENABLED are both required; real/expired/stopped environments block issuance and requests with audit', async () => {
  // Allowed path (synthetic-only + MCP enabled, not stopped): issue a token and call /api/mcp.
  const listedBefore = await call(USER.director, 'GET', '/tokens');
  assert.equal(listedBefore.status, 200); assert.deepEqual([listedBefore.body.mcp.available, listedBefore.body.mcp.reason], [true, 'allowed']);
  const created = await call(USER.director, 'POST', '/tokens', { name: 'MCPポリシー検証', expiresInDays: 30 });
  assert.equal(created.status, 201, created.text); const token = created.body.token as string;
  assert.equal((await mcp(token)).status, 200);

  // ROCK_MCP_ENABLED=false: issuance and requests are refused and audited; existing tokens can still be listed/revoked.
  setEnv({ ROCK_MCP_ENABLED: 'false' });
  const deniedCreate = await call(USER.director, 'POST', '/tokens', { name: '拒否されるトークン' });
  assert.equal(deniedCreate.status, 403, deniedCreate.text); assert.match(deniedCreate.body.error, /ROCK_MCP_ENABLED/);
  const createDeniedAudit = (await db.read((q) => q("select detail from rock.audit_event where action = 'api_token.create' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.equal(createDeniedAudit?.detail?.reason, 'mcp_disabled');
  const deniedMcp = await mcp(token);
  assert.equal(deniedMcp.status, 403, deniedMcp.text); assert.equal(deniedMcp.body.error.code, -32003); assert.match(deniedMcp.body.error.message, /ROCK_MCP_ENABLED/);
  const mcpDeniedAudit = (await db.read((q) => q("select action, object_type, actor_id, detail from rock.audit_event where action = 'mcp.request' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.ok(mcpDeniedAudit); assert.equal(mcpDeniedAudit.actor_id, USER.director); assert.equal(mcpDeniedAudit.detail.reason, 'mcp_disabled'); assert.ok(!JSON.stringify(mcpDeniedAudit).includes(token));
  const listedDisabled = await call(USER.director, 'GET', '/tokens');
  assert.equal(listedDisabled.status, 200); assert.deepEqual([listedDisabled.body.mcp.available, listedDisabled.body.mcp.reason], [false, 'mcp_disabled']); assert.ok(listedDisabled.body.items.length >= 1);
  restoreAllowed();

  // Undeclared (real-data) environment blocks MCP even if ROCK_MCP_ENABLED=true.
  setEnv({ ROCK_DATA_MODE: undefined, ROCK_MCP_ENABLED: 'true' });
  const realCreate = await call(USER.director, 'POST', '/tokens', { name: '実データ環境で拒否' });
  assert.equal(realCreate.status, 403, realCreate.text); assert.match(realCreate.body.error, /実データ環境/);
  const realAudit = (await db.read((q) => q("select detail from rock.audit_event where action = 'api_token.create' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.equal(realAudit?.detail?.reason, 'real_data_mcp_disabled');
  const realMcp = await mcp(token); assert.equal(realMcp.status, 403, realMcp.text); assert.match(realMcp.body.error.message, /実データ環境/);
  restoreAllowed();

  // Expired synthetic declaration is treated as real-data environment.
  setEnv({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z', ROCK_MCP_ENABLED: 'true' });
  const expiredCreate = await call(USER.director, 'POST', '/tokens', { name: '期限切れで拒否' }); assert.equal(expiredCreate.status, 403, expiredCreate.text); assert.match(expiredCreate.body.error, /実データ環境/);
  assert.equal((await mcp(token)).status, 403);
  restoreAllowed();

  // Environment emergency stop also blocks MCP immediately; resume restores synthetic evaluation.
  const stop = await call(USER.director, 'POST', '/ai-gateway/emergency-stop'); assert.equal(stop.status, 200, stop.text); assert.equal(stop.body.runtimeStopped, true);
  const stopCreate = await call(USER.director, 'POST', '/tokens', { name: '停止中に拒否' }); assert.equal(stopCreate.status, 403, stopCreate.text); assert.match(stopCreate.body.error, /緊急停止/);
  const stopAuditCreate = (await db.read((q) => q("select detail from rock.audit_event where action = 'api_token.create' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any; assert.equal(stopAuditCreate?.detail?.reason, 'emergency_stopped');
  const stopMcp = await mcp(token); assert.equal(stopMcp.status, 403, stopMcp.text); assert.match(stopMcp.body.error.message, /緊急停止/);
  const stopAuditMcp = (await db.read((q) => q("select detail from rock.audit_event where action = 'mcp.request' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any; assert.equal(stopAuditMcp?.detail?.reason, 'emergency_stopped');
  const stopPolicy = await call(USER.director, 'GET', '/ai-gateway/policy'); assert.deepEqual([stopPolicy.body.runtimeStopped, stopPolicy.body.mcpAllowed, stopPolicy.body.mcpReason], [true, false, 'emergency_stopped']);
  const resume = await call(USER.director, 'POST', '/ai-gateway/emergency-resume'); assert.equal(resume.status, 200, resume.text);
  assert.equal((await mcp(token)).status, 200);
  const listedAfter = await call(USER.director, 'GET', '/tokens'); assert.deepEqual([listedAfter.body.mcp.available, listedAfter.body.mcp.reason], [true, 'allowed']);
});
