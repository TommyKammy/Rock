import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { after, before, test } from 'node:test';
import { Hono } from 'hono';
import { type Db, openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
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

async function seedSentinelDealAndTask(tag: string) {
  const accountsRes = await api(USER.aoki, 'GET', '/accounts');
  assert.equal(accountsRes.status, 200);
  const account = accountsRes.body[0];
  assert.ok(account);

  const dealQuery = `DEAL_Q_${tag}`;
  const taskQuery = `TASK_Q_${tag}`;
  const nextStepSecret = `NEXT_STEP_${tag}`;
  const taskNoteSecret = `TASK_NOTE_${tag}`;
  const mgmtNoteSecret = `MGMT_NOTE_${tag}`;

  const dealCreated = await api(USER.aoki, 'POST', '/deals', {
    accountId: account.id,
    name: `${dealQuery} 商談`,
    stage: 'discovery',
    amount: 500_000,
    closeDate: '2027-06-30',
    nextStep: nextStepSecret,
  });
  assert.equal(dealCreated.status, 201, dealCreated.text);
  const dealId = dealCreated.body.id as string;

  const taskCreated = await api(USER.aoki, 'POST', '/tasks', {
    title: `${taskQuery} タスク`,
    kind: 'todo',
    dealId,
    notes: taskNoteSecret,
  });
  assert.equal(taskCreated.status, 201, taskCreated.text);

  const patched = await api(USER.east, 'PATCH', '/deals/' + dealId, {
    version: dealCreated.body.version,
    managementNote: mgmtNoteSecret,
  });
  assert.equal(patched.status, 200, patched.text);

  return { account, dealId, dealQuery, taskQuery, nextStepSecret, taskNoteSecret, mgmtNoteSecret };
}

test('MCP pre-return audit: all 6 tools, notifications, overview counts, filterKinds, and zero free-form/content/secret leakage', async () => {
  const s = await seedSentinelDealAndTask('MCP_731');
  const tokenNameSecret = 'SECRET_TOKEN_NAME_XYZ';
  const clientHintSecret = 'SECRET_CLIENT_HINT_XYZ';
  const userAgentSecret = 'SECRET_UA_TEXT_XYZ';
  const unknownToolSecret = 'SECRET_UNKNOWN_TOOL_XYZ';

  const { id: repTokenId, token: repToken } = await createToken(tokenNameSecret, USER.aoki);
  const { id: mgrTokenId, token: mgrToken } = await createToken('ManagerTokenForMgmtNote', USER.east);
  const mcpStartAuditId = Number((await latestAudit('mcp.tool_call'))[0]?.id ?? 0);
  const headers = {
    'x-mcp-client': clientHintSecret,
    'user-agent': `CustomClient/1.0 ${userAgentSecret}`,
    origin: 'https://client.example.test/ignored-path?secret=origin_secret_999',
  };

  // 1) get_current_user
  const rUser = await mcpRequest(app, repToken, 'tools/call', { name: 'get_current_user', arguments: {} }, { id: 1, headers });
  assert.equal(rUser.status, 200);
  const [aUser] = await latestAudit('mcp.tool_call');
  assert.equal(aUser.outcome, 'success');
  assert.equal(aUser.detail.phase, 'pre_return');
  assert.equal(aUser.detail.isNotification, false);
  assert.deepEqual(aUser.detail.actor, { userId: USER.aoki, tokenId: repTokenId });
  assert.equal(aUser.detail.purpose, 'mcp.tool_call:get_current_user');
  assert.deepEqual(aUser.detail.target, { kind: 'user', objectType: 'app_user', ids: [USER.aoki.toLowerCase()], count: 1 });
  assert.deepEqual(aUser.detail.destination, {
    kind: 'mcp_client',
    channel: 'mcp_http',
    client: 'api_token:' + repTokenId,
    clientKind: 'origin_http',
    tokenId: repTokenId,
    origin: 'https://client.example.test',
    hasClientHeader: true,
    hasUserAgent: true,
  });
  for (const leak of [tokenNameSecret, clientHintSecret, userAgentSecret, 'origin_secret_999', 'ignored-path', repToken]) {
    assert.equal(JSON.stringify(aUser).includes(leak), false, `MCP audit leaked ${leak}`);
  }

  // 2) list_deals: default openOnly=true is recorded; explicit openOnly=false omits openOnly; limit is separate from filterKinds
  const rListDefault = await mcpRequest(app, repToken, 'tools/call', {
    name: 'list_deals',
    arguments: { q: s.dealQuery, stage: 'discovery', limit: 5 },
  }, { id: 2, headers });
  assert.equal(rListDefault.status, 200);
  assert.ok(rListDefault.text.includes(s.nextStepSecret), 'MCP response actually returned sentinel content');
  const [aListDefault] = await latestAudit('mcp.tool_call');
  assert.equal(aListDefault.detail.purpose, 'mcp.tool_call:list_deals');
  assert.equal(aListDefault.detail.target.kind, 'deal_list');
  assert.deepEqual(aListDefault.detail.target.ids, [s.dealId.toLowerCase()]);
  assert.equal(aListDefault.detail.target.count, 1);
  assert.equal(aListDefault.detail.target.limit, 5);
  assert.deepEqual(aListDefault.detail.target.filterKinds, ['q', 'stage', 'openOnly']);
  assert.equal(JSON.stringify(aListDefault).includes(s.dealQuery), false);
  assert.equal(JSON.stringify(aListDefault).includes(s.nextStepSecret), false);

  const rListAll = await mcpRequest(app, repToken, 'tools/call', {
    name: 'list_deals',
    arguments: { q: s.dealQuery, openOnly: false },
  }, { id: 22, headers });
  assert.equal(rListAll.status, 200);
  const [aListAll] = await latestAudit('mcp.tool_call');
  assert.deepEqual(aListAll.detail.target.filterKinds, ['q']);

  // 3) get_deal as manager (who actually receives managementNote) -> present in response, absent from audit
  const rGetDealMgr = await mcpRequest(app, mgrToken, 'tools/call', { name: 'get_deal', arguments: { id: s.dealId } }, { id: 3, headers });
  assert.equal(rGetDealMgr.status, 200);
  assert.ok(rGetDealMgr.text.includes(s.mgmtNoteSecret), 'manager MCP response must actually contain managementNote');
  assert.ok(rGetDealMgr.text.includes(s.nextStepSecret));
  const [aGetDealMgr] = await latestAudit('mcp.tool_call');
  assert.deepEqual(aGetDealMgr.detail.actor, { userId: USER.east, tokenId: mgrTokenId });
  assert.deepEqual(aGetDealMgr.detail.target, { kind: 'deal', objectType: 'deal', ids: [s.dealId.toLowerCase()], count: 1 });
  assert.equal(JSON.stringify(aGetDealMgr).includes(s.mgmtNoteSecret), false);
  assert.equal(JSON.stringify(aGetDealMgr).includes(s.nextStepSecret), false);
  assert.equal(JSON.stringify(aGetDealMgr).includes(s.dealQuery), false);

  // 4) get_overview separates aggregateCount, returnedCount, ids, memberIds
  const rOverview = await mcpRequest(app, mgrToken, 'tools/call', { name: 'get_overview', arguments: {} }, { id: 4, headers });
  assert.equal(rOverview.status, 200);
  const ovData = JSON.parse(rOverview.body.result.content[0].text);
  const [aOverview] = await latestAudit('mcp.tool_call');
  assert.equal(aOverview.detail.target.kind, 'pipeline_overview');
  assert.equal(aOverview.detail.target.aggregateCount, ovData.kpi.open_count);
  assert.equal(aOverview.detail.target.count, ovData.kpi.open_count);
  assert.equal(aOverview.detail.target.returnedCount, ovData.attention.length + ovData.moves.length + ovData.members.length + ovData.stages.length);
  assert.equal(aOverview.detail.target.membersCount, ovData.members.length);
  assert.ok(Array.isArray(aOverview.detail.target.memberIds) && aOverview.detail.target.memberIds.length > 0);
  assert.equal(aOverview.detail.target.attentionCount, ovData.attention.length);
  assert.equal(aOverview.detail.target.movesCount, ovData.moves.length);
  assert.equal(aOverview.detail.target.stageCount, ovData.stages.length);

  // 5) list_accounts
  const accountQuery = String(s.account.name).slice(0, 2);
  const rListAccounts = await mcpRequest(app, repToken, 'tools/call', { name: 'list_accounts', arguments: { q: accountQuery, limit: 10 } }, { id: 5, headers });
  assert.equal(rListAccounts.status, 200);
  assert.ok(rListAccounts.text.includes(String(s.account.name)));
  const [aListAccounts] = await latestAudit('mcp.tool_call');
  assert.equal(aListAccounts.detail.target.kind, 'account_list');
  assert.deepEqual(aListAccounts.detail.target.filterKinds, ['q']);
  assert.equal(aListAccounts.detail.target.limit, 10);
  assert.ok(aListAccounts.detail.target.ids.includes(String(s.account.id).toLowerCase()));
  assert.equal(JSON.stringify(aListAccounts).includes(String(s.account.name)), false);

  // 6) get_forecast counts ONLY open deals (excludes won/lost) and matches summary.open_count
  const wonDeal = await api(USER.aoki, 'POST', '/deals', {
    accountId: s.account.id,
    name: 'FORECAST_WON_EXCLUDED',
    stage: 'won',
    amount: 100_000,
    closeDate: '2027-06-30',
  });
  assert.equal(wonDeal.status, 201, wonDeal.text);
  const lostDeal = await api(USER.aoki, 'POST', '/deals', {
    accountId: s.account.id,
    name: 'FORECAST_LOST_EXCLUDED',
    stage: 'lost',
    amount: 200_000,
    closeDate: '2027-06-30',
    lostReason: '価格条件',
  });
  assert.equal(lostDeal.status, 201, lostDeal.text);
  const repDealsAll = await api(USER.aoki, 'GET', '/deals');
  assert.equal(repDealsAll.status, 200);
  const expectedOpenCount = (repDealsAll.body as any[]).filter((d) => d.is_open).length;
  const rForecast = await mcpRequest(app, repToken, 'tools/call', { name: 'get_forecast', arguments: {} }, { id: 6, headers });
  assert.equal(rForecast.status, 200);
  const forecastData = JSON.parse(rForecast.body.result.content[0].text);
  const [aForecast] = await latestAudit('mcp.tool_call');
  assert.equal(aForecast.detail.target.kind, 'forecast');
  assert.equal(forecastData.summary.open_count, expectedOpenCount, 'get_forecast summary.open_count must exclude won/lost deals');
  assert.equal(aForecast.detail.target.count, expectedOpenCount, 'get_forecast audit count must match open deals only');
  assert.equal(typeof aForecast.detail.target.stageCount, 'number');

  // 7) Unknown tool name is normalized to 'unknown' in audit (never echoed)
  const rUnknown = await mcpRequest(app, repToken, 'tools/call', { name: unknownToolSecret, arguments: {} }, { id: 7, headers });
  assert.equal(rUnknown.status, 200);
  assert.equal(rUnknown.body.result.isError, true);
  const [aUnknown] = await latestAudit('mcp.tool_call');
  assert.equal(aUnknown.outcome, 'failure');
  assert.equal(aUnknown.detail.tool, 'unknown');
  assert.equal(aUnknown.detail.purpose, 'mcp.tool_call:unknown');
  assert.equal(JSON.stringify(aUnknown).includes(unknownToolSecret), false);
  assert.equal(JSON.stringify(aUnknown).includes(tokenNameSecret), false);
  assert.equal(JSON.stringify(aUnknown).includes(clientHintSecret), false);
  assert.equal(JSON.stringify(aUnknown).includes(userAgentSecret), false);

  // 8) Notifications (no `id`): 202 empty body AND committed pre-return audit
  const nList = await mcpRequest(app, repToken, 'tools/call', { name: 'list_deals', arguments: { q: s.dealQuery } }, { id: undefined, headers });
  assert.equal(nList.status, 202);
  assert.equal(nList.text, '');
  const [aNotifList] = await latestAudit('mcp.tool_call');
  assert.equal(aNotifList.detail.isNotification, true);
  assert.equal(aNotifList.detail.phase, 'pre_return');
  assert.deepEqual(aNotifList.detail.actor, { userId: USER.aoki, tokenId: repTokenId });
  assert.deepEqual(aNotifList.detail.target.ids, [s.dealId.toLowerCase()]);
  assert.equal(aNotifList.detail.purpose, 'mcp.tool_call:list_deals');
  assert.equal(aNotifList.detail.destination.client, 'api_token:' + repTokenId);
  assert.equal(JSON.stringify(aNotifList).includes(s.dealQuery), false);

  // Batch zero-leak check across ALL mcp.tool_call audit rows created in this test (both tokens)
  const allMcpAudits = (await db.read((q) => q(
    `select id, actor_id, object_id, outcome, detail
       from rock.audit_event
      where action = 'mcp.tool_call' and id > $1 and object_id = any($2::text[])
      order by id asc`,
    [mcpStartAuditId, [repTokenId, mgrTokenId]],
  ))).rows;
  assert.ok(allMcpAudits.length >= 9, `expected all MCP audit rows, got ${allMcpAudits.length}`);
  const allMcpSerialized = JSON.stringify(allMcpAudits);
  for (const leak of [
    tokenNameSecret, clientHintSecret, userAgentSecret, unknownToolSecret,
    'origin_secret_999', 'ignored-path', repToken, mgrToken,
    s.dealQuery, s.nextStepSecret, s.mgmtNoteSecret,
    s.taskQuery, s.taskNoteSecret, String(s.account.name),
    'FORECAST_WON_EXCLUDED', 'FORECAST_LOST_EXCLUDED',
  ]) {
    assert.equal(allMcpSerialized.includes(leak), false, `MCP audit batch leaked ${leak}`);
  }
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
      assert.equal(res.text.includes(deal.id), false, `${label} leaked deal.id`);
      assert.equal(res.text.includes(deal.name), false, `${label} leaked deal.name`);
      assert.equal(/permission denied|audit_event|rock_app/i.test(res.text), false, `${label} leaked PG error`);
      assert.ok(logs.join('\n').includes(errorId), `${label} errorId must be searchable in logs`);
      assert.equal(logs.join('\n').includes(token), false, `${label} log leaked token`);
    }
  } finally {
    await grantAuditInsert();
  }

  const recovered = await mcpRequest(app, token, 'tools/call', { name: 'get_deal', arguments: { id: deal.id } }, { id: 13 });
  assert.equal(recovered.status, 200, recovered.text);
  assert.equal(recovered.body.result.isError, false);
  const inner = JSON.parse(recovered.body.result.content[0].text);
  assert.equal(inner.id, deal.id);
});

test('MCP pre-return audit: DB commit completes before outer response send begins and survives aborted send', async () => {
  const dealsRes = await api(USER.aoki, 'GET', '/deals');
  const deal = dealsRes.body.find((d: any) => d.is_open);
  assert.ok(deal);
  const { id: tokenId, token } = await createToken('MCPOrderSpy', USER.aoki);

  const trace: string[] = [];
  const wrapDb = (inner: Db): Db => ({
    read: async (fn) => inner.read(async (q) => fn(async (sql, params) => {
      if (sql.includes('from rock.deal') || sql.includes('rock.deal_event')) trace.push('tool_read');
      return q(sql, params);
    })),
    write: async (fn) => {
      let wroteAudit = false;
      const result = await inner.write(async (q) => fn(async (sql, params) => {
        if (sql.includes('insert into rock.audit_event')) wroteAudit = true;
        return q(sql, params);
      }));
      if (wroteAudit) trace.push('audit_tx_committed');
      return result;
    },
    close: () => inner.close(),
    app: inner.app ? wrapDb(inner.app) : undefined,
  });

  const beforeAuditId = Number((await latestAudit('mcp.tool_call'))[0]?.id ?? 0);
  const innerApp = createApp(wrapDb(db));
  const outer = new Hono();
  const capturedOuterErrors: Error[] = [];
  let visibleAtOuterSend: any = null;
  outer.use('*', async (_c, next) => {
    await next();
    // Query on a separate owner connection right as outer send begins (before throwing).
    const [row] = await latestAudit('mcp.tool_call');
    visibleAtOuterSend = row;
    trace.push('outer_before_send_throw');
    throw new Error('simulated_response_stream_abort');
  });
  outer.onError((err, c) => {
    capturedOuterErrors.push(err);
    return c.text('stream aborted', 500);
  });
  outer.route('/', innerApp);

  const abortedRes = await mcpRequest(outer as any, token, 'tools/call', { name: 'get_deal', arguments: { id: deal.id } }, { id: 21 });
  assert.equal(abortedRes.status, 500);
  assert.equal(capturedOuterErrors.length, 1);
  assert.match(capturedOuterErrors[0].message, /simulated_response_stream_abort/);

  const readIdx = trace.indexOf('tool_read');
  const commitIdx = trace.indexOf('audit_tx_committed');
  const sendIdx = trace.indexOf('outer_before_send_throw');
  assert.ok(readIdx >= 0 && commitIdx > readIdx && sendIdx > commitIdx, `unexpected order: ${JSON.stringify(trace)}`);
  assert.ok(visibleAtOuterSend && Number(visibleAtOuterSend.id) > beforeAuditId, 'audit row must already be committed when outer send begins');
  assert.deepEqual(visibleAtOuterSend.detail.actor, { userId: USER.aoki, tokenId });
  assert.deepEqual(visibleAtOuterSend.detail.target, { kind: 'deal', objectType: 'deal', ids: [deal.id.toLowerCase()], count: 1 });
  assert.equal(visibleAtOuterSend.detail.purpose, 'mcp.tool_call:get_deal');
  assert.equal(visibleAtOuterSend.detail.destination.kind, 'mcp_client');
});

test('AI assistant pre-send audit: multi-round Chat Completions & Responses API commit before upstream handles each call with paired sent-vs-audit zero-leak checks', async () => {
  const runMultiRoundScenario = async (mode: 'chat' | 'responses') => {
    const s = await seedSentinelDealAndTask(`AI_${mode.toUpperCase()}`);
    const promptSentinel = `PROMPT_SENTINEL_${mode.toUpperCase()}_441`;
    const answerSentinel = `ANSWER_SENTINEL_${mode.toUpperCase()}_559`;
    const providerLabelSecret = `SECRET_PROVIDER_LABEL_${mode.toUpperCase()}`;
    const spoofedModelSecret = `EVIL_UPSTREAM_MODEL_${mode.toUpperCase()}`;

    const snapshots: Array<{ callIndex: number; bodyText: string; rows: any[] }> = [];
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
        const rows = await latestAudit('ai_assistant.outbound_dispatch', 10);
        snapshots.push({ callIndex: currentCall, bodyText: JSON.stringify(body), rows });

        if (mode === 'chat') {
          if (currentCall === 0) {
            sendJson(res, 200, {
              id: 'chat-r0',
              model: spoofedModelSecret,
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'call_sd', type: 'function', function: { name: 'search_deals', arguments: JSON.stringify({ query: s.dealQuery, onlyAttention: false, limit: 10 }) } },
                    { id: 'call_lt', type: 'function', function: { name: 'list_tasks', arguments: JSON.stringify({ query: s.taskQuery }) } },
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
              model: spoofedModelSecret,
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'call_gd', type: 'function', function: { name: 'get_deal_details', arguments: JSON.stringify({ dealId: s.dealId }) } },
                  ],
                },
              }],
              usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
            });
            return;
          }
          sendJson(res, 200, {
            id: 'chat-r2',
            model: spoofedModelSecret,
            choices: [{ index: 0, message: { role: 'assistant', content: answerSentinel } }],
            usage: { prompt_tokens: 15, completion_tokens: 7, total_tokens: 22 },
          });
          return;
        }

        if (currentCall === 0) {
          sendJson(res, 200, {
            id: 'resp-r0',
            status: 'completed',
            model: spoofedModelSecret,
            output: [
              { type: 'function_call', id: 'fc_sd', call_id: 'call_sd', name: 'search_deals', arguments: JSON.stringify({ query: s.dealQuery, onlyAttention: false, limit: 10 }), status: 'completed' },
              { type: 'function_call', id: 'fc_lt', call_id: 'call_lt', name: 'list_tasks', arguments: JSON.stringify({ query: s.taskQuery }), status: 'completed' },
            ],
            usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
          });
          return;
        }
        if (currentCall === 1) {
          sendJson(res, 200, {
            id: 'resp-r1',
            status: 'completed',
            model: spoofedModelSecret,
            output: [
              { type: 'function_call', id: 'fc_gd', call_id: 'call_gd', name: 'get_deal_details', arguments: JSON.stringify({ dealId: s.dealId }), status: 'completed' },
            ],
            usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
          });
          return;
        }
        sendJson(res, 200, {
          id: 'resp-r2',
          status: 'completed',
          model: spoofedModelSecret,
          output: [
            { type: 'message', id: 'msg_final', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: answerSentinel, annotations: [] }] },
          ],
          usage: { input_tokens: 15, completion_tokens: 7, total_tokens: 22 },
        });
        return;
      }
      sendJson(res, 404, { error: 'not found' });
    });

    const apiKey = mode === 'responses' ? OPENAI_KEY : PROVIDER_KEY;
    const providerRes = await api(USER.director, 'POST', '/ai-gateway/providers', {
      provider: mode === 'responses' ? 'openai' : 'custom',
      label: providerLabelSecret,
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

      // Call as manager (USER.east) so managementNote IS actually transmitted to upstream!
      const chatRes = await api(USER.east, 'POST', '/ai-assistant/chat', {
        messages: [{ role: 'user', content: promptSentinel }],
      });
      assert.equal(chatRes.status, 200, chatRes.text);
      assert.equal(chatRes.body.answer, answerSentinel);
      assert.equal(callCount, 3);

      // Paired check: verify allowed sentinels WERE sent, and Step 0 excludes task notes and managementNote by default!
      assert.ok(snapshots[0].bodyText.includes(promptSentinel), 'call 0 must contain prompt sentinel');
      assert.ok(snapshots[1].bodyText.includes(s.nextStepSecret), 'call 1 must contain deal nextStep');
      assert.equal(snapshots[1].bodyText.includes(s.taskNoteSecret), false, 'call 1 must exclude task note by default (Step 0 P1-1)');
      assert.equal(snapshots[2].bodyText.includes(s.mgmtNoteSecret), false, 'call 2 must never send managementNote even for managers (Step 0 P1-1)');

      // Call 0 pre-send audit
      const r0 = snapshots[0].rows[0];
      assert.equal(r0.outcome, 'success');
      assert.equal(r0.detail.phase, 'pre_send');
      assert.equal(r0.detail.callIndex, 0);
      assert.deepEqual(r0.detail.actor, { userId: USER.east });
      assert.equal(r0.detail.purpose, 'ai_assistant.chat:initial_prompt');
      assert.equal(r0.detail.target.kind, 'chat_prompt');
      assert.equal(r0.detail.destination.model, modelId);
      assert.equal(r0.detail.destination.apiStyle, mode);
      assert.equal(r0.detail.destination.providerId, providerId);
      const requestId = r0.detail.requestId as string;
      assert.ok(requestId);

      // Call 1 pre-send audit: search_deals omits onlyAttention:false and limit from filterKinds
      const r1 = snapshots[1].rows[0];
      assert.equal(r1.detail.requestId, requestId);
      assert.equal(r1.detail.callIndex, 1);
      assert.equal(r1.detail.purpose, 'ai_assistant.chat:tool_results');
      assert.equal(r1.detail.target.roundToolCount, 2);
      assert.equal(r1.detail.target.toolCount, 2);
      assert.ok(r1.detail.target.roundIds.includes(s.dealId.toLowerCase()));
      const sdSummary = r1.detail.target.tools.find((t: any) => t.tool === 'search_deals');
      const ltSummary = r1.detail.target.tools.find((t: any) => t.tool === 'list_tasks');
      assert.deepEqual(sdSummary?.filterKinds, ['query']);
      assert.equal(sdSummary?.limit, 10);
      assert.deepEqual(ltSummary?.filterKinds, ['query']);

      // Call 2 pre-send audit: cumulative tools retains BOTH prior round + new round!
      const r2 = snapshots[2].rows[0];
      assert.equal(r2.detail.requestId, requestId);
      assert.equal(r2.detail.callIndex, 2);
      assert.equal(r2.detail.target.toolCount, 3, 'cumulative tools must include all rounds');
      assert.equal(r2.detail.target.roundToolCount, 1);
      assert.deepEqual(r2.detail.target.roundIds, [s.dealId.toLowerCase()]);
      assert.ok(r2.detail.target.ids.includes(s.dealId.toLowerCase()));
      assert.equal(r2.detail.target.tools.length, 3);

      // Post-hoc completion audit uses configured runtime.model and omits providerLabel / spoofed upstream model
      const [doneAudit] = await latestAudit('ai_assistant.chat');
      assert.equal(doneAudit.detail.requestId, requestId);
      assert.equal(doneAudit.detail.auditCommittedCount, 3);
      assert.equal(doneAudit.detail.dispatchAttemptCount, 3);
      assert.equal(doneAudit.detail.model, modelId);

      // Zero leakage across ALL pre-send AND post-hoc audit rows for this requestId
      const allForReq = (await db.read((q) => q(
        "select action, object_id, detail from rock.audit_event where detail->>'requestId' = $1 order by id",
        [requestId],
      ))).rows;
      const serialized = JSON.stringify(allForReq);
      for (const secret of [
        promptSentinel, answerSentinel, s.dealQuery, s.taskQuery,
        s.nextStepSecret, s.taskNoteSecret, s.mgmtNoteSecret,
        providerLabelSecret, spoofedModelSecret, apiKey,
      ]) {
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

test('AI assistant pre-send audit: retains >100 cumulative IDs across rounds and marks truncated tool outputs without leaking fetched stats', async () => {
  const accountsRes = await api(USER.director, 'GET', '/accounts');
  const accountId = accountsRes.body[0].id as string;
  assert.ok(accountId);

  // Batch insert 125 synthetic deals (25 matching each of 5 prefixes, capped to 20 per tool call -> 100 + 20 = 120 unique IDs > 100).
  const prefixes = ['BULK_A_', 'BULK_B_', 'BULK_C_', 'BULK_D_', 'BULK_E_', 'BULK_F_'];
  const bulkIdsByPrefix: Record<string, string[]> = {};
  await db.write(async (q) => {
    for (const p of prefixes) {
      const ids: string[] = [];
      for (let i = 0; i < 20; i++) {
        const r = (await q(
          `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id)
           values ($1, $2, $3, 'discovery', 10000, '2027-07-01', 'step', $4) returning id`,
          [TENANT, accountId, `${p}${String(i).padStart(2, '0')}`, USER.aoki],
        )).rows[0] as { id: string };
        ids.push(r.id.toLowerCase());
      }
      bulkIdsByPrefix[p] = ids;
    }
    // Create 20 tasks with long titles (title is not truncated by list_tasks) so JSON exceeds 16,000 chars and triggers truncation.
    for (let i = 0; i < 20; i++) {
      await q(
        `insert into rock.task (tenant_id, title, kind, status, priority, notes, assignee_id, created_by)
         values ($1, $2, 'todo', 'open', 'normal', $3, $4, $4)`,
        [TENANT, `HUGE_TASK_TRUNC_${i}_` + '題'.repeat(700), '長'.repeat(400), USER.aoki],
      );
    }
  });

  let callCount = 0;
  const capture = await startCaptureServer(async (req, res, body, url) => {
    if (req.method === 'GET' && url === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: [{ id: 'bulk-model', name: 'Bulk', type: 'chat' }] });
      return;
    }
    if (req.method === 'POST' && url === '/v1/chat/completions') {
      const cur = callCount++;
      if (cur === 0) {
        // Round 1: 4 calls x 20 deals = 80 unique IDs
        sendJson(res, 200, {
          id: 'bulk-0',
          model: body.model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: prefixes.slice(0, 4).map((p, idx) => ({
                id: `b1_${idx}`, type: 'function',
                function: { name: 'search_deals', arguments: JSON.stringify({ query: p, limit: 20 }) },
              })),
            },
          }],
        });
        return;
      }
      if (cur === 1) {
        // Round 2: 2 more deal searches (40 IDs -> 120 cumulative > 100!) + 1 oversized list_tasks (truncated!)
        sendJson(res, 200, {
          id: 'bulk-1',
          model: body.model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'b2_0', type: 'function', function: { name: 'search_deals', arguments: JSON.stringify({ query: prefixes[4], limit: 20 }) } },
                { id: 'b2_1', type: 'function', function: { name: 'search_deals', arguments: JSON.stringify({ query: prefixes[5], limit: 20 }) } },
                { id: 'b2_2', type: 'function', function: { name: 'list_tasks', arguments: JSON.stringify({ query: 'HUGE_TASK_TRUNC_', limit: 20 }) } },
              ],
            },
          }],
        });
        return;
      }
      sendJson(res, 200, {
        id: 'bulk-2',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'bulk done' } }],
      });
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  });

  const providerRes = await api(USER.director, 'POST', '/ai-gateway/providers', {
    provider: 'custom', label: 'BulkTest', baseUrl: capture.url + '/v1', apiKey: PROVIDER_KEY,
  });
  const providerId = providerRes.body.provider.id as string;
  try {
    await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId, model: 'bulk-model', effort: null });
    const startId = Number((await latestAudit('ai_assistant.outbound_dispatch'))[0]?.id ?? 0);
    const res = await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '大量確認' }] });
    assert.equal(res.status, 200, res.text);
    assert.equal(callCount, 3);

    const rows = (await db.read((q) => q(
      "select detail from rock.audit_event where action = 'ai_assistant.outbound_dispatch' and id > $1 order by id asc",
      [startId],
    ))).rows as any[];
    assert.equal(rows.length, 3);

    const call2 = rows[2].detail;
    assert.equal(call2.target.ids.length, 120, 'cumulative transmitted IDs must not truncate at 100');
    assert.equal(call2.target.roundIds.length, 40, 'roundIds contains only the 40 newly added IDs from round 2');
    assert.equal(call2.target.toolCount, 7, 'cumulative tools must retain all 7 tool calls across both rounds');
    assert.equal(call2.target.roundToolCount, 3);
    assert.equal(call2.target.count, 120);
    assert.equal(call2.target.roundCount, 40);

    const truncatedTool = call2.target.tools.find((t: any) => t.tool === 'list_tasks');
    assert.ok(truncatedTool);
    assert.equal(truncatedTool.kind, 'tool_truncated');
    assert.equal(truncatedTool.truncated, true);
    assert.deepEqual(truncatedTool.ids, []);
    assert.equal(truncatedTool.count, 0);
    assert.equal(truncatedTool.fetchedCount, 20);
    assert.equal('total' in truncatedTool, false);
    assert.equal('eventCount' in truncatedTool, false);
    assert.equal('attentionCount' in truncatedTool, false);
  } finally {
    await clearAssistantAndProvider(providerId);
    await capture.close();
  }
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
    provider: 'custom', label: '中断テスト用', baseUrl: capture.url + '/v1', apiKey: PROVIDER_KEY,
  });
  const providerId = providerRes.body.provider.id as string;

  try {
    await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId, model: 'interrupt-model', effort: null });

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
    assert.equal((await api(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY })).status, 200);
    assert.equal((await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'litellm', model: 'rock-fast' })).status, 200);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '同じ質問' }] })).status, 200);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '同じ質問' }] })).status, 200);

    const op = await api(USER.director, 'POST', '/ai-gateway/providers', { provider: 'openai', label: '切替OpenAI', baseUrl: openaiCapture.url + '/v1', apiKey: OPENAI_KEY });
    assert.equal(op.status, 201, op.text);
    openaiId = op.body.provider.id as string;
    assert.equal((await api(USER.director, 'PUT', '/ai-gateway/assistant', { route: 'provider', providerId: openaiId, model: 'gpt-6.1-terra', effort: 'low' })).status, 200);
    assert.equal((await api(USER.aoki, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content: '同じ質問' }] })).status, 200);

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
    assert.equal(initialRows.length, 4);
    assert.equal(new Set(initialRows.map((r) => r.detail.requestId)).size, 4);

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
