import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_pr0_history';
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy({ externalAi: true, mcp: true });
process.env.ROCK_PUBLIC_API_ENABLED = 'true';

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
const servers: Server[] = [];

type CapturedRequest = { url: string; headers: Record<string, string | string[] | undefined>; rawBody: string; body: any };

const jsonRes = (res: any, status: number, payload: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
};

async function startMockServer(handler: (req: any, res: any, captured: CapturedRequest) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body: any = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = null; }
    handler(req, res, { url: req.url ?? '/', headers: req.headers, rawBody, body });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function api(user: string | null, method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>) {
  const r = await app.request('/api' + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-rock-user': user } : {}),
      ...(extraHeaders ?? {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}

async function apiOk(user: string, method: string, path: string, body?: unknown, expectedStatus = 200) {
  const r = await api(user, method, path, body);
  assert.equal(r.status, expectedStatus, `${method} ${path} -> ${r.status} ${r.text}`);
  return r.body;
}

async function issueToken(userId: string, scopes: string[], name: string): Promise<string> {
  const raw = `rock_pat_${TENANT}.${randomBytes(24).toString('base64url')}`;
  const hash = createHash('sha256').update(raw).digest('hex');
  await runWithTenant(TENANT, () => db.write((q) => q(
    `insert into rock.api_token (tenant_id, user_id, name, token_hash, token_prefix, scopes, expires_at, created_by)
     values ($1, $2, $3, $4, $5, $6::jsonb, now() + interval '30 days', $7)`,
    [TENANT, userId, name, hash, raw.slice(-6), JSON.stringify(scopes), USER.director],
  )));
  return raw;
}

async function mcpGetDeal(token: string, id: string): Promise<{ isError: boolean; data: any }> {
  const r = await app.request('/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_deal', arguments: { id } } }),
  });
  assert.equal(r.status, 200, `MCP get_deal status ${r.status}`);
  const j = await r.json() as any;
  assert.equal(j.error, undefined, JSON.stringify(j.error));
  const text = j.result.content[0].text;
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch { /* keep string */ }
  return { isError: Boolean(j.result.isError), data: parsed };
}

function extractToolPayload(apiStyle: 'chat' | 'responses', requestBody: any): any {
  if (apiStyle === 'chat') {
    const toolMsg = [...(requestBody.messages ?? [])].reverse().find((m: any) => m.role === 'tool');
    assert.ok(toolMsg, 'expected tool message in chat request');
    return JSON.parse(toolMsg.content);
  }
  const fnOut = [...(requestBody.input ?? [])].reverse().find((m: any) => m.type === 'function_call_output');
  assert.ok(fnOut, 'expected function_call_output in responses request');
  return JSON.parse(fnOut.output);
}

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
  await db.close();
});

async function setupDealWithAllEventKinds() {
  const customKey = 'pr0_tier';
  await apiOk(USER.director, 'POST', '/custom-fields', {
    objectType: 'deal', key: customKey, label: 'PR0ランク', type: 'text', required: false,
  }, 201);

  const accounts = await apiOk(USER.aoki, 'GET', '/accounts');
  const accountId = accounts[0].id;

  const c1 = await apiOk(USER.aoki, 'POST', '/contacts', {
    accountId, name: 'OLD_CONTACT_SENTINEL_901', email: 'old-901@example.test',
  }, 201);
  const c2 = await apiOk(USER.aoki, 'POST', '/contacts', {
    accountId, name: 'NEW_CONTACT_SENTINEL_902', email: 'new-902@example.test',
  }, 201);
  const c3 = await apiOk(USER.aoki, 'POST', '/contacts', {
    accountId, name: 'ROLE_CONTACT_SENTINEL_903', email: 'role-903@example.test',
  }, 201);

  const deal = await apiOk(USER.aoki, 'POST', '/deals', {
    name: 'PR0検証商談',
    accountId,
    amount: 500_000,
    closeDate: '2027-06-30',
    stage: 'contact',
    primaryContactId: c1.id,
    custom: { [customKey]: 'CUSTOM_OLD_SENTINEL_911' },
  }, 201);

  // Add allowed activity note
  await apiOk(USER.aoki, 'POST', `/deals/${deal.id}/notes`, { kind: 'note', body: 'ALLOWED_NOTE_SENTINEL_950' }, 201);

  // Change primary contact (creates contact event with old/new contact names)
  let current = await apiOk(USER.aoki, 'GET', `/deals/${deal.id}`);
  current = await apiOk(USER.aoki, 'PATCH', `/deals/${deal.id}`, {
    version: current.version,
    primaryContactId: c2.id,
  });

  // Add contact role (creates contact event with role body/new_value)
  const rolesBefore = await apiOk(USER.aoki, 'GET', `/deals/${deal.id}/contacts`);
  await apiOk(USER.aoki, 'POST', `/deals/${deal.id}/contacts`, {
    contactId: c3.id,
    role: 'decision_maker',
    isPrimary: false,
    note: 'ROLE_NOTE_SENTINEL_904',
    contactRolesToken: rolesBefore.contactRolesToken,
  }, 201);

  // Change custom field (creates custom event with old/new JSON values)
  current = await apiOk(USER.aoki, 'GET', `/deals/${deal.id}`);
  current = await apiOk(USER.aoki, 'PATCH', `/deals/${deal.id}`, {
    version: current.version,
    custom: { [customKey]: 'CUSTOM_NEW_SENTINEL_912' },
  });

  // Change management note twice (creates management_note event with old/new values)
  current = await apiOk(USER.east, 'PATCH', `/deals/${deal.id}`, {
    version: current.version,
    managementNote: 'MGMT_OLD_SENTINEL_921',
  });
  current = await apiOk(USER.director, 'PATCH', `/deals/${deal.id}`, {
    version: current.version,
    managementNote: 'MGMT_NEW_SENTINEL_922',
  });

  // Add one more allowed event so ordering and counts are clear
  await apiOk(USER.aoki, 'POST', `/deals/${deal.id}/notes`, { kind: 'call', body: 'ALLOWED_CALL_SENTINEL_951' }, 201);

  // Fetch exact raw timestamps and actors of excluded events for strict absence assertions
  const excludedRows = (await runWithTenant(TENANT, () => db.read((q) => q(
    `select e.id, e.kind, e.body, e.old_value, e.new_value, e.created_at, u.name as actor
       from rock.deal_event e join rock.app_user u on u.id = e.actor_id and u.tenant_id = e.tenant_id
      where e.tenant_id = $1 and e.deal_id = $2 and e.kind = any($3::text[])
      order by e.created_at desc, e.id desc`,
    [TENANT, deal.id, ['contact', 'custom', 'management_note']],
  )))).rows;
  assert.ok(excludedRows.length >= 5, `expected contact/custom/management_note events, got ${excludedRows.length}`);

  // Set distinctive created_at timestamps on excluded events to ensure timestamp absence is provable
  const distinctBaseMs = Date.UTC(2026, 0, 15, 3, 4, 5, 678);
  const excludedTimestamps: string[] = [];
  await runWithTenant(TENANT, () => db.write(async (q) => {
    for (let i = 0; i < excludedRows.length; i += 1) {
      const ts = new Date(distinctBaseMs + i * 1000).toISOString();
      await q('update rock.deal_event set created_at = $1::timestamptz where id = $2', [ts, excludedRows[i].id]);
      excludedTimestamps.push(ts.slice(0, 19));
    }
  }));

  const allowedRows = (await runWithTenant(TENANT, () => db.read((q) => q(
    `select e.id, e.kind, e.body, e.created_at
       from rock.deal_event e
      where e.tenant_id = $1 and e.deal_id = $2 and not (e.kind = any($3::text[]))
      order by e.created_at desc, e.id desc`,
    [TENANT, deal.id, ['contact', 'custom', 'management_note']],
  )))).rows;

  return {
    dealId: deal.id,
    customKey,
    excludedRows,
    excludedTimestamps,
    allowedRows,
    sentinels: [
      'OLD_CONTACT_SENTINEL_901',
      'NEW_CONTACT_SENTINEL_902',
      'ROLE_CONTACT_SENTINEL_903',
      'ROLE_NOTE_SENTINEL_904',
      'CUSTOM_OLD_SENTINEL_911',
      'CUSTOM_NEW_SENTINEL_912',
      'MGMT_OLD_SENTINEL_921',
      'MGMT_NEW_SENTINEL_922',
      'decision_maker',
      'カスタム項目を更新',
    ],
  };
}

test('AI assistant and MCP exclude contact, custom, and management_note history across roles, policies, and API styles while preserving MCP current values and unchanged paths', async () => {
  const fixture = await setupDealWithAllEventKinds();
  const repToken = await issueToken(USER.aoki, ['mcp:read'], 'PR0 Rep MCP');
  const mgrToken = await issueToken(USER.east, ['mcp:read'], 'PR0 Mgr MCP');
  const adminToken = await issueToken(USER.director, ['mcp:read'], 'PR0 Admin MCP');
  const pubToken = await issueToken(USER.director, ['api:read'], 'PR0 Public Read');

  // 1. MCP get_deal excludes all 3 history kinds for rep, manager, and admin, while preserving current values
  for (const [label, token, expectMgmt] of [
    ['rep', repToken, false],
    ['manager', mgrToken, true],
    ['admin', adminToken, true],
  ] as const) {
    const res = await mcpGetDeal(token, fixture.dealId);
    assert.equal(res.isError, false, label);
    const events: any[] = res.data.events;
    assert.ok(Array.isArray(events));
    assert.equal(events.length, fixture.allowedRows.length, `${label}: event count matches allowed rows only`);
    assert.deepEqual(events.map((e) => e.id), fixture.allowedRows.map((e) => e.id), `${label}: exact order of allowed events`);
    for (const badKind of ['contact', 'custom', 'management_note']) {
      assert.equal(events.some((e) => e.kind === badKind), false, `${label}: must not contain ${badKind} event`);
    }
    const eventsJson = JSON.stringify(events);
    for (const s of fixture.sentinels) {
      assert.equal(eventsJson.includes(s), false, `${label}: events must not contain ${s}`);
    }
    for (const ts of fixture.excludedTimestamps) {
      assert.equal(eventsJson.includes(ts), false, `${label}: events must not contain excluded timestamp ${ts}`);
    }
    // Current custom value is preserved on MCP get_deal
    assert.equal(res.data.custom?.[fixture.customKey], 'CUSTOM_NEW_SENTINEL_912', `${label}: current custom value preserved`);
    // Authorized current management_note is preserved on MCP get_deal
    if (expectMgmt) {
      assert.equal(res.data.management_note, 'MGMT_NEW_SENTINEL_922', `${label}: current management_note preserved`);
    } else {
      assert.equal(Object.hasOwn(res.data, 'management_note'), false, `${label}: rep must not see current management_note`);
    }
  }

  // 2. Unchanged paths still expose the 3 history kinds
  const uiDetail = await apiOk(USER.director, 'GET', `/deals/${fixture.dealId}`);
  for (const kind of ['contact', 'custom', 'management_note']) {
    assert.ok(uiDetail.events.some((e: any) => e.kind === kind), `GET /deals/:id keeps ${kind}`);
  }
  const pubDetail = await api(null, 'GET', `/v1/deals/${fixture.dealId}`, undefined, { authorization: `Bearer ${pubToken}` });
  assert.equal(pubDetail.status, 200, pubDetail.text);
  for (const kind of ['contact', 'custom', 'management_note']) {
    assert.ok(pubDetail.body.events.some((e: any) => e.kind === kind), `GET /v1/deals/:id keeps ${kind}`);
  }
  const timeline = await apiOk(USER.director, 'GET', `/deals/${fixture.dealId}/timeline?limit=50`);
  const timelineText = JSON.stringify(timeline.entries ?? []);
  assert.ok(timelineText.includes('CUSTOM_NEW_SENTINEL_912'), 'GET /deals/:id/timeline keeps custom event');
  assert.ok(timelineText.includes('MGMT_NEW_SENTINEL_922'), 'GET /deals/:id/timeline keeps management_note event');
  assert.ok(timelineText.includes('NEW_CONTACT_SENTINEL_902'), 'GET /deals/:id/timeline keeps contact event');
  const review = await apiOk(USER.director, 'GET', '/review?since=2026-01-01');
  const reviewDeal = (review.items ?? []).find((d: any) => d.id === fixture.dealId);
  assert.ok(reviewDeal, 'GET /review includes target open deal');
  const reviewKinds = new Set((reviewDeal.changes ?? []).map((e: any) => e.kind));
  for (const kind of ['contact', 'custom', 'management_note']) {
    assert.ok(reviewKinds.has(kind), `GET /review keeps ${kind}`);
  }

  // 3. AI assistant mock server testing Chat Completions & Responses API, with & without purpose policy, and disabled policy / gate
  let modelHits = 0;
  let capturedToolRequests: CapturedRequest[] = [];
  let nextDealId = fixture.dealId;
  const mock = await startMockServer((req, res, captured) => {
    if (req.method === 'GET' && captured.url === '/v1/models') {
      jsonRes(res, 200, {
        object: 'list',
        data: [
          { id: 'gpt-4.1-mini', type: 'chat' },
          { id: 'gpt-6.1-terra', type: 'chat' },
        ],
      });
      return;
    }
    if (req.method === 'POST' && captured.url === '/v1/chat/completions') {
      modelHits += 1;
      const hasTool = Array.isArray(captured.body?.messages) && captured.body.messages.some((m: any) => m.role === 'tool');
      if (!hasTool) {
        jsonRes(res, 200, {
          model: captured.body.model,
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_pr0', type: 'function', function: { name: 'get_deal_details', arguments: JSON.stringify({ dealId: nextDealId }) } }] } }],
        });
        return;
      }
      capturedToolRequests.push(captured);
      jsonRes(res, 200, {
        model: captured.body.model,
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        choices: [{ message: { role: 'assistant', content: '確認完了' } }],
      });
      return;
    }
    if (req.method === 'POST' && captured.url === '/v1/responses') {
      modelHits += 1;
      const hasTool = Array.isArray(captured.body?.input) && captured.body.input.some((m: any) => m.type === 'function_call_output');
      if (!hasTool) {
        jsonRes(res, 200, {
          model: captured.body.model,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          output: [{ type: 'function_call', call_id: 'fc_pr0', name: 'get_deal_details', arguments: JSON.stringify({ dealId: nextDealId }) }],
        });
        return;
      }
      capturedToolRequests.push(captured);
      jsonRes(res, 200, {
        model: captured.body.model,
        usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Responses確認完了' }] }],
      });
      return;
    }
    jsonRes(res, 404, { error: 'not found' });
  });

  const provider = await apiOk(USER.director, 'POST', '/ai-gateway/providers', {
    provider: 'openai',
    label: 'PR0 Mock OpenAI',
    baseUrl: mock.url + '/v1',
    apiKey: 'sk-mock-openai-test-key',
  }, 201);
  const pid = provider.provider.id;

  const assertAiExcludes = async (label: string, user: string, model: string, apiStyle: 'chat' | 'responses', expectActivityBody: boolean) => {
    await apiOk(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: pid, model, effort: null });
    capturedToolRequests = [];
    const reply = await apiOk(user, 'POST', '/ai-assistant/chat', {
      messages: [{ role: 'user', content: 'この商談の詳細を確認' }],
      historyVersion: 2,
    });
    assert.equal(reply.steps[0]?.name, 'get_deal_details', label);
    assert.equal(capturedToolRequests.length, 1, label);
    const toolPayload = extractToolPayload(apiStyle, capturedToolRequests[0].body);
    assert.equal(toolPayload.truncated, undefined, `${label}: tool result must not be truncated`);
    const events: any[] = toolPayload.recentEvents;
    assert.ok(Array.isArray(events), label);
    assert.equal(events.length, fixture.allowedRows.length, `${label}: exact allowed event count`);
    assert.deepEqual(events.map((e) => e.kind), fixture.allowedRows.map((e) => e.kind), `${label}: exact event kind order`);
    for (const badKind of ['contact', 'custom', 'management_note']) {
      assert.equal(events.some((e) => e.kind === badKind), false, `${label}: must exclude ${badKind}`);
    }
    const eventsJson = JSON.stringify(events);
    for (const s of fixture.sentinels) {
      assert.equal(eventsJson.includes(s), false, `${label}: must exclude sentinel ${s}`);
    }
    for (const ts of fixture.excludedTimestamps) {
      assert.equal(eventsJson.includes(ts), false, `${label}: must exclude timestamp ${ts}`);
    }
    // Check body visibility matches purpose policy so we prove the payload itself was actually inspected
    if (expectActivityBody) {
      assert.ok(eventsJson.includes('ALLOWED_CALL_SENTINEL_951'), `${label}: allowed body present under active free-text policy`);
    } else {
      assert.equal(eventsJson.includes('ALLOWED_CALL_SENTINEL_951'), false, `${label}: body excluded when policy inactive`);
    }
    // Also verify managementNote / custom are not leaked in AI deal summary
    assert.equal(JSON.stringify(toolPayload).includes('MGMT_NEW_SENTINEL_922'), false, `${label}: current management note absent`);
    assert.equal(JSON.stringify(toolPayload).includes('CUSTOM_NEW_SENTINEL_912'), false, `${label}: current custom absent`);
  };

  // (a) No purpose policy: Chat Completions (manager & admin)
  await assertAiExcludes('no-policy/chat/manager', USER.east, 'gpt-4.1-mini', 'chat', false);
  await assertAiExcludes('no-policy/chat/admin', USER.director, 'gpt-4.1-mini', 'chat', false);
  // (b) No purpose policy: Responses API (manager & admin)
  await assertAiExcludes('no-policy/responses/manager', USER.east, 'gpt-6.1-terra', 'responses', false);
  await assertAiExcludes('no-policy/responses/admin', USER.director, 'gpt-6.1-terra', 'responses', false);

  // Register approved route + enabled qa_assistant policy allowing free text & event fields
  await apiOk(USER.director, 'POST', '/ai/governance/routes', {
    routeKey: 'pr0-local-route',
    provider: 'openai',
    endpointOrigin: mock.url,
    zdrAttested: true,
    expiresAt: '2099-01-01T00:00:00Z',
    enabled: true,
  }, 201);
  await apiOk(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['id', 'name', 'stage', 'deal', 'recentEvents', 'kind', 'actor', 'createdAt', 'oldValue', 'newValue', 'activity_body', 'lost_reason'],
    allowFreeText: true,
    enabled: true,
  }, 201);

  // (c) Active purpose policy: Chat Completions
  await assertAiExcludes('active-policy/chat/manager', USER.east, 'gpt-4.1-mini', 'chat', true);
  await assertAiExcludes('active-policy/chat/admin', USER.director, 'gpt-4.1-mini', 'chat', true);
  // (d) Active purpose policy: Responses API
  await assertAiExcludes('active-policy/responses/manager', USER.east, 'gpt-6.1-terra', 'responses', true);
  await assertAiExcludes('active-policy/responses/admin', USER.director, 'gpt-6.1-terra', 'responses', true);

  // (e) Disabled purpose policy -> 0 requests sent to model
  await apiOk(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['id', 'name', 'stage'],
    allowFreeText: false,
    enabled: false,
  }, 201);
  const hitsBeforeDisabled = modelHits;
  const blockedByPolicy = await api(USER.director, 'POST', '/ai-assistant/chat', {
    messages: [{ role: 'user', content: '商談詳細' }],
    historyVersion: 2,
  });
  assert.equal(blockedByPolicy.status, 403, blockedByPolicy.text);
  assert.equal(modelHits, hitsBeforeDisabled, 'disabled purpose policy must send 0 requests to model');

  // (f) Emergency stop -> 0 requests sent to model
  await apiOk(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['id', 'name', 'stage'],
    allowFreeText: false,
    enabled: true,
  }, 201);
  await apiOk(USER.director, 'POST', '/ai-gateway/emergency-stop', { reason: 'PR0 test' });
  const hitsBeforeStop = modelHits;
  const blockedByStop = await api(USER.director, 'POST', '/ai-assistant/chat', {
    messages: [{ role: 'user', content: '商談詳細' }],
    historyVersion: 2,
  });
  assert.equal(blockedByStop.status, 503, blockedByStop.text);
  assert.equal(modelHits, hitsBeforeStop, 'emergency stop must send 0 requests to model');
  await apiOk(USER.director, 'POST', '/ai-gateway/emergency-resume', {});

  // Cleanup provider
  await apiOk(USER.director, 'DELETE', '/ai-gateway/assistant');
  await apiOk(USER.director, 'DELETE', `/ai-gateway/providers/${pid}`);
});

test('SQL pre-LIMIT exclusion preserves older allowed events even after 200+ newer contact/custom/management_note events', async () => {
  const accounts = await apiOk(USER.aoki, 'GET', '/accounts');
  const deal = await apiOk(USER.aoki, 'POST', '/deals', {
    name: 'PR0大量履歴検証',
    accountId: accounts[0].id,
    amount: 100_000,
    closeDate: '2027-06-30',
    stage: 'contact',
  }, 201);

  // Backdate the initial 'created' event and insert 205 older allowed note events, then 210 newer excluded events
  const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await q(
      `update rock.deal_event set created_at = $1::timestamptz where tenant_id = $2 and deal_id = $3 and kind = 'created'`,
      [new Date(baseMs - 10_000).toISOString(), TENANT, deal.id],
    );
    for (let i = 1; i <= 205; i += 1) {
      await q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, created_at)
         values ($1, $2, $3, 'note', $4, $5::timestamptz)`,
        [TENANT, deal.id, USER.aoki, `n${i}`, new Date(baseMs + i * 1000).toISOString()],
      );
    }
    const excludedKinds = ['contact', 'custom', 'management_note'] as const;
    for (let i = 0; i < 210; i += 1) {
      const kind = excludedKinds[i % 3];
      await q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
        [TENANT, deal.id, USER.director, kind, `EX_BODY_${i}`, `EX_OLD_${i}`, `EX_NEW_${i}`, new Date(baseMs + (1000 + i) * 1000).toISOString()],
      );
    }
  }));

  // 1. MCP get_deal must return exactly 200 allowed events (no excluded events crowding out older notes)
  const adminToken = await issueToken(USER.director, ['mcp:read'], 'PR0 Bulk MCP');
  const mcpRes = await mcpGetDeal(adminToken, deal.id);
  assert.equal(mcpRes.isError, false);
  const mcpEvents: any[] = mcpRes.data.events;
  assert.equal(mcpEvents.length, 200, 'MCP must fill full 200-event cap with allowed events');
  assert.equal(mcpEvents.some((e) => ['contact', 'custom', 'management_note'].includes(e.kind)), false);
  assert.equal(mcpEvents[0].body, 'n205');
  assert.equal(mcpEvents[199].body, 'n6');

  // 2. AI assistant get_deal_details must return 10 older allowed events and must NOT be truncated
  const capturedReqs: CapturedRequest[] = [];
  const mock = await startMockServer((req, res, captured) => {
    if (req.method === 'GET' && captured.url === '/v1/models') {
      jsonRes(res, 200, { object: 'list', data: [{ id: 'gpt-4.1-mini', type: 'chat' }] });
      return;
    }
    if (req.method === 'POST' && captured.url === '/v1/chat/completions') {
      const hasTool = Array.isArray(captured.body?.messages) && captured.body.messages.some((m: any) => m.role === 'tool');
      if (!hasTool) {
        jsonRes(res, 200, {
          model: 'gpt-4.1-mini',
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc_bulk', type: 'function', function: { name: 'get_deal_details', arguments: JSON.stringify({ dealId: deal.id }) } }] } }],
        });
        return;
      }
      capturedReqs.push(captured);
      jsonRes(res, 200, {
        model: 'gpt-4.1-mini',
        usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        choices: [{ message: { role: 'assistant', content: '大量履歴確認完了' } }],
      });
      return;
    }
    jsonRes(res, 404, { error: 'not found' });
  });

  // Enable free text on qa_assistant so we can verify exact n205..n196 order & absence of EX_*
  await apiOk(USER.director, 'POST', '/ai/governance/routes', {
    routeKey: 'pr0-bulk-route',
    provider: 'openai',
    endpointOrigin: mock.url,
    zdrAttested: true,
    expiresAt: '2099-01-01T00:00:00Z',
    enabled: true,
  }, 201);
  await apiOk(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['id', 'name', 'stage', 'deal', 'recentEvents', 'kind', 'actor', 'createdAt', 'oldValue', 'newValue', 'activity_body'],
    allowFreeText: true,
    enabled: true,
  }, 201);

  const provider = await apiOk(USER.director, 'POST', '/ai-gateway/providers', {
    provider: 'openai',
    label: 'PR0 Bulk OpenAI',
    baseUrl: mock.url + '/v1',
    apiKey: 'sk-bulk-openai-test-key',
  }, 201);
  await apiOk(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: provider.provider.id, model: 'gpt-4.1-mini', effort: null });

  const reply = await apiOk(USER.director, 'POST', '/ai-assistant/chat', {
    messages: [{ role: 'user', content: '大量履歴を確認' }],
    historyVersion: 2,
  });
  assert.equal(reply.steps[0]?.name, 'get_deal_details');
  assert.equal(capturedReqs.length, 1);
  const payload = extractToolPayload('chat', capturedReqs[0]!.body);
  assert.equal(payload.truncated, undefined, 'AI tool output must not be truncated');
  assert.equal(payload.recentEvents.length, 10, 'AI must fill full 10-event cap with older allowed events');
  assert.deepEqual(payload.recentEvents.map((e: any) => e.body), ['n205', 'n204', 'n203', 'n202', 'n201', 'n200', 'n199', 'n198', 'n197', 'n196']);
  const payloadStr = JSON.stringify(payload);
  assert.equal(payloadStr.includes('EX_BODY_'), false);
  assert.equal(payloadStr.includes('EX_OLD_'), false);
  assert.equal(payloadStr.includes('EX_NEW_'), false);

  await apiOk(USER.director, 'DELETE', '/ai-gateway/assistant');
  await apiOk(USER.director, 'DELETE', `/ai-gateway/providers/${provider.provider.id}`);
});

test('historyVersion marker gates conversation history and x-opencode-session continuity while preserving 422 validation', async () => {
  const seen: CapturedRequest[] = [];
  const mock = await startMockServer((req, res, captured) => {
    if (req.method === 'GET' && captured.url === '/v1/models') {
      jsonRes(res, 200, {
        object: 'list',
        data: [{ id: 'oc-model', type: 'chat', capabilities: { tools: { supported: true }, reasoning: { supported: false } } }],
      });
      return;
    }
    if (req.method === 'POST' && captured.url === '/openai/v1/chat/completions') {
      seen.push(captured);
      jsonRes(res, 200, {
        model: 'oc-model',
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        choices: [{ message: { role: 'assistant', content: '応答です' } }],
      });
      return;
    }
    jsonRes(res, 404, { error: 'not found' });
  });

  await apiOk(USER.director, 'POST', '/ai/governance/routes', {
    routeKey: 'pr0-history-marker-route',
    provider: 'opencode_go',
    endpointOrigin: mock.url,
    zdrAttested: true,
    expiresAt: '2099-01-01T00:00:00Z',
    enabled: true,
  }, 201);
  await apiOk(USER.director, 'POST', '/ai/governance/policies', {
    purpose: 'qa_assistant',
    allowedFields: ['id', 'name', 'stage'],
    allowFreeText: false,
    enabled: true,
  }, 201);

  const provider = await apiOk(USER.director, 'POST', '/ai-gateway/providers', {
    provider: 'opencode_go',
    label: 'PR0 History Marker OpenCode',
    baseUrl: mock.url,
    apiKey: 'oc_sk_pr0_marker_demo_key',
  }, 201);
  await apiOk(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: provider.provider.id, model: 'oc-model', effort: null });

  const oldHistory = [
    { role: 'user', content: 'PRIOR_USER_SENTINEL_701' },
    { role: 'assistant', content: 'PRIOR_ASSISTANT_SENTINEL_702' },
    { role: 'user', content: 'LATEST_QUESTION_703' },
  ];
  const sameSession = 'session-pr0-marker-0001';

  // Missing or mismatched historyVersion: only latest question sent, fresh x-opencode-session each time
  const badMarkers: Array<[string, Record<string, unknown>]> = [
    ['omitted', {}],
    ['v1', { historyVersion: 1 }],
    ['string', { historyVersion: '2' }],
    ['null', { historyVersion: null }],
  ];
  const seenSessions = new Set<string>();
  for (const [label, marker] of badMarkers) {
    seen.length = 0;
    await apiOk(USER.aoki, 'POST', '/ai-assistant/chat', {
      messages: oldHistory,
      sessionId: sameSession,
      ...marker,
    });
    assert.equal(seen.length, 1, label);
    const nonSystemMsgs = (seen[0].body.messages ?? []).filter((m: any) => m.role !== 'system');
    assert.deepEqual(nonSystemMsgs, [{ role: 'user', content: 'LATEST_QUESTION_703' }], `${label}: only latest user question sent`);
    const bodyText = JSON.stringify(seen[0].body.messages);
    assert.equal(bodyText.includes('PRIOR_USER_SENTINEL_701'), false, label);
    assert.equal(bodyText.includes('PRIOR_ASSISTANT_SENTINEL_702'), false, label);
    const sid = String(seen[0].headers['x-opencode-session'] ?? '');
    assert.match(sid, /^ses_[a-f0-9]{32}$/, label);
    assert.equal(seenSessions.has(sid), false, `${label}: x-opencode-session must differ on every request`);
    seenSessions.add(sid);
  }

  // Consecutive missing-marker calls also get different x-opencode-session values
  seen.length = 0;
  await apiOk(USER.aoki, 'POST', '/ai-assistant/chat', { messages: oldHistory, sessionId: sameSession });
  await apiOk(USER.aoki, 'POST', '/ai-assistant/chat', { messages: oldHistory, sessionId: sameSession });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].headers['x-opencode-session'], seen[1].headers['x-opencode-session']);

  // Valid historyVersion: preserves history and keeps stable x-opencode-session; new sessionId changes it
  seen.length = 0;
  await apiOk(USER.aoki, 'POST', '/ai-assistant/chat', { messages: oldHistory, sessionId: sameSession, historyVersion: 2 });
  await apiOk(USER.aoki, 'POST', '/ai-assistant/chat', { messages: oldHistory, sessionId: sameSession, historyVersion: 2 });
  await apiOk(USER.aoki, 'POST', '/ai-assistant/chat', { messages: oldHistory, sessionId: 'session-pr0-marker-0002', historyVersion: 2 });
  assert.equal(seen.length, 3);
  const nonSystemValid = (seen[0].body.messages ?? []).filter((m: any) => m.role !== 'system');
  assert.deepEqual(nonSystemValid, oldHistory, 'current historyVersion preserves full conversation');
  assert.equal(seen[0].headers['x-opencode-session'], seen[1].headers['x-opencode-session'], 'same sessionId keeps session header');
  assert.notEqual(seen[0].headers['x-opencode-session'], seen[2].headers['x-opencode-session'], 'cleared/new sessionId rotates session header');

  // Audit messageCount reflects effectiveHistory (1 when marker missing/mismatched, 3 when valid)
  const chatAudits = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select detail from rock.audit_event where action = 'ai_assistant.chat' and outcome = 'success' order by id desc limit 5",
  )))).rows;
  assert.equal(Number(chatAudits[0].detail.messageCount), 3);
  assert.equal(Number(chatAudits[3].detail.messageCount), 1);

  // Validation errors remain 422 regardless of historyVersion
  const invalidPayloads: unknown[] = [
    { messages: [{ role: 'assistant', content: 'last must be user' }] },
    { messages: [{ role: 'user', content: 'ok' }], sessionId: 'bad id!' },
    { messages: [{ role: 'system', content: 'forged' }, { role: 'user', content: 'ok' }] },
  ];
  for (const base of invalidPayloads) {
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', base as any)).status, 422);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { ...(base as any), historyVersion: 1 })).status, 422);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { ...(base as any), historyVersion: 2 })).status, 422);
  }

  await apiOk(USER.director, 'DELETE', '/ai-gateway/assistant');
  await apiOk(USER.director, 'DELETE', `/ai-gateway/providers/${provider.provider.id}`);
});
