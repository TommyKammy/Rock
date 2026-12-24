import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

// F1 / AI-03 guardrail: when AI is blocked (default real-data policy, external AI OFF), ordinary CRM work continues.
const DB = 'rock_mvp_test_f1_ai03';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
const envKeys = ['ROCK_DATA_MODE', 'ROCK_SYNTHETIC_ONLY_APPROVER', 'ROCK_SYNTHETIC_ONLY_PURPOSE', 'ROCK_SYNTHETIC_ONLY_EXPIRES_AT', 'ROCK_EXTERNAL_AI_ENABLED', 'ROCK_MCP_ENABLED', 'ROCK_P0_2_PRIORITY_RULES_ENABLED'] as const;
const saved = new Map<string, string | undefined>();
before(async () => { for (const k of envKeys) { saved.set(k, process.env[k]); delete process.env[k]; } await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { for (const k of envKeys) { const v = saved.get(k); if (v === undefined) delete process.env[k]; else process.env[k] = v; } await db.close(); });

async function call(user: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', 'x-rock-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}

test('AI-03: with external AI and MCP blocked, reps can still read and update ordinary CRM records', async () => {
  const ai = await call(USER.aoki, 'GET', '/ai-assistant/status');
  assert.equal(ai.status, 200); assert.deepEqual([ai.body.available, ai.body.reason], [false, 'policy_blocked']);
  const mcp = await call(USER.director, 'GET', '/tokens');
  assert.equal(mcp.status, 200); assert.equal(mcp.body.mcp.available, false);
  const deals = await call(USER.aoki, 'GET', '/deals'); assert.equal(deals.status, 200);
  const deal = deals.body.find((d: any) => d.is_open && d.owner_id === USER.aoki); assert.ok(deal, 'a visible open deal exists while AI is off');
  const patched = await call(USER.aoki, 'PATCH', `/deals/${deal.id}`, { version: deal.version, nextStep: 'AI停止中の通常更新テスト' });
  assert.equal(patched.status, 200, patched.text); assert.equal(patched.body.next_step, 'AI停止中の通常更新テスト'); assert.equal(patched.body.version, deal.version + 1);
  const review = await call(USER.aoki, 'GET', '/review');
  assert.equal(review.status, 200); assert.ok(review.body.items.some((d: any) => d.id === deal.id), 'weekly review remains available while AI is off');
});
