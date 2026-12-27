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
import { ERROR_ID_HEADER, ERROR_ID_RE, redactSecrets } from '../src/error-response.ts';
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
      // Call 1: resolveToken; Call 2: evaluateMcpGate; Call 3+: callTool -> throw DB error
      if (callCount >= 3) throw new Error('pg_internal: secret_column_leak password=mcp_pw');
      return db.read(fn);
    },
    write: (fn) => db.write(fn),
    close: () => db.close(),
    app: db.app ? {
      read: async (fn) => {
        callCount += 1;
        if (callCount >= 3) throw new Error('pg_internal: secret_column_leak password=mcp_pw');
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
