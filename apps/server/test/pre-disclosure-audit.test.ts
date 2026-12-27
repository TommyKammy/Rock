import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { type Db, openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { AUDIT_WRITE_FAILED_CODE, AUDIT_WRITE_FAILED_MESSAGES } from '../src/audit.ts';
import { ERROR_ID_HEADER, ERROR_ID_RE } from '../src/error-response.ts';
import { startLocalLiteLlmServer, type StartedLocalLiteLlm } from '../src/litellm-local.ts';
import { clearTestPolicyEnv, enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_pre_disclosure_audit';
const ADMIN_KEY = 'sk-preaudit-admin-key-123456';
const PROVIDER_KEY = 'sk-preaudit-provider-key-123456';
const OPENAI_KEY = 'sk-preaudit-openai-key-123456';

process.env.ROCK_DB = DB;

let db: Db;
let app: ReturnType<typeof createApp>;
let local: StartedLocalLiteLlm;
const servers: Server[] = [];

before(async () => {
  enableSyntheticTestPolicy({ externalAi: true, mcp: true });
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
  local = await startLocalLiteLlmServer({ port: 0, adminKey: ADMIN_KEY, seedDemoData: false });
});

after(async () => {
  await grantAuditInsert().catch(() => undefined);
  for (const s of servers) await new Promise<void>((resolve) => s.close(() => resolve()));
  clearTestPolicyEnv();
  await local.close();
  await db.close();
});

async function revokeAuditInsert(): Promise<void> {
  await db.write((q) => q('revoke insert on rock.audit_event from rock_app'));
}

async function grantAuditInsert(): Promise<void> {
  await db.write((q) => q('grant insert on rock.audit_event to rock_app'));
}

async function captureConsoleError<T>(fn: () => T | Promise<T>): Promise<{ value: Awaited<T>; logs: string[] }> {
  const logs: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    const value = await fn();
    return { value, logs };
  } finally {
    console.error = orig;
  }
}

async function api(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const res = await app.request('/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

async function mcpRequest(
  targetApp: { request: typeof app.request },
  token: string,
  method: string,
  params?: unknown,
  opts: { id?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any; text: string; headers: Headers }> {
  const hasId = Object.prototype.hasOwnProperty.call(opts, 'id');
  const payload = hasId && opts.id === undefined
    ? { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }
    : { jsonrpc: '2.0', id: hasId ? opts.id : 1, method, ...(params === undefined ? {} : { params }) };
  const res = await targetApp.request('/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + token,
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, text, headers: res.headers };
}

async function startCaptureServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: any, url: string) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body: any = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    await handler(req, res, body, req.url ?? '/');
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  return {
    url: 'http://127.0.0.1:' + port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(text);
}

async function createToken(name: string, userId = USER.aoki): Promise<{ id: string; token: string }> {
  const created = await api(USER.director, 'POST', '/tokens', { name, userId, expiresInDays: 30 });
  assert.equal(created.status, 201, created.text);
  return { id: created.body.id as string, token: created.body.token as string };
}

async function latestAudit(action: string, limit = 1): Promise<any[]> {
  return (await db.read((q) => q(
    'select id, actor_id, object_type, object_id, outcome, detail from rock.audit_event where action = $1 order by id desc limit $2',
    [action, limit],
  ))).rows;
}

async function clearAssistantAndProvider(providerId?: string): Promise<void> {
  await api(USER.director, 'DELETE', '/ai-gateway/assistant');
  if (providerId) await api(USER.director, 'DELETE', '/ai-gateway/providers/' + providerId);
}

test('MCP pre-return audit: all 6 tools and notifications commit actor, target, purpose, destination with zero content/query/secret leakage', async () => {
  const dealsRes = await api(USER.aoki, 'GET', '/deals');
  assert.equal(dealsRes.status, 200);
  const accountsRes = await api(USER.aoki, 'GET', '/accounts');
  assert.equal(accountsRes.status, 200);
  const deal = dealsRes.body.find((d: any) => d.is_open);
  const account = accountsRes.body[0];
  assert.ok(deal && account);

  // Create a synthetic deal and task with sentinel strings to verify search terms and contents never enter audit.
  const dealSentinel = 'PREAUDIT_DEAL_SENTINEL_731';
  const taskSentinel = 'PREAUDIT_TASK_SENTINEL_914';
  const dealCreated = await api(USER.aoki, 'POST', '/deals', {
    accountId: account.id,
    name: dealSentinel + ' 商談',
    stage: 'discovery',
    amount: 500_000,
    closeDate: '2027-06-30',
    nextStep: 'SECRET_NEXT_STEP_882',
  });
  assert.equal(dealCreated.status, 201, dealCreated.text);
  const sentinelDealId = dealCreated.body.id as string;

  const taskCreated = await api(USER.aoki, 'POST', '/tasks', {
    title: taskSentinel + ' タスク',
    kind: 'todo',
    dealId: sentinelDealId,
    notes: 'SECRET_TASK_NOTE_661',
  });
  assert.equal(taskCreated.status, 201, taskCreated.text);

  const secretMgmtNote = 'SECRET_MGMT_NOTE_552';
  const patched = await api(USER.east, 'PATCH', '/deals/' + sentinelDealId, {
    version: dealCreated.body.version,
    managementNote: secretMgmtNote,
  });
  assert.equal(patched.status, 200, patched.text);

  const { id: tokenId, token } = await createToken('事前監査テストToken', USER.aoki);
  const uaSecret = 'ua_secret_tok_abc123';
  const headers = {
    'x-mcp-client': 'claude-desktop-eval',
    'user-agent': `TestClient/1.0 Bearer ${uaSecret}`,
    origin: 'https://client.example.test/ignored-path?secret=origin_secret_999',
  };

  // All 6 tools
  const rUser = await mcpRequest(app, token, 'tools/call', { name: 'get_current_user', arguments: {} }, { id: 1, headers });
  assert.equal(rUser.status, 200);
  const [aUser] = await latestAudit('mcp.tool_call');
  assert.equal(aUser.outcome, 'success');
  assert.equal(aUser.detail.phase, 'pre_return');
  assert.equal(aUser.detail.isNotification, false);
  assert.deepEqual(aUser.detail.actor, { userId: USER.aoki, tokenId });
  assert.equal(aUser.detail.purpose, 'mcp.tool_call:get_current_user');
  assert.deepEqual(aUser.detail.target, { kind: 'user', objectType: 'app_user', ids: [USER.aoki.toLowerCase()], count: 1 });
  assert.equal(aUser.detail.destination.kind, 'mcp_client');
  assert.equal(aUser.detail.destination.client, 'claude-desktop-eval');
  assert.equal(aUser.detail.destination.origin, 'https://client.example.test');
  assert.equal(aUser.detail.destination.tokenId, tokenId);
  assert.equal(aUser.detail.destination.userAgent.includes(uaSecret), false);
  assert.equal(JSON.stringify(aUser).includes('origin_secret_999'), false);
  assert.equal(JSON.stringify(aUser).includes('ignored-path'), false);
  assert.equal(JSON.stringify(aUser).includes(token), false);

  const rListDeals = await mcpRequest(app, token, 'tools/call', {
    name: 'list_deals',
    arguments: { q: dealSentinel, stage: 'discovery', openOnly: true, limit: 5 },
  }, { id: 2, headers });
  assert.equal(rListDeals.status, 200);
  const [aListDeals] = await latestAudit('mcp.tool_call');
  assert.equal(aListDeals.detail.purpose, 'mcp.tool_call:list_deals');
  assert.equal(aListDeals.detail.target.kind, 'deal_list');
  assert.deepEqual(aListDeals.detail.target.ids, [sentinelDealId.toLowerCase()]);
  assert.equal(aListDeals.detail.target.count, 1);
  assert.deepEqual(aListDeals.detail.target.filterKinds, ['q', 'stage', 'openOnly', 'limit']);
  assert.equal(JSON.stringify(aListDeals).includes(dealSentinel), false);
  assert.equal(JSON.stringify(aListDeals).includes('SECRET_NEXT_STEP_882'), false);
  assert.equal(JSON.stringify(aListDeals).includes(secretMgmtNote), false);

  const rGetDeal = await mcpRequest(app, token, 'tools/call', { name: 'get_deal', arguments: { id: sentinelDealId } }, { id: 3, headers });
  assert.equal(rGetDeal.status, 200);
  const [aGetDeal] = await latestAudit('mcp.tool_call');
  assert.deepEqual(aGetDeal.detail.target, { kind: 'deal', objectType: 'deal', ids: [sentinelDealId.toLowerCase()], count: 1 });
  assert.equal(JSON.stringify(aGetDeal).includes(dealSentinel), false);

  const rOverview = await mcpRequest(app, token, 'tools/call', { name: 'get_overview', arguments: {} }, { id: 4, headers });
  assert.equal(rOverview.status, 200);
  const [aOverview] = await latestAudit('mcp.tool_call');
  assert.equal(aOverview.detail.target.kind, 'pipeline_overview');
  assert.equal(typeof aOverview.detail.target.attentionCount, 'number');
  assert.equal(typeof aOverview.detail.target.movesCount, 'number');
  assert.equal(typeof aOverview.detail.target.stageCount, 'number');
  assert.ok(Array.isArray(aOverview.detail.target.ids));

  const accountQuery = String(account.name).slice(0, 2);
  const rListAccounts = await mcpRequest(app, token, 'tools/call', { name: 'list_accounts', arguments: { q: accountQuery, limit: 10 } }, { id: 5, headers });
  assert.equal(rListAccounts.status, 200);
  const [aListAccounts] = await latestAudit('mcp.tool_call');
  assert.equal(aListAccounts.detail.target.kind, 'account_list');
  assert.deepEqual(aListAccounts.detail.target.filterKinds, ['q', 'limit']);
  assert.ok(aListAccounts.detail.target.ids.includes(String(account.id).toLowerCase()));
  assert.equal(JSON.stringify(aListAccounts).includes(String(account.name)), false);

  const rForecast = await mcpRequest(app, token, 'tools/call', { name: 'get_forecast', arguments: {} }, { id: 6, headers });
  assert.equal(rForecast.status, 200);
  const [aForecast] = await latestAudit('mcp.tool_call');
  assert.equal(aForecast.detail.target.kind, 'forecast');
  assert.equal(typeof aForecast.detail.target.count, 'number');
  assert.equal(typeof aForecast.detail.target.stageCount, 'number');

  // Notification calls (no `id`): return 202 empty body AND still commit all 4 fields.
  const nList = await mcpRequest(app, token, 'tools/call', { name: 'list_deals', arguments: { q: dealSentinel } }, { id: undefined, headers });
  assert.equal(nList.status, 202);
  assert.equal(nList.text, '');
  const [aNotifList] = await latestAudit('mcp.tool_call');
  assert.equal(aNotifList.detail.isNotification, true);
  assert.equal(aNotifList.detail.phase, 'pre_return');
  assert.deepEqual(aNotifList.detail.actor, { userId: USER.aoki, tokenId });
  assert.deepEqual(aNotifList.detail.target.ids, [sentinelDealId.toLowerCase()]);
  assert.equal(aNotifList.detail.purpose, 'mcp.tool_call:list_deals');
  assert.equal(aNotifList.detail.destination.client, 'claude-desktop-eval');
  assert.equal(JSON.stringify(aNotifList).includes(dealSentinel), false);

  const nGet = await mcpRequest(app, token, 'tools/call', { name: 'get_deal', arguments: { id: sentinelDealId } }, { id: undefined, headers });
  assert.equal(nGet.status, 202);
  assert.equal(nGet.text, '');
  const [aNotifGet] = await latestAudit('mcp.tool_call');
  assert.equal(aNotifGet.detail.isNotification, true);
  assert.deepEqual(aNotifGet.detail.target.ids, [sentinelDealId.toLowerCase()]);
});

test('MCP pre-return audit: fail-closed when audit_event is unwritable (including notifications) and recovers on grant', async () => {
  const dealsRes = await api(USER.aoki, 'GET', '/deals');
  const deal = dealsRes.body.find((d: any) => d.is_open);
  assert.ok(deal);
  const { token } = await createToken('MCPFailClosed', USER.aoki);

  try {
    await revokeAuditInsert();

    for (const [label, params, opts] of [
      ['get_deal', { name: 'get_deal', arguments: { id: deal.id } }, { id: 10 }],
      ['list_deals', { name: 'list_deals', arguments: {} }, { id: 11 }],
      ['get_overview', { name: 'get_overview', arguments: {} }, { id: 12 }],
      ['notification get_deal', { name: 'get_deal', arguments: { id: deal.id } }, { id: undefined }],
    ] as const) {
      const { value: res, logs } = await captureConsoleError(() => mcpRequest(app, token, 'tools/call', params, opts));
      assert.equal(res.status, 503, `${label}: ${res.text}`);
      assert.equal(res.body.jsonrpc, '2.0');
      assert.equal(res.body.error.code, -32603);
      assert.equal(res.body.error.message, AUDIT_WRITE_FAILED_MESSAGES.mcp);
      assert.equal(res.body.error.data.code, AUDIT_WRITE_FAILED_CODE);
      const errorId = res.body.error.data.errorId as string;
      assert.match(errorId, ERROR_ID_RE);
      assert.equal(res.headers.get(ERROR_ID_HEADER), errorId);

      // Zero CRM data and zero PG internals leaked.
      assert.equal(res.text.includes(deal.id), false, `${label} leaked deal.id`);
      assert.equal(res.text.includes(deal.name), false, `${label} leaked deal.name`);
      assert.equal(/permission denied|audit_event|rock_app/i.test(res.text), false, `${label} leaked PG error`);
      assert.ok(logs.join('\n').includes(errorId), `${label} errorId must be searchable in logs`);
      assert.equal(logs.join('\n').includes(token), false, `${label} log leaked token`);
    }
  } finally {
    await grantAuditInsert();
  }

  // Recovery after GRANT INSERT
  const recovered = await mcpRequest(app, token, 'tools/call', { name: 'get_deal', arguments: { id: deal.id } }, { id: 13 });
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(recovered.body.result.isError, false);
  const inner = JSON.parse(recovered.body.result.content[0].text);
  assert.equal(inner.id, deal.id);
});

test('MCP pre-return audit: committed after tool read and before response leaves server even if outer send throws', async () => {
  const dealsRes = await api(USER.aoki, 'GET', '/deals');
  const deal = dealsRes.body.find((d: any) => d.is_open);
  assert.ok(deal);
  const { id: tokenId, token } = await createToken('MCPOrderSpy', USER.aoki);

  const trace: string[] = [];
  const wrapDb = (inner: Db): Db => ({
    read: async (fn) => {
      return inner.read(async (q) => fn(async (sql, params) => {
        if (sql.includes('from rock.deal') || sql.includes('VISIBLE_DEALS') || sql.includes('rock.deal_event')) {
          trace.push('tool_read');
        }
        return q(sql, params);
      }));
    },
    write: async (fn) => {
      return inner.write(async (q) => fn(async (sql, params) => {
        if (sql.includes('insert into rock.audit_event')) {
          trace.push('audit_insert');
        }
        return q(sql, params);
      }));
    },
    close: () => inner.close(),
    app: inner.app ? wrapDb(inner.app) : undefined,
  });

  const innerApp = createApp(wrapDb(db));
  const outer = new Hono();
  let capturedOuterError: Error | null = null;
  outer.use('*', async (_c, next) => {
    await next();
    trace.push('outer_before_send_throw');
    throw new Error('simulated_response_stream_abort');
  });
  outer.onError((err, c) => {
    capturedOuterError = err;
    return c.text('stream aborted', 500);
  });
  outer.route('/', innerApp);

  const beforeAuditId = Number((await latestAudit('mcp.tool_call'))[0]?.id ?? 0);
  const abortedRes = await mcpRequest(outer as any, token, 'tools/call', { name: 'get_deal', arguments: { id: deal.id } }, { id: 21 });
  assert.equal(abortedRes.status, 500);
  assert.match(capturedOuterError?.message ?? '', /simulated_response_stream_abort/);

  const readIdx = trace.indexOf('tool_read');
  const auditIdx = trace.indexOf('audit_insert');
  const sendIdx = trace.indexOf('outer_before_send_throw');
  assert.ok(readIdx >= 0 && auditIdx > readIdx && sendIdx > auditIdx, `unexpected order: ${JSON.stringify(trace)}`);

  const [saved] = await latestAudit('mcp.tool_call');
  assert.ok(Number(saved.id) > beforeAuditId);
  assert.deepEqual(saved.detail.actor, { userId: USER.aoki, tokenId });
  assert.deepEqual(saved.detail.target, { kind: 'deal', objectType: 'deal', ids: [deal.id.toLowerCase()], count: 1 });
  assert.equal(saved.detail.purpose, 'mcp.tool_call:get_deal');
  assert.equal(saved.detail.destination.kind, 'mcp_client');
});

test('AI assistant pre-send audit: multi-round Chat Completions and OpenAI Responses API commit before upstream handles each call with zero content leakage', async () => {
  const dealsRes = await api(USER.aoki, 'GET', '/deals');
  const sentinelDeal = dealsRes.body.find((d: any) => String(d.name).includes('PREAUDIT_DEAL_SENTINEL_731')) ?? dealsRes.body.find((d: any) => d.is_open);
  assert.ok(sentinelDeal);

  const runMultiRoundScenario = async (mode: 'chat' | 'responses') => {
    const promptSentinel = `PROMPT_SENTINEL_${mode.toUpperCase()}_441`;
    const answerSentinel = `ANSWER_SENTINEL_${mode.toUpperCase()}_559`;
    const queryDealSentinel = 'PREAUDIT_DEAL_SENTINEL_731';
    const queryTaskSentinel = 'PREAUDIT_TASK_SENTINEL_914';

    const snapshots: Array<{ callIndex: number; rows: any[] }> = [];
    let callCount = 0;

    const capture = await startCaptureServer(async (req, res, body, url) => {
      if (req.method === 'GET' && url === '/v1/models') {
        const modelId = mode === 'responses' ? 'gpt-6.1-terra' : 'capture-chat-model';
        sendJson(res, 200, { object: 'list', data: [{ id: modelId, name: modelId, type: 'chat' }] });
        return;
      }
      const isExpected = (mode === 'chat' && url === '/v1/chat/completions') || (mode === 'responses' && url === '/v1/responses');
      if (req.method === 'POST' && isExpected) {
        const currentCall = callCount++;
        // Verify pre-send audit is ALREADY committed in Postgres BEFORE sending upstream response.
        const rows = await latestAudit('ai_assistant.outbound_dispatch', 10);
        snapshots.push({ callIndex: currentCall, rows });

        if (mode === 'chat') {
          if (currentCall === 0) {
            sendJson(res, 200, {
              id: 'chat-r0',
              model: body.model,
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'call_sd', type: 'function', function: { name: 'search_deals', arguments: JSON.stringify({ query: queryDealSentinel }) } },
                    { id: 'call_lt', type: 'function', function: { name: 'list_tasks', arguments: JSON.stringify({ query: queryTaskSentinel }) } },
                  ],
                },
              }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            });
            return;
          }
          if (currentCall === 1) {
            sendJson(res, 200, {
              id: 'chat-r1',
              model: body.model,
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'call_gd', type: 'function', function: { name: 'get_deal_details', arguments: JSON.stringify({ dealId: sentinelDeal.id }) } },
                  ],
                },
              }],
              usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
            });
            return;
          }
          sendJson(res, 200, {
            id: 'chat-r2',
            model: body.model,
            choices: [{ index: 0, message: { role: 'assistant', content: answerSentinel } }],
            usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 },
          });
          return;
        }

        // OpenAI Responses API
        if (currentCall === 0) {
          sendJson(res, 200, {
            id: 'resp-r0',
            status: 'completed',
            model: body.model,
            output: [
              { type: 'function_call', id: 'fc_sd', call_id: 'call_sd', name: 'search_deals', arguments: JSON.stringify({ query: queryDealSentinel }), status: 'completed' },
              { type: 'function_call', id: 'fc_lt', call_id: 'call_lt', name: 'list_tasks', arguments: JSON.stringify({ query: queryTaskSentinel }), status: 'completed' },
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          });
          return;
        }
        if (currentCall === 1) {
          sendJson(res, 200, {
            id: 'resp-r1',
            status: 'completed',
            model: body.model,
            output: [
              { type: 'function_call', id: 'fc_gd', call_id: 'call_gd', name: 'get_deal_details', arguments: JSON.stringify({ dealId: sentinelDeal.id }), status: 'completed' },
            ],
            usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
          });
          return;
        }
        sendJson(res, 200, {
          id: 'resp-r2',
          status: 'completed',
          model: body.model,
          output: [
            { type: 'message', id: 'msg_final', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: answerSentinel, annotations: [] }] },
          ],
          usage: { input_tokens: 15, output_tokens: 7, total_tokens: 22 },
        });
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    });

    const apiKey = mode === 'responses' ? OPENAI_KEY : PROVIDER_KEY;
    const providerRes = await api(USER.director, 'POST', '/ai-gateway/providers', {
      provider: mode === 'responses' ? 'openai' : 'custom',
      label: `事前監査マルチラウンド-${mode}`,
      baseUrl: capture.url + '/v1',
      apiKey,
    });
    assert.equal(providerRes.status, 201, providerRes.text);
    const providerId = providerRes.body.provider.id as string;
    const modelId = mode === 'responses' ? 'gpt-6.1-terra' : 'capture-chat-model';

    try {
      const configured = await api(USER.director, 'PUT', '/ai-gateway/assistant', {
        route: 'provider',
        providerId,
        model: modelId,
        effort: mode === 'responses' ? 'low' : null,
      });
      assert.equal(configured.status, 200, configured.text);

      const chatRes = await api(USER.aoki, 'POST', '/ai-assistant/chat', {
        messages: [{ role: 'user', content: promptSentinel }],
      });
      assert.equal(chatRes.status, 200, chatRes.text);
      assert.equal(chatRes.body.answer, answerSentinel);
      assert.equal(callCount, 3);
      assert.equal(snapshots.length, 3);

      // Call 0: initial prompt already committed when upstream received call 0
      const r0 = snapshots[0].rows[0];
      assert.equal(r0.outcome, 'success');
      assert.equal(r0.detail.phase, 'pre_send');
      assert.equal(r0.detail.callIndex, 0);
      assert.deepEqual(r0.detail.actor, { userId: USER.aoki });
      assert.equal(r0.detail.purpose, 'ai_assistant.chat:initial_prompt');
      assert.equal(r0.detail.target.kind, 'chat_prompt');
      assert.equal(r0.detail.target.messageCount, 1);
      assert.equal(r0.detail.destination.kind, 'ai_service');
      assert.equal(r0.detail.destination.apiStyle, mode);
      assert.equal(r0.detail.destination.model, modelId);
      assert.equal(r0.detail.destination.providerId, providerId);
      const requestId = r0.detail.requestId as string;
      assert.ok(requestId);

      // Call 1: tool results (search_deals + list_tasks) already committed with same requestId
      const r1 = snapshots[1].rows[0];
      assert.equal(r1.detail.requestId, requestId);
      assert.equal(r1.detail.callIndex, 1);
      assert.equal(r1.detail.purpose, 'ai_assistant.chat:tool_results');
      assert.equal(r1.detail.target.kind, 'tool_results');
      assert.equal(r1.detail.target.toolCount, 2);
      assert.ok(r1.detail.target.roundIds.includes(sentinelDeal.id.toLowerCase()));
      const sdSummary = r1.detail.target.tools.find((t: any) => t.tool === 'search_deals');
      const ltSummary = r1.detail.target.tools.find((t: any) => t.tool === 'list_tasks');
      assert.deepEqual(sdSummary?.filterKinds, ['query']);
      assert.deepEqual(ltSummary?.filterKinds, ['query']);

      // Call 2: get_deal_details already committed and accumulates prior IDs
      const r2 = snapshots[2].rows[0];
      assert.equal(r2.detail.requestId, requestId);
      assert.equal(r2.detail.callIndex, 2);
      assert.equal(r2.detail.purpose, 'ai_assistant.chat:tool_results');
      assert.deepEqual(r2.detail.target.roundIds, [sentinelDeal.id.toLowerCase()]);
      assert.ok(r2.detail.target.ids.includes(sentinelDeal.id.toLowerCase()));
      assert.ok(r2.detail.target.ids.length >= r1.detail.target.roundIds.length);

      // Post-hoc completion audit includes matching requestId and dispatchCount
      const [doneAudit] = await latestAudit('ai_assistant.chat');
      assert.equal(doneAudit.detail.requestId, requestId);
      assert.equal(doneAudit.detail.dispatchCount, 3);

      // Zero leakage of prompt, queries, CRM content, answer, or API key in ALL audit rows for this requestId
      const allForReq = (await db.read((q) => q(
        "select action, object_id, detail from rock.audit_event where detail->>'requestId' = $1 order by id",
        [requestId],
      ))).rows;
      const serialized = JSON.stringify(allForReq);
      for (const secret of [promptSentinel, answerSentinel, queryDealSentinel, queryTaskSentinel, 'SECRET_NEXT_STEP_882', 'SECRET_TASK_NOTE_661', 'SECRET_MGMT_NOTE_552', apiKey]) {
        assert.equal(serialized.includes(secret), false, `${mode} audit leaked ${secret}`);
      }
    } finally {
      await clearAssistantAndProvider(providerId);
      await capture.close();
    }
  };

  await runMultiRoundScenario('chat');
  await runMultiRoundScenario('responses');
});

test('AI assistant pre-send audit: fail-closed before call 1 (0 upstream) and mid-conversation before call 2 (Chat & Responses)', async () => {
  for (const mode of ['chat', 'responses'] as const) {
    let upstreamHits = 0;
    let revokeDuringFirstCall = false;

    const capture = await startCaptureServer(async (req, res, body, url) => {
      if (req.method === 'GET' && url === '/v1/models') {
        const modelId = mode === 'responses' ? 'gpt-6.1-terra' : 'failclosed-chat-model';
        sendJson(res, 200, { object: 'list', data: [{ id: modelId, name: modelId, type: 'chat' }] });
        return;
      }
      const isExpected = (mode === 'chat' && url === '/v1/chat/completions') || (mode === 'responses' && url === '/v1/responses');
      if (req.method === 'POST' && isExpected) {
        upstreamHits += 1;
        if (revokeDuringFirstCall && upstreamHits === 1) {
          await revokeAuditInsert();
          if (mode === 'chat') {
            sendJson(res, 200, {
              id: 'fc-chat-1',
              model: body.model,
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'call_p', type: 'function', function: { name: 'get_pipeline_overview', arguments: '{}' } }],
                },
              }],
              usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
            });
            return;
          }
          sendJson(res, 200, {
            id: 'fc-resp-1',
            status: 'completed',
            model: body.model,
            output: [
              { type: 'function_call', id: 'fc_p', call_id: 'call_p', name: 'get_pipeline_overview', arguments: '{}', status: 'completed' },
            ],
            usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
          });
          return;
        }
        if (mode === 'chat') {
          sendJson(res, 200, { id: 'ok', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: '復旧後の応答' } }] });
          return;
        }
        sendJson(res, 200, {
          id: 'ok',
          status: 'completed',
          model: body.model,
          output: [{ type: 'message', id: 'm1', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: '復旧後の応答', annotations: [] }] }],
        });
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    });

    const providerRes = await api(USER.director, 'POST', '/ai-gateway/providers', {
      provider: mode === 'responses' ? 'openai' : 'custom',
      label: `FailClosed-${mode}`,
      baseUrl: capture.url + '/v1',
      apiKey: mode === 'responses' ? OPENAI_KEY : PROVIDER_KEY,
    });
    assert.equal(providerRes.status, 201, providerRes.text);
    const providerId = providerRes.body.provider.id as string;
    const modelId = mode === 'responses' ? 'gpt-6.1-terra' : 'failclosed-chat-model';

    try {
      await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId, model: modelId, effort: mode === 'responses' ? 'low' : null });

      // 1) Revoke before call 1 -> 0 upstream requests
      try {
        await revokeAuditInsert();
        const { value: blocked1, logs: logs1 } = await captureConsoleError(() =>
          api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '送信前に止まる質問' }] }),
        );
        assert.equal(upstreamHits, 0, `${mode}: call 1 must never reach upstream when audit is unwritable`);
        assert.equal(blocked1.status, 503, blocked1.text);
        assert.equal(blocked1.body.code, AUDIT_WRITE_FAILED_CODE);
        assert.equal(blocked1.body.error, AUDIT_WRITE_FAILED_MESSAGES.aiAssistant);
        assert.match(String(blocked1.body.errorId), ERROR_ID_RE);
        assert.equal(blocked1.headers.get(ERROR_ID_HEADER), blocked1.body.errorId);
        assert.equal(/permission denied|audit_event|rock_app/i.test(blocked1.text), false);
        assert.ok(logs1.join('\n').includes(blocked1.body.errorId));
      } finally {
        await grantAuditInsert();
      }

      // 2) Revoke during call 1 -> call 2 blocked before reaching upstream, call 1 audit stays committed
      const beforeId = Number((await latestAudit('ai_assistant.outbound_dispatch'))[0]?.id ?? 0);
      revokeDuringFirstCall = true;
      try {
        const { value: blocked2, logs: logs2 } = await captureConsoleError(() =>
          api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '途中で止まる質問' }] }),
        );
        assert.equal(upstreamHits, 1, `${mode}: call 2 must not reach upstream after mid-conversation audit revoke`);
        assert.equal(blocked2.status, 503, blocked2.text);
        assert.equal(blocked2.body.code, AUDIT_WRITE_FAILED_CODE);
        assert.equal(blocked2.body.error, AUDIT_WRITE_FAILED_MESSAGES.aiAssistant);
        assert.match(String(blocked2.body.errorId), ERROR_ID_RE);
        assert.equal(blocked2.headers.get(ERROR_ID_HEADER), blocked2.body.errorId);
        assert.ok(logs2.join('\n').includes(blocked2.body.errorId));

        const [call1Audit] = await latestAudit('ai_assistant.outbound_dispatch');
        assert.ok(Number(call1Audit.id) > beforeId, `${mode}: call 1 pre-send audit must remain committed`);
        assert.equal(call1Audit.detail.callIndex, 0);
        assert.equal(call1Audit.detail.purpose, 'ai_assistant.chat:initial_prompt');
      } finally {
        revokeDuringFirstCall = false;
        await grantAuditInsert();
      }

      // 3) Recovery after GRANT INSERT
      const recovered = await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '復旧確認' }] });
      assert.equal(recovered.status, 200, recovered.text);
      assert.equal(recovered.body.answer, '復旧後の応答');
      assert.equal(upstreamHits, 2);
    } finally {
      await clearAssistantAndProvider(providerId);
      await capture.close();
    }
  }
});

test('AI assistant pre-send audit: persists all 4 fields even when upstream destroys socket or client aborts mid-flight', async () => {
  let mode: 'destroy' | 'abort' = 'destroy';
  let abortController = new AbortController();

  const capture = await startCaptureServer(async (req, res, _body, url) => {
    if (req.method === 'GET' && url === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: [{ id: 'interrupt-model', name: 'Interrupt Model', type: 'chat' }] });
      return;
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      if (mode === 'destroy') {
        req.socket.destroy();
        return;
      }
      abortController.abort();
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (!res.writableEnded && !res.destroyed) sendJson(res, 200, { choices: [{ message: { role: 'assistant', content: 'too late' } }] });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });

  const providerRes = await api(USER.director, 'POST', '/ai-gateway/providers', {
    provider: 'custom',
    label: '中断テスト用',
    baseUrl: capture.url + '/v1',
    apiKey: PROVIDER_KEY,
  });
  assert.equal(providerRes.status, 201, providerRes.text);
  const providerId = providerRes.body.provider.id as string;

  try {
    await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId, model: 'interrupt-model', effort: null });

    // 1) Upstream socket destroyed mid-flight
    mode = 'destroy';
    const beforeDestroy = Number((await latestAudit('ai_assistant.outbound_dispatch'))[0]?.id ?? 0);
    const destroyedRes = await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '切断テスト' }] });
    assert.ok(destroyedRes.status >= 500, destroyedRes.text);
    const [destroyAudit] = await latestAudit('ai_assistant.outbound_dispatch');
    assert.ok(Number(destroyAudit.id) > beforeDestroy);
    assert.deepEqual(destroyAudit.detail.actor, { userId: USER.aoki });
    assert.equal(destroyAudit.detail.target.kind, 'chat_prompt');
    assert.equal(destroyAudit.detail.purpose, 'ai_assistant.chat:initial_prompt');
    assert.equal(destroyAudit.detail.destination.model, 'interrupt-model');
    assert.equal(destroyAudit.detail.destination.endpoint, capture.url + '/v1/chat/completions');

    // 2) Client aborts mid-flight
    mode = 'abort';
    abortController = new AbortController();
    const beforeAbort = Number((await latestAudit('ai_assistant.outbound_dispatch'))[0]?.id ?? 0);
    const abortedRes = await app.request('/api/ai-assistant/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
      body: JSON.stringify({ messages: [{ role: 'user', content: '中断テスト' }] }),
      signal: abortController.signal,
    });
    assert.equal(abortedRes.status, 499);
    const [abortAudit] = await latestAudit('ai_assistant.outbound_dispatch');
    assert.ok(Number(abortAudit.id) > beforeAbort);
    assert.deepEqual(abortAudit.detail.actor, { userId: USER.aoki });
    assert.equal(abortAudit.detail.target.kind, 'chat_prompt');
    assert.equal(abortAudit.detail.purpose, 'ai_assistant.chat:initial_prompt');
    assert.equal(abortAudit.detail.destination.model, 'interrupt-model');
  } finally {
    await clearAssistantAndProvider(providerId);
    await capture.close();
  }
});

test('AI assistant pre-send audit: re-execution and destination switching record fresh rows with accurate destinations and distinct requestIds', async () => {
  const customCapture = await startCaptureServer((req, res, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: [{ id: 'custom-switch-model', name: 'Custom', type: 'chat' }] });
      return;
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      sendJson(res, 200, { model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'custom ok' } }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });

  const openaiCapture = await startCaptureServer((req, res, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: [{ id: 'gpt-6.1-terra', name: 'gpt-6.1-terra', type: 'chat' }] });
      return;
    }
    if (req.method === 'POST' && url === '/v1/responses') {
      sendJson(res, 200, { id: 'resp_sw', status: 'completed', model: body.model, output: [{ type: 'message', id: 'm_sw', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'openai ok', annotations: [] }] }], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });

  let customId: string | undefined;
  let openaiId: string | undefined;
  const startId = Number((await latestAudit('ai_assistant.outbound_dispatch'))[0]?.id ?? 0);

  try {
    // 1 & 2) LiteLLM same prompt twice
    assert.equal((await api(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY })).status, 200);
    assert.equal((await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'litellm', model: 'rock-fast' })).status, 200);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '同じ質問' }] })).status, 200);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '同じ質問' }] })).status, 200);

    // 3) Switch to OpenAI Responses API provider
    const op = await api(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: '切替OpenAI', baseUrl: openaiCapture.url + '/v1', apiKey: OPENAI_KEY });
    assert.equal(op.status, 201, op.text);
    openaiId = op.body.provider.id as string;
    assert.equal((await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: openaiId, model: 'gpt-6.1-terra', effort: 'low' })).status, 200);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '同じ質問' }] })).status, 200);

    // 4) Switch to custom Chat Completions provider
    const cu = await api(USER.director, 'POST', '/ai-gateway/providers', { provider: 'custom', label: '切替Custom', baseUrl: customCapture.url + '/v1', apiKey: PROVIDER_KEY });
    assert.equal(cu.status, 201, cu.text);
    customId = cu.body.provider.id as string;
    assert.equal((await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: customId, model: 'custom-switch-model', effort: null })).status, 200);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '同じ質問' }] })).status, 200);

    const rows = (await db.read((q) => q(
      "select id, detail from rock.audit_event where action = 'ai_assistant.outbound_dispatch' and id > $1 order by id asc",
      [startId],
    ))).rows as any[];

    const initialRows = rows.filter((r) => r.detail.callIndex === 0);
    assert.equal(initialRows.length, 4, 'expected 4 distinct initial outbound dispatches');
    const requestIds = new Set(initialRows.map((r) => r.detail.requestId));
    assert.equal(requestIds.size, 4, 're-execution and switches must produce distinct requestIds');

    assert.equal(initialRows[0].detail.destination.route, 'litellm');
    assert.equal(initialRows[0].detail.destination.provider, 'litellm');
    assert.equal(initialRows[0].detail.destination.model, 'rock-fast');
    assert.equal(initialRows[0].detail.destination.apiStyle, 'chat');

    assert.equal(initialRows[1].detail.destination.route, 'litellm');
    assert.equal(initialRows[1].detail.destination.model, 'rock-fast');

    assert.equal(initialRows[2].detail.destination.route, 'provider');
    assert.equal(initialRows[2].detail.destination.provider, 'openai');
    assert.equal(initialRows[2].detail.destination.providerId, openaiId);
    assert.equal(initialRows[2].detail.destination.model, 'gpt-6.1-terra');
    assert.equal(initialRows[2].detail.destination.apiStyle, 'responses');
    assert.equal(initialRows[2].detail.destination.endpoint, openaiCapture.url + '/v1/responses');

    assert.equal(initialRows[3].detail.destination.route, 'provider');
    assert.equal(initialRows[3].detail.destination.provider, 'custom');
    assert.equal(initialRows[3].detail.destination.providerId, customId);
    assert.equal(initialRows[3].detail.destination.model, 'custom-switch-model');
    assert.equal(initialRows[3].detail.destination.apiStyle, 'chat');
    assert.equal(initialRows[3].detail.destination.endpoint, customCapture.url + '/v1/chat/completions');
  } finally {
    await api(USER.director, 'DELETE', '/ai-gateway/assistant');
    if (customId) await api(USER.director, 'DELETE', '/ai-gateway/providers/' + customId);
    if (openaiId) await api(USER.director, 'DELETE', '/ai-gateway/providers/' + openaiId);
    await customCapture.close();
    await openaiCapture.close();
  }
});
