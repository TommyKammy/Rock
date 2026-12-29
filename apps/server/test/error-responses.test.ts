import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { type Db, openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { stopDraflowHost } from '../src/draflow.ts';
import { recordDenied } from '../src/audit.ts';
import { ERROR_ID_HEADER, ERROR_ID_RE, logServerError, redactSecrets } from '../src/error-response.ts';
import { deliverWebhookDeliveries } from '../src/modules/webhooks.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_errors';
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy({ mcp: true });

let db: Db;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});
after(async () => {
  await stopDraflowHost();
  await db.close();
});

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

function failingDb(real: Db, failWhen: (context: 'read' | 'write') => boolean, error: Error): Db {
  const wrap = (target: Db): Db => ({
    read: async (fn) => {
      if (failWhen('read')) throw error;
      return target.read(fn);
    },
    write: async (fn) => {
      if (failWhen('write')) throw error;
      return target.write(fn);
    },
    close: () => target.close(),
    app: target.app ? {
      read: async (fn) => {
        if (failWhen('read')) throw error;
        return target.app!.read(fn);
      },
      write: async (fn) => {
        if (failWhen('write')) throw error;
        return target.app!.write(fn);
      },
      close: () => target.app!.close(),
    } : undefined,
  });
  return wrap(real);
}

test('redactSecrets scrubs bearer tokens, API keys, webhook secrets, DSN passwords, and key=value secrets', () => {
  const raw = [
    'Authorization: Bearer supersecret_bearer_token_123',
    'pat=rock_pat_00000000-0000-4000-8000-000000000001.abcdefghijklmnopqrstuvwxyz123456',
    'hook=whsec_abcdef1234567890',
    'openai=sk-abcdefghijklmnop',
    'oc=oc_sk_abcdefghijklmnop',
    'dsn=postgresql://rock_app:my_super_secret_pw@db.internal:5432/rock',
    'password=hunter2',
  ].join(' ');
  const cleaned = redactSecrets(raw);
  for (const leak of ['supersecret_bearer_token_123', 'abcdefghijklmnopqrstuvwxyz123456', 'whsec_abcdef1234567890', 'sk-abcdefghijklmnop', 'oc_sk_abcdefghijklmnop', 'my_super_secret_pw', 'hunter2']) {
    assert.equal(cleaned.includes(leak), false, `should redact ${leak}`);
  }
  assert.ok(cleaned.includes('[REDACTED]'));
});

test('REST API unexpected DB error returns fixed message, code, matching errorId header, and redacted searchable log', async () => {
  const secretDetail = 'relation "internal_secret_tbl" failed with Bearer TOP_SECRET_BEARER_999 password=leak_pw';
  const brokenApp = createApp(failingDb(db, (kind) => kind === 'read', new Error(secretDetail)));
  const { value: res, logs } = await captureConsoleError(() =>
    brokenApp.request('/api/deals', { method: 'GET', headers: { 'x-rock-user': USER.aoki } }),
  );
  // Note: auth middleware calls db.read too; either way it must be 500 fixed message with no secret leak.
  assert.equal(res.status, 500);
  const body = await res.json() as Record<string, any>;
  const headerId = res.headers.get(ERROR_ID_HEADER);
  assert.equal(body.error, 'サーバーで問題が起きました。もう一度お試しください。');
  assert.equal(body.code, 'INTERNAL_ERROR');
  assert.match(String(body.errorId), ERROR_ID_RE);
  assert.equal(headerId, body.errorId);
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes('internal_secret_tbl'), false);
  assert.equal(serialized.includes('TOP_SECRET_BEARER_999'), false);
  assert.equal(serialized.includes('leak_pw'), false);

  const joinedLogs = logs.join('\n');
  assert.ok(joinedLogs.includes(body.errorId), 'errorId must be searchable in server logs');
  assert.equal(joinedLogs.includes('TOP_SECRET_BEARER_999'), false, 'bearer token must be redacted in logs');
  assert.equal(joinedLogs.includes('leak_pw'), false, 'password must be redacted in logs');
});

test('REST 404 returns fixed message, code, and errorId', async () => {
  const res = await app.request('/api/no-such-route', { method: 'GET', headers: { 'x-rock-user': USER.aoki } });
  assert.equal(res.status, 404);
  const body = await res.json() as Record<string, any>;
  assert.equal(body.error, '見つかりません。');
  assert.equal(body.code, 'NOT_FOUND');
  assert.match(String(body.errorId), ERROR_ID_RE);
  assert.equal(res.headers.get(ERROR_ID_HEADER), body.errorId);
});

test('Login (OIDC/SAML) failures return fixed messages, code, errorId, and no internal details', async () => {
  const savedIssuer = process.env.ROCK_OIDC_ISSUER;
  const savedClient = process.env.ROCK_OIDC_CLIENT_ID;
  delete process.env.ROCK_OIDC_ISSUER;
  delete process.env.ROCK_OIDC_CLIENT_ID;
  try {
    const { value: oidcRes, logs: oidcLogs } = await captureConsoleError(() => app.request('/api/auth/oidc/login'));
    assert.equal(oidcRes.status, 503);
    const oidcBody = await oidcRes.json() as Record<string, any>;
    assert.equal(oidcBody.error, 'IDプロバイダーに接続できません。');
    assert.equal(oidcBody.code, 'OIDC_UNAVAILABLE');
    assert.match(String(oidcBody.errorId), ERROR_ID_RE);
    assert.equal(oidcRes.headers.get(ERROR_ID_HEADER), oidcBody.errorId);
    assert.equal(JSON.stringify(oidcBody).includes('ROCK_OIDC_ISSUER'), false);
    assert.ok(oidcLogs.join('\n').includes(oidcBody.errorId));

    const { value: samlRes, logs: samlLogs } = await captureConsoleError(() => app.request('/api/auth/saml/login'));
    assert.equal(samlRes.status, 503);
    const samlBody = await samlRes.json() as Record<string, any>;
    assert.equal(samlBody.error, 'SAML の設定が不足しています。');
    assert.equal(samlBody.code, 'SAML_NOT_CONFIGURED');
    assert.match(String(samlBody.errorId), ERROR_ID_RE);
    assert.equal(samlRes.headers.get(ERROR_ID_HEADER), samlBody.errorId);
    assert.equal(JSON.stringify(samlBody).includes('ROCK_SAML'), false);
    assert.ok(samlLogs.join('\n').includes(samlBody.errorId));
  } finally {
    if (savedIssuer !== undefined) process.env.ROCK_OIDC_ISSUER = savedIssuer;
    if (savedClient !== undefined) process.env.ROCK_OIDC_CLIENT_ID = savedClient;
  }
});

test('SCIM errors preserve RFC 7644 format, hide internal DB errors, and include X-Rock-Error-Id', async () => {
  const savedToken = process.env.ROCK_SCIM_TOKEN;
  const savedTenant = process.env.ROCK_SCIM_TENANT_ID;
  const token = 'scim_test_token_error_suite_0123456789';
  process.env.ROCK_SCIM_TOKEN = token;
  process.env.ROCK_SCIM_TENANT_ID = TENANT;
  try {
    const unauth = await app.request('/api/scim/v2/Users');
    assert.equal(unauth.status, 401);
    const unauthBody = await unauth.json() as Record<string, any>;
    assert.deepEqual(unauthBody.schemas, ['urn:ietf:params:scim:api:messages:2.0:Error']);
    assert.equal(unauthBody.status, '401');
    assert.match(String(unauth.headers.get(ERROR_ID_HEADER)), ERROR_ID_RE);

    const dbLeak = 'syntax error at or near "SECRET_SCIM_SQL" password=scim_pw';
    const brokenApp = createApp(failingDb(db, (kind) => kind === 'read', new Error(dbLeak)));
    const { value: errRes, logs } = await captureConsoleError(() =>
      brokenApp.request('/api/scim/v2/Users', { headers: { authorization: 'Bearer ' + token } }),
    );
    assert.equal(errRes.status, 500);
    const errBody = await errRes.json() as Record<string, any>;
    const errorId = errRes.headers.get(ERROR_ID_HEADER);
    assert.deepEqual(errBody, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      status: '500',
      detail: 'Internal SCIM error',
    });
    assert.match(String(errorId), ERROR_ID_RE);
    assert.equal(JSON.stringify(errBody).includes('SECRET_SCIM_SQL'), false);
    assert.ok(logs.join('\n').includes(String(errorId)));
    assert.equal(logs.join('\n').includes('scim_pw'), false);
  } finally {
    if (savedToken === undefined) delete process.env.ROCK_SCIM_TOKEN; else process.env.ROCK_SCIM_TOKEN = savedToken;
    if (savedTenant === undefined) delete process.env.ROCK_SCIM_TENANT_ID; else process.env.ROCK_SCIM_TENANT_ID = savedTenant;
  }
});

test('MCP errors use fixed JSON-RPC 2.0 text, code, errorId, and never leak unexpected error strings', async () => {
  const issued = await app.request('/api/tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.director },
    body: JSON.stringify({ name: 'エラー試験用', userId: USER.aoki }),
  });
  assert.equal(issued.status, 201);
  const { token } = await issued.json() as { token: string };

  // Unknown method does not echo req.method.
  const badMethod = await app.request('/api/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'echo/SECRET_METHOD_NAME' }),
  });
  const badMethodBody = await badMethod.json() as Record<string, any>;
  assert.equal(badMethodBody.error.code, -32601);
  assert.equal(badMethodBody.error.message, '指定されたメソッドは利用できません。');
  assert.equal(badMethodBody.error.data.code, 'METHOD_NOT_FOUND');
  assert.match(String(badMethodBody.error.data.errorId), ERROR_ID_RE);
  assert.equal(JSON.stringify(badMethodBody).includes('SECRET_METHOD_NAME'), false);

  // Unexpected DB error inside tools/call returns fixed message and logs redacted detail with errorId.
  let callCount = 0;
  const semiBroken: Db = {
    read: async (fn) => {
      callCount += 1;
      // Call 1: resolveToken; Call 2: evaluateMcpGate; Call 3: ensureTenantPolicyLoaded; Call 4+: callTool -> throw DB error
      if (callCount >= 4) throw new Error('pg_internal: secret_column_leak password=mcp_pw');
      return db.read(fn);
    },
    write: (fn) => db.write(fn),
    close: () => db.close(),
    app: db.app ? {
      read: async (fn) => {
        callCount += 1;
        if (callCount >= 4) throw new Error('pg_internal: secret_column_leak password=mcp_pw');
        return db.app!.read(fn);
      },
      write: (fn) => db.app!.write(fn),
      close: () => db.app!.close(),
    } : undefined,
  };
  const semiApp = createApp(semiBroken);
  const { value: toolRes, logs } = await captureConsoleError(() =>
    semiApp.request('/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'list_deals', arguments: {} } }),
    }),
  );
  assert.equal(toolRes.status, 200);
  const toolBody = await toolRes.json() as Record<string, any>;
  assert.equal(toolBody.result.isError, true);
  const inner = JSON.parse(toolBody.result.content[0].text);
  assert.equal(inner.error, 'ツールの実行中に問題が起きました。');
  assert.equal(inner.code, 'MCP_TOOL_ERROR');
  assert.match(String(inner.errorId), ERROR_ID_RE);
  assert.equal(toolRes.headers.get(ERROR_ID_HEADER), inner.errorId);
  assert.equal(JSON.stringify(toolBody).includes('secret_column_leak'), false);
  assert.equal(JSON.stringify(toolBody).includes('mcp_pw'), false);
  assert.ok(logs.join('\n').includes(inner.errorId));
  assert.equal(logs.join('\n').includes('mcp_pw'), false);

  // Unexpected DB error before tool dispatch returns JSON-RPC -32603 with fixed message.
  const fullBroken = createApp(failingDb(db, () => true, new Error('pre_dispatch_db_failure')));
  const { value: preRes, logs: preLogs } = await captureConsoleError(() =>
    fullBroken.request('/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }),
    }),
  );
  assert.equal(preRes.status, 500);
  const preBody = await preRes.json() as Record<string, any>;
  assert.equal(preBody.error.code, -32603);
  assert.equal(preBody.error.message, 'サーバーで問題が起きました。');
  assert.match(String(preBody.error.data.errorId), ERROR_ID_RE);
  assert.equal(JSON.stringify(preBody).includes('pre_dispatch_db_failure'), false);
  assert.ok(preLogs.join('\n').includes(preBody.error.data.errorId));
});

test('Draflow retry-approval failure returns fixed 503 message, code, errorId, and hides internal exception', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rock-err-draflow-'));
  const prevEngine = process.env.ROCK_APPROVAL_ENGINE;
  const prevLedger = process.env.ROCK_DRAFLOW_LEDGER;
  const prevDisabled = process.env.ROCK_DRAFLOW_DISABLED;
  process.env.ROCK_APPROVAL_ENGINE = 'draflow';
  process.env.ROCK_DRAFLOW_LEDGER = join(dir, 'ledger.sqlite');
  process.env.ROCK_DRAFLOW_DISABLED = '1';
  try {
    const dealsRes = await app.request('/api/deals', { headers: { 'x-rock-user': USER.aoki } });
    const deals = await dealsRes.json() as any[];
    const deal = deals.find((d) => d.is_open);
    const products = await (await app.request('/api/products', { headers: { 'x-rock-user': USER.aoki } })).json() as any[];
    const qRes = await app.request('/api/quotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
      body: JSON.stringify({ dealId: deal.id, title: 'エラー文隠蔽テスト', lines: [{ productId: products[0].id, quantity: 1, discountPercent: 30 }] }),
    });
    assert.equal(qRes.status, 201);
    const quote = await qRes.json() as any;
    const subRes = await app.request(`/api/quotes/${quote.id}/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
      body: JSON.stringify({ version: 1 }),
    });
    assert.equal(subRes.status, 200);
    const { value: retryRes, logs } = await captureConsoleError(() =>
      app.request(`/api/quotes/${quote.id}/retry-approval`, { method: 'POST', headers: { 'x-rock-user': USER.east } }),
    );
    assert.equal(retryRes.status, 503);
    const retryBody = await retryRes.json() as Record<string, any>;
    assert.equal(retryBody.error, 'Draflow承認サービスを起動できませんでした。');
    assert.equal(retryBody.code, 'DRAFLOW_START_FAILED');
    assert.match(String(retryBody.errorId), ERROR_ID_RE);
    assert.equal(retryRes.headers.get(ERROR_ID_HEADER), retryBody.errorId);
    assert.equal(JSON.stringify(retryBody).includes('ROCK_DRAFLOW_DISABLED'), false);
    assert.equal(JSON.stringify(retryBody).toLowerCase().includes('disabled'), false);
    assert.ok(logs.join('\n').includes(retryBody.errorId));
  } finally {
    if (prevEngine === undefined) delete process.env.ROCK_APPROVAL_ENGINE; else process.env.ROCK_APPROVAL_ENGINE = prevEngine;
    if (prevLedger === undefined) delete process.env.ROCK_DRAFLOW_LEDGER; else process.env.ROCK_DRAFLOW_LEDGER = prevLedger;
    if (prevDisabled === undefined) delete process.env.ROCK_DRAFLOW_DISABLED; else process.env.ROCK_DRAFLOW_DISABLED = prevDisabled;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('redactSecrets and logServerError scrub JSON secrets, PEM keys, JWTs, Basic auth, and secrets in err.name/err.code', async () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig_secret_value_123';
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretkeybody\n-----END RSA PRIVATE KEY-----';
  const raw = JSON.stringify({
    apiKey: 'secret_json_apikey_111',
    client_secret: 'secret_json_client_222',
    auth: 'Basic dXNlcjpzZWNyZXQ=',
    jwt,
    pem,
  });
  const cleaned = redactSecrets(raw);
  for (const leak of ['secret_json_apikey_111', 'secret_json_client_222', 'dXNlcjpzZWNyZXQ=', jwt, 'secretkeybody']) {
    assert.equal(cleaned.includes(leak), false, `should redact ${leak}`);
  }

  const sneakyErr = Object.assign(new Error('msg Bearer secret_msg_tok'), {
    name: 'Err Bearer secret_name_tok',
    code: 'password=secret_code_pw',
  });
  const { logs } = await captureConsoleError(() => {
    logServerError('err_0123456789abcdef', 'ctx apiKey=secret_ctx_key', sneakyErr, {
      apiKey: 'secret_extra_key',
      detail: 'Bearer secret_extra_bearer',
    });
  });
  const logLine = logs.join('\n');
  for (const leak of ['secret_msg_tok', 'secret_name_tok', 'secret_code_pw', 'secret_ctx_key', 'secret_extra_key', 'secret_extra_bearer']) {
    assert.equal(logLine.includes(leak), false, `logServerError leaked ${leak}`);
  }
  assert.ok(logLine.includes('err_0123456789abcdef'));
});

test('logout DB failure clears cookie and returns 500 fixed error with matching errorId and redacted log', async () => {
  const prevAuthMode = process.env.ROCK_AUTH_MODE;
  process.env.ROCK_AUTH_MODE = 'sso';
  try {
    const brokenApp = createApp(failingDb(db, (kind) => kind === 'write', new Error('session revoke failed password=logout_secret_pw')));
    const { value: res, logs } = await captureConsoleError(() =>
      brokenApp.request('/api/auth/logout', {
        method: 'POST',
        headers: {
          cookie: 'rock_session=dummy_session_token_for_logout_test',
          origin: 'http://127.0.0.1:8790',
          'x-rock-csrf': '1',
        },
      }),
    );
    assert.equal(res.status, 500);
    const body = await res.json() as Record<string, any>;
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'errorId']);
    assert.equal(body.code, 'LOGOUT_FAILED');
    assert.match(String(body.errorId), ERROR_ID_RE);
    assert.equal(res.headers.get(ERROR_ID_HEADER), body.errorId);
    assert.ok((res.headers.get('set-cookie') ?? '').includes('Max-Age=0'));
    assert.equal(JSON.stringify(body).includes('logout_secret_pw'), false);
    assert.ok(logs.join('\n').includes(body.errorId));
    assert.equal(logs.join('\n').includes('logout_secret_pw'), false);
  } finally {
    if (prevAuthMode === undefined) delete process.env.ROCK_AUTH_MODE; else process.env.ROCK_AUTH_MODE = prevAuthMode;
  }
});

test('audit write failure logs via redacted [rock-error] instead of raw console.error', async () => {
  const broken = failingDb(db, () => true, new Error('audit insert failed Bearer audit_secret_tok'));
  const { logs } = await captureConsoleError(() =>
    recordDenied(broken, { tenantId: TENANT, userId: USER.aoki }, 'deal.update', 'deal', 'x'),
  );
  const logLine = logs.join('\n');
  assert.ok(logLine.includes('[rock-error]'));
  assert.ok(logLine.includes('audit.denied_write'));
  assert.equal(logLine.includes('audit_secret_tok'), false);
});

test('healthz DB outage returns 503 with code, errorId header, and matching redacted log', async () => {
  const brokenApp = createApp(failingDb(db, () => true, new Error('pg down password=health_secret_pw')));
  const { value: res, logs } = await captureConsoleError(() =>
    brokenApp.request('/api/healthz', { method: 'GET' }),
  );
  assert.equal(res.status, 503);
  const body = await res.json() as Record<string, any>;
  assert.deepEqual(Object.keys(body).sort(), ['code', 'db', 'error', 'errorId', 'ok']);
  assert.equal(body.ok, false);
  assert.equal(body.db, 'error');
  assert.equal(body.code, 'DB_UNAVAILABLE');
  assert.match(String(body.errorId), ERROR_ID_RE);
  assert.equal(res.headers.get(ERROR_ID_HEADER), body.errorId);
  assert.equal(JSON.stringify(body).includes('health_secret_pw'), false);
  assert.ok(logs.join('\n').includes(body.errorId));
  assert.equal(logs.join('\n').includes('health_secret_pw'), false);
});

test('bodyLimit 413 formats response per protocol (REST, SCIM RFC 7644, MCP JSON-RPC 2.0) with searchable errorId', async () => {
  const huge = 'x'.repeat(1024 * 1024 + 64);

  const rest = await captureConsoleError(() =>
    app.request('/api/deals', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki }, body: JSON.stringify({ name: huge }) }),
  );
  assert.equal(rest.value.status, 413);
  const restBody = await rest.value.json() as Record<string, any>;
  assert.deepEqual(Object.keys(restBody).sort(), ['code', 'error', 'errorId']);
  assert.equal(restBody.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(rest.value.headers.get(ERROR_ID_HEADER), restBody.errorId);
  assert.ok(rest.logs.join('\n').includes(restBody.errorId));

  const scim = await captureConsoleError(() =>
    app.request('/api/scim/v2/Users', { method: 'POST', headers: { 'content-type': 'application/scim+json' }, body: huge }),
  );
  assert.equal(scim.value.status, 413);
  const scimBody = await scim.value.json() as Record<string, any>;
  assert.deepEqual(scimBody.schemas, ['urn:ietf:params:scim:api:messages:2.0:Error']);
  assert.equal(scimBody.status, '413');
  const scimId = scim.value.headers.get(ERROR_ID_HEADER);
  assert.match(String(scimId), ERROR_ID_RE);
  assert.ok(scim.logs.join('\n').includes(String(scimId)));

  const mcp = await captureConsoleError(() =>
    app.request('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: huge }),
  );
  assert.equal(mcp.value.status, 413);
  const mcpBody = await mcp.value.json() as Record<string, any>;
  assert.equal(mcpBody.jsonrpc, '2.0');
  assert.equal(mcpBody.error.code, -32600);
  assert.equal(mcpBody.error.data.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(mcp.value.headers.get(ERROR_ID_HEADER), mcpBody.error.data.errorId);
  assert.ok(mcp.logs.join('\n').includes(mcpBody.error.data.errorId));
});

test('webhook delivery failures and legacy polluted last_error values return fixed message, code, and errorId', async () => {
  const createRes = await app.request('/api/webhooks', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.director },
    body: JSON.stringify({ name: 'Err Hook', url: 'http://127.0.0.1:1/unreachable-hook', events: ['webhook.ping'] }),
  });
  assert.equal(createRes.status, 201);
  const ep = await createRes.json() as any;

  // 1. Live unreachable endpoint delivery failure records fixed last_error + matching log errorId.
  const pingRes = await app.request(`/api/webhooks/${ep.id}/test`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.director },
    body: '{}',
  });
  assert.equal(pingRes.status, 202);
  const { logs } = await captureConsoleError(() => deliverWebhookDeliveries(db.app!));
  const delivRes = await app.request(`/api/webhooks/${ep.id}/deliveries`, { headers: { 'x-rock-user': USER.director } });
  assert.equal(delivRes.status, 200);
  const delivBody = await delivRes.json() as any;
  const lastErr = String(delivBody.deliveries[0].last_error ?? '');
  assert.match(lastErr, /WEBHOOK_DELIVERY_FAILED \/ err_[0-9a-f]{16}/);
  assert.equal(lastErr.includes('ECONNREFUSED'), false);
  const matchId = /err_[0-9a-f]{16}/.exec(lastErr)?.[0];
  assert.ok(matchId && logs.join('\n').includes(matchId));

  // 2. Pre-existing polluted last_error stored in DB is masked at read time in both list and history.
  await db.write(async (q) => {
    await q(
      `update rock.webhook_delivery set last_error = 'connect ECONNREFUSED internal-secret-host:9999 Bearer leak_wh_tok'
        where endpoint_id = $1`,
      [ep.id],
    );
  });
  const listRes = await app.request('/api/webhooks', { headers: { 'x-rock-user': USER.director } });
  const listText = await listRes.text();
  assert.equal(listText.includes('internal-secret-host'), false);
  assert.equal(listText.includes('leak_wh_tok'), false);
  const histRes = await app.request(`/api/webhooks/${ep.id}/deliveries`, { headers: { 'x-rock-user': USER.director } });
  const histText = await histRes.text();
  assert.equal(histText.includes('internal-secret-host'), false);
  assert.equal(histText.includes('leak_wh_tok'), false);
  assert.ok(histText.includes('WEBHOOK_DELIVERY_FAILED'));
});

test('OIDC callback DB failure returns 500 fixed error with matching errorId and redacted log', async () => {
  const keys = ['ROCK_AUTH_MODE', 'ROCK_OIDC_ISSUER', 'ROCK_OIDC_CLIENT_ID', 'ROCK_OIDC_CLIENT_SECRET', 'ROCK_OIDC_REDIRECT_URI'] as const;
  const prev = new Map(keys.map((k) => [k, process.env[k]]));
  process.env.ROCK_AUTH_MODE = 'sso';
  process.env.ROCK_OIDC_ISSUER = 'http://127.0.0.1:9999';
  process.env.ROCK_OIDC_CLIENT_ID = 'test';
  process.env.ROCK_OIDC_CLIENT_SECRET = 'test_oidc_secret_999';
  process.env.ROCK_OIDC_REDIRECT_URI = 'http://127.0.0.1:8790/api/auth/oidc/callback';
  try {
    const brokenApp = createApp(failingDb(db, () => true, new Error('oidc tx db down password=oidc_db_pw')));
    const { value: res, logs } = await captureConsoleError(() =>
      brokenApp.request('/api/auth/oidc/callback?state=abc&code=xyz', { method: 'GET' }),
    );
    assert.equal(res.status, 500);
    const body = await res.json() as Record<string, any>;
    assert.deepEqual(Object.keys(body).sort(), ['code', 'error', 'errorId']);
    assert.equal(body.code, 'OIDC_LOGIN_FAILED');
    assert.equal(body.error, 'ログインに失敗しました。');
    assert.match(String(body.errorId), ERROR_ID_RE);
    assert.equal(res.headers.get(ERROR_ID_HEADER), body.errorId);
    const text = JSON.stringify(body);
    assert.equal(text.includes('oidc_db_pw'), false);
    assert.equal(text.includes('test_oidc_secret_999'), false);
    const logText = logs.join('\n');
    assert.ok(logText.includes(body.errorId));
    assert.equal(logText.includes('oidc_db_pw'), false);
    assert.equal(logText.includes('test_oidc_secret_999'), false);
  } finally {
    for (const k of keys) {
      const val = prev.get(k);
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  }
});
