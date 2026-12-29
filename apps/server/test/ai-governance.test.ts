import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  applyPresidioFindings,
  enforceGovernedAiPreflight,
  getQaAssistantFieldPolicy,
  projectForAiPurpose,
  recordGovernedAiUsage,
  runDlpScrub,
  scrubPiiDeterministic,
} from '../src/modules/ai-governance.ts';

const DB = 'rock_mvp_test_ai_governance';
process.env.ROCK_DB = DB;
process.env.ROCK_DATA_MODE = 'synthetic-only';
process.env.ROCK_SYNTHETIC_ONLY_PURPOSE = 'dev-test';
process.env.ROCK_SYNTHETIC_ONLY_APPROVER = 'test-po';
process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT = '2099-12-31T23:59:59Z';
process.env.ROCK_EXTERNAL_AI_ENABLED = 'true';

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  delete process.env.ROCK_PRESIDIO_URL;
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const textBody = await res.text();
  let json: any = null;
  try { json = JSON.parse(textBody); } catch { /* stream text */ }
  return { status: res.status, body: json, text: textBody };
}

test('deterministic DLP masks PII and purpose projection always strips forbidden/local-only fields', () => {
  const scrubbed = scrubPiiDeterministic('連絡先: user@example.com / 電話: 03-1234-5678 / 番号: 123456789012');
  assert.ok(!scrubbed.text.includes('user@example.com'));
  assert.ok(!scrubbed.text.includes('03-1234-5678'));
  assert.ok(!scrubbed.text.includes('123456789012'));
  assert.equal(scrubbed.redactions, 3);

  const projected = projectForAiPurpose(
    {
      name: 'Deal A',
      amount: 1000,
      meta: { note: 'contact a@b.com', management_note: 'nested secret', local_only: 'nested local' },
      management_note: 'top secret',
      local_only: 'never send',
      extra: 'drop',
    },
    ['name', 'amount', 'meta', 'management_note', 'local_only'],
  );
  assert.deepEqual(projected, { name: 'Deal A', amount: 1000, meta: { note: 'contact [EMAIL_REDACTED]' } });

  // Overlapping and identical-start contained Presidio spans merge cleanly without leaking suffixes.
  const contained = applyPresidioFindings('SECRET-VALUE ok', [
    { start: 0, end: 6, entity_type: 'SECRET' },
    { start: 0, end: 12, entity_type: 'SECRET' },
  ]);
  assert.equal(contained.text, '[SECRET_REDACTED] ok');
  assert.equal(contained.redactions, 1);

  const overlapped = applyPresidioFindings('xxABCDEFGHIJyy', [
    { start: 2, end: 8, entity_type: 'PERSON' },
    { start: 5, end: 12, entity_type: 'ID' },
  ]);
  assert.equal(overlapped.text, 'xx[PII_REDACTED]yy');
  assert.equal(overlapped.redactions, 1);
});

test('AI governance enforces approved route, purpose policy, quota 429, Presidio fail-closed 503, append-only ledger, and conversation isolation', async () => {
  // Non-admin cannot manage approved routes or policies.
  assert.equal((await api(USER.aoki, 'POST', '/ai/governance/routes', {
    routeKey: 'r1', provider: 'openai', endpointOrigin: 'https://api.openai.com', zdrAttested: true, expiresAt: '2099-01-01T00:00:00Z', enabled: true,
  })).status, 403);

  // Admin registers approved route (requires zdrAttested=true when enabled).
  assert.equal((await api(USER.director, 'POST', '/ai/governance/routes', {
    routeKey: 'zdr-main', provider: 'openai', endpointOrigin: 'https://api.openai.com', zdrAttested: false, expiresAt: '2099-01-01T00:00:00Z', enabled: true,
  })).status, 422);
  assert.equal((await api(USER.director, 'POST', '/ai/governance/routes', {
    routeKey: 'zdr-main', provider: 'openai', endpointOrigin: 'https://api.openai.com', zdrAttested: true, expiresAt: '2099-01-01T00:00:00Z', enabled: true,
  })).status, 201);

  // Invalid integer cap rejected cleanly (422).
  assert.equal((await api(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant', allowedFields: ['name'], maxTokensPerReq: -5, enabled: true,
  })).status, 422);

  // Admin configures purpose policy with tight daily cap.
  assert.equal((await api(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['name', 'stage', 'management_note'],
    allowFreeText: true,
    maxTokensPerReq: 50,
    dailyUserTokenCap: 100,
    dailyTenantTokenCap: 500,
    enabled: true,
  })).status, 201);

  // Preflight succeeds and strips management_note + masks email in freeText.
  const pre = await api(USER.aoki, 'POST', '/ai/governance/preflight', {
    purpose: 'qa_assistant',
    routeKey: 'zdr-main',
    payload: { name: 'Alpha', stage: 'proposal', management_note: 'secret' },
    freeText: '送信先 test@example.com',
  });
  assert.equal(pre.status, 200);
  assert.deepEqual(pre.body.projectedPayload, { name: 'Alpha', stage: 'proposal' });
  assert.ok(!pre.body.sanitizedFreeText.includes('test@example.com'));

  // Quota check blocks over-limit prompt (429).
  assert.equal((await api(USER.aoki, 'POST', '/ai/governance/preflight', {
    purpose: 'qa_assistant', routeKey: 'zdr-main', payload: {}, freeText: 'x'.repeat(400),
  })).status, 429);

  // Presidio unreachable fails closed with 503.
  process.env.ROCK_PRESIDIO_URL = 'http://127.0.0.1:1';
  assert.equal((await api(USER.aoki, 'POST', '/ai/governance/preflight', {
    purpose: 'qa_assistant', routeKey: 'zdr-main', payload: {}, freeText: 'hello',
  })).status, 503);
  delete process.env.ROCK_PRESIDIO_URL;

  // Saved conversation is strictly isolated to caller.
  const conv = await api(USER.aoki, 'POST', '/ai/conversations', { purpose: 'qa_assistant', routeKey: 'zdr-main', title: 'Test Chat' });
  assert.equal(conv.status, 201);
  assert.equal((await api(USER.east, 'GET', `/ai/conversations/${conv.body.id}/messages`)).status, 404);

  // Stream endpoint rejects when prompt alone fits remaining daily cap but prompt + completion exceeds it.
  assert.equal((await api(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['name', 'stage'],
    allowFreeText: true,
    maxTokensPerReq: 100,
    dailyUserTokenCap: 15,
    dailyTenantTokenCap: 500,
    enabled: true,
  })).status, 201);
  // 20-char prompt = 5 tokens (fits 15), reply "[governed:qa_assistant] " + prompt = 44 chars = 11 tokens -> total 16 > 15.
  const tightStream = await api(USER.aoki, 'POST', `/ai/conversations/${conv.body.id}/stream`, { prompt: 'a'.repeat(20) });
  assert.equal(tightStream.status, 429);
  assert.equal(tightStream.body.code, 'AI_QUOTA_EXCEEDED');

  // Restore higher cap and confirm stream succeeds.
  assert.equal((await api(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['name', 'stage', 'management_note'],
    allowFreeText: true,
    maxTokensPerReq: 50,
    dailyUserTokenCap: 100,
    dailyTenantTokenCap: 500,
    enabled: true,
  })).status, 201);

  // Stream endpoint scrubs PII, writes messages + append-only ledger.
  const stream = await api(USER.aoki, 'POST', `/ai/conversations/${conv.body.id}/stream`, { prompt: 'mail me at foo@bar.com' });
  assert.equal(stream.status, 200);
  assert.ok(stream.text.includes('[EMAIL_REDACTED]'));
  assert.ok(!stream.text.includes('foo@bar.com'));

  // Concurrent requests sharing remaining daily cap must NOT both succeed when combined usage exceeds cap.
  const curUsage = Number((await runWithTenant(TENANT, () => db.read((q) => q(
    "select coalesce(sum(prompt_tokens + completion_tokens), 0)::bigint as total from rock.ai_usage_ledger where tenant_id = $1 and user_id = $2 and created_at >= date_trunc('day', now())",
    [TENANT, USER.aoki],
  )))).rows[0]?.total ?? 0);
  // Each 'b'.repeat(20) stream request uses 5 prompt + 11 completion = 16 tokens; allow 1 (20 < 32) but not 2.
  assert.equal((await api(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['name', 'stage'],
    allowFreeText: true,
    maxTokensPerReq: 50,
    dailyUserTokenCap: curUsage + 20,
    dailyTenantTokenCap: 5000,
    enabled: true,
  })).status, 201);
  const [raceA, raceB] = await Promise.all([
    api(USER.aoki, 'POST', `/ai/conversations/${conv.body.id}/stream`, { prompt: 'b'.repeat(20) }),
    api(USER.aoki, 'POST', `/ai/conversations/${conv.body.id}/stream`, { prompt: 'b'.repeat(20) }),
  ]);
  const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
  assert.deepEqual(raceStatuses, [200, 429]);

  // rock_app cannot DELETE from append-only ai_usage_ledger.
  await assert.rejects(async () => {
    await runWithTenant(TENANT, () => db.app!.write((q) => q('delete from rock.ai_usage_ledger where tenant_id = $1', [TENANT])));
  });
});

test('Step 0: enforceGovernedAiPreflight matches endpoint_origin, enforces DLP fail-closed in real mode, and controls qa_assistant fields', async () => {
  // Ensure fresh quota allowance independent of the preceding concurrency cap test.
  assert.equal((await api(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['name', 'stage'],
    allowFreeText: false,
    maxTokensPerReq: 500,
    dailyUserTokenCap: 5000,
    dailyTenantTokenCap: 50000,
    enabled: true,
  })).status, 201);
  const ctx = { tenantId: TENANT, userId: USER.aoki, isAdmin: false, roles: ['rep'] };
  // Route 'zdr-main' is approved for https://api.openai.com; mismatched origin must be rejected with 403.
  await assert.rejects(
    async () => runWithTenant(TENANT, () => enforceGovernedAiPreflight(db, ctx, {
      purpose: 'qa_assistant',
      targetUrl: 'https://evil.example.com/v1/chat/completions',
      estimatedTokens: 10,
    })),
    (e: any) => e?.status === 403 && e?.code === 'AI_ROUTE_NOT_APPROVED',
  );

  // Matching origin succeeds and records usage cleanly.
  const ok = await runWithTenant(TENANT, () => enforceGovernedAiPreflight(db, ctx, {
    purpose: 'qa_assistant',
    targetUrl: 'https://api.openai.com/v1/chat/completions',
    estimatedTokens: 5,
  }));
  assert.equal(ok.routeKey, 'zdr-main');
  await runWithTenant(TENANT, () => recordGovernedAiUsage(db, ctx, {
    purpose: 'qa_assistant', routeKey: ok.routeKey, model: 'test-model', promptTokens: 3, completionTokens: 2,
  }));

  // Default qa_assistant policy excludes lost_reason and activity_body unless explicitly allow-listed with allowFreeText.
  const defFields = await runWithTenant(TENANT, () => getQaAssistantFieldPolicy(db, TENANT));
  assert.equal(defFields.allowLostReason, false);
  assert.equal(defFields.allowActivityBody, false);

  assert.equal((await api(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['name', 'lost_reason', 'activity_body', 'management_note'],
    allowFreeText: true,
    maxTokensPerReq: 500,
    dailyUserTokenCap: 5000,
    dailyTenantTokenCap: 50000,
    enabled: true,
  })).status, 201);
  const optInFields = await runWithTenant(TENANT, () => getQaAssistantFieldPolicy(db, TENANT));
  assert.equal(optInFields.allowLostReason, true);
  assert.equal(optInFields.allowActivityBody, true);

  // Missing Presidio fails closed (503 DLP_UNAVAILABLE) when requirePresidio=true.
  delete process.env.ROCK_PRESIDIO_URL;
  await assert.rejects(
    () => runDlpScrub('テスト太郎 test@example.com', { requirePresidio: true }),
    (e: any) => e?.status === 503 && e?.code === 'DLP_UNAVAILABLE',
  );

  // Preview stream endpoint explicitly marks itself as governed-preview.
  const conv = await api(USER.aoki, 'POST', '/ai/conversations', { purpose: 'qa_assistant', routeKey: 'zdr-main', title: 'HeaderCheck' });
  const rawRes = await app.request(`/api/ai/conversations/${conv.body.id}/stream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
    body: JSON.stringify({ prompt: 'ping' }),
  });
  assert.equal(rawRes.status, 200);
  assert.equal(rawRes.headers.get('X-Rock-Ai-Mode'), 'governed-preview');
});

test('PR #22 P1-1: recordGovernedAiUsage persists actual usage even when exceeding quota and blocks next preflight', async () => {
  const ctx = { tenantId: TENANT, userId: USER.aoki, isAdmin: false, roles: ['rep'] };
  const curUsage = Number((await runWithTenant(TENANT, () => db.read((q) => q(
    "select coalesce(sum(prompt_tokens + completion_tokens), 0)::bigint as total from rock.ai_usage_ledger where tenant_id = $1 and user_id = $2 and created_at >= date_trunc('day', now())",
    [TENANT, USER.aoki],
  )))).rows[0]?.total ?? 0);

  assert.equal((await api(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['name', 'stage'],
    allowFreeText: false,
    maxTokensPerReq: 20,
    dailyUserTokenCap: curUsage + 15,
    dailyTenantTokenCap: curUsage + 50000,
    enabled: true,
  })).status, 201);

  // Prompt estimate fits within both limits (10 <= 15 and 10 <= 20).
  const pre = await runWithTenant(TENANT, () => enforceGovernedAiPreflight(db, ctx, {
    purpose: 'qa_assistant',
    targetUrl: 'https://api.openai.com/v1/chat/completions',
    estimatedTokens: 10,
  }));
  assert.equal(pre.policyEnforced, true);

  // Completed call actually consumed 35 tokens (> maxTokensPerReq 20 and > remaining daily budget 15).
  await runWithTenant(TENANT, () => recordGovernedAiUsage(db, ctx, {
    purpose: 'qa_assistant',
    routeKey: pre.routeKey,
    model: 'over-budget-model',
    promptTokens: 10,
    completionTokens: 25,
  }));

  const afterUsage = Number((await runWithTenant(TENANT, () => db.read((q) => q(
    "select coalesce(sum(prompt_tokens + completion_tokens), 0)::bigint as total from rock.ai_usage_ledger where tenant_id = $1 and user_id = $2 and created_at >= date_trunc('day', now())",
    [TENANT, USER.aoki],
  )))).rows[0]?.total ?? 0);
  assert.equal(afterUsage, curUsage + 35);

  // Subsequent preflight must now be rejected with 429 AI_QUOTA_EXCEEDED.
  await assert.rejects(
    async () => runWithTenant(TENANT, () => enforceGovernedAiPreflight(db, ctx, {
      purpose: 'qa_assistant',
      targetUrl: 'https://api.openai.com/v1/chat/completions',
      estimatedTokens: 1,
    })),
    (e: any) => e?.status === 429 && e?.code === 'AI_QUOTA_EXCEEDED',
  );
});

test('Step 1b-3: GET /ai/governance/usage is admin-only with denial audit and matches ledger aggregates', async () => {
  const denied = await api(USER.aoki, 'GET', '/ai/governance/usage');
  assert.equal(denied.status, 403);
  const deniedAudit = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'ai_usage.list' and outcome = 'denied'",
    [TENANT],
  )))).rows[0]?.n ?? 0;
  assert.ok(deniedAudit >= 1);

  const ok = await api(USER.director, 'GET', '/ai/governance/usage');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.effectiveMode, 'synthetic-only');
  assert.equal(ok.body.presidioConfigured, false);
  assert.ok(ok.body.today.totalTokens > 0);
  assert.equal(ok.body.today.totalTokens, ok.body.today.promptTokens + ok.body.today.completionTokens);
  assert.ok(Array.isArray(ok.body.byPurpose) && ok.body.byPurpose.length >= 1);
  assert.ok(Array.isArray(ok.body.items) && ok.body.items.some((x: any) => x.model === 'over-budget-model'));
});
