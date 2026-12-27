import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { getSecurityAuditMetrics, recordDenied } from '../src/audit.ts';

const DB = 'rock_mvp_test_denial_audit';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
const T2 = '00000000-0000-4000-8000-0000000000b2';
let t2DealId = '';
let westDealId = '';
let aokiAccountId = '';
let aokiDealId = '';

async function call(user: string | null, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
  if (user) headers['x-rock-user'] = user;
  const r = await app.request('/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}

async function auditRows(sql = '1=1', params: unknown[] = []) {
  return (await db.read((q) => q(`select id, tenant_id, actor_id, actor_label, action, object_type, object_id, outcome, detail from rock.audit_event where ${sql} order by id desc`, params))).rows;
}

async function captureConsole<T>(kind: 'warn' | 'error', fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const orig = console[kind];
  const logs: string[] = [];
  console[kind] = (...args: unknown[]) => {
    logs.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const result = await fn();
    return { result, logs };
  } finally {
    console[kind] = orig;
  }
}

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);

  // Seed a second tenant (T2) with one role, user, account, and deal.
  const t2Role = randomUUID();
  const t2User = randomUUID();
  const t2Account = randomUUID();
  t2DealId = randomUUID();
  await db.write(async (q) => {
    await q("insert into rock.tenant (id, name) values ($1, 'T2 Synthetic')", [T2]);
    await q("insert into rock.sales_role (id, tenant_id, name, is_admin, sort) values ($1, $2, 'T2 Admin', true, 0)", [t2Role, T2]);
    await q("insert into rock.app_user (id, tenant_id, name, email, role_id, active, sort) values ($1, $2, 'T2 User', 't2@example.test', $3, true, 0)", [t2User, T2, t2Role]);
    await q("insert into rock.account (id, tenant_id, owner_id, name) values ($1, $2, $3, 'T2 Account')", [t2Account, T2, t2User]);
    await q("insert into rock.deal (id, tenant_id, account_id, owner_id, name, stage, amount, close_date) values ($1, $2, $3, $4, 'T2 Secret Deal', 'discovery', 500000, '2027-06-01')", [t2DealId, T2, t2Account, t2User]);
  });

  // Find a deal owned by someone outside USER.aoki's visibility (e.g. USER.koyanagi / west).
  const westRow = (await db.read((q) => q("select id from rock.deal where tenant_id = $1 and owner_id = $2 and archived_at is null limit 1", [TENANT, USER.koyanagi]))).rows[0];
  assert.ok(westRow?.id);
  westDealId = westRow.id;

  const aokiRow = (await db.read((q) => q("select id, account_id from rock.deal where tenant_id = $1 and owner_id = $2 and archived_at is null limit 1", [TENANT, USER.aoki]))).rows[0];
  assert.ok(aokiRow?.id);
  aokiDealId = aokiRow.id;
  aokiAccountId = aokiRow.account_id;
});

after(async () => {
  await db.close();
});

test('unauthorized 404 (same-tenant & cross-tenant) records denied audit while nonexistent UUID records zero rows with identical 404 body', async () => {
  const nonexistent = randomUUID();

  // Clear baseline note: compare counts per target object_id
  const rSame = await call(USER.aoki, 'GET', `/deals/${westDealId}`);
  const rCross = await call(USER.aoki, 'GET', `/deals/${t2DealId}`);
  const rMissing = await call(USER.aoki, 'GET', `/deals/${nonexistent}`);

  assert.equal(rSame.status, 404);
  assert.equal(rCross.status, 404);
  assert.equal(rMissing.status, 404);
  assert.equal(rSame.body.error, rMissing.body.error);
  assert.equal(rCross.body.error, rMissing.body.error);
  assert.equal(rSame.body.code, rMissing.body.code);
  assert.equal(rCross.body.code, rMissing.body.code);

  const sameAudits = await auditRows("outcome='denied' and object_id=$1 and action='deal.read'", [westDealId]);
  const crossAudits = await auditRows("outcome='denied' and object_id=$1 and action='deal.read'", [t2DealId]);
  const missingAudits = await auditRows("outcome='denied' and object_id=$1", [nonexistent]);
  assert.equal(sameAudits.length, 1);
  assert.equal(sameAudits[0].detail.targetScope, 'same_tenant');
  assert.equal(sameAudits[0].detail.operation, 'read');
  assert.deepEqual(sameAudits[0].detail.targetIds, [westDealId]);

  assert.equal(crossAudits.length, 1);
  assert.equal(crossAudits[0].detail.targetScope, 'other_tenant');
  assert.equal(crossAudits[0].detail.operation, 'read');

  assert.equal(missingAudits.length, 0, 'truly nonexistent UUID must not create an audit row');

  // Update attempt on invisible cross-tenant deal also logs denied audit with operation='update'.
  const rPatch = await call(USER.aoki, 'PATCH', `/deals/${t2DealId}`, { version: 1, name: 'tamper' });
  assert.equal(rPatch.status, 404);
  const patchAudits = await auditRows("outcome='denied' and object_id=$1 and action='deal.update'", [t2DealId]);
  assert.equal(patchAudits.length, 1);
  assert.equal(patchAudits[0].detail.operation, 'update');
  assert.equal(patchAudits[0].detail.targetScope, 'other_tenant');

  // Verify SECURITY DEFINER function does not leak anything to nonexistent table names.
  const badTable = await db.app!.read((q) => q("select rock.record_exists_for_denial_audit('audit_event', $1::uuid, $2::uuid, false) as state", [t2DealId, TENANT]));
  assert.equal(badTable.rows[0].state, 'none');
});

test('mid-op NOT_ASSIGNABLE and pre-lookup 403 denials capture validated non-id UUIDs without raw text', async () => {
  // 1. Mid-operation cross-user ownerId assignment refusal (NOT_ASSIGNABLE) by a manager (allowed to set ownerId, not allowed to assign outside team).
  const rAssign = await call(USER.east, 'POST', '/deals', {
    name: 'Invalid Owner Deal',
    accountId: aokiAccountId,
    ownerId: USER.koyanagi,
    amount: 100000,
    closeDate: '2027-03-01',
    stage: 'contact',
  });
  assert.equal(rAssign.status, 422);
  assert.equal(rAssign.body.code, 'NOT_ASSIGNABLE');
  const assignAudits = await auditRows("outcome='denied' and action='deal.create' and actor_id=$1", [USER.east]);
  assert.ok(assignAudits.length >= 1);
  assert.equal(assignAudits[0].detail.reason, 'NOT_ASSIGNABLE');
  assert.deepEqual(assignAudits[0].detail.targetIds, [USER.koyanagi]);

  // 2. Pre-lookup 403 denial (non-manager calling POST /duplicates/merge with multiple UUIDs + raw secret text).
  const idA = randomUUID();
  const idB = randomUUID();
  const rawSecret = 'SUPER_SECRET_RAW_VALUE_SHOULD_NOT_BE_LOGGED';
  const rMerge = await call(USER.aoki, 'POST', '/duplicates/merge', {
    entity: 'account',
    primaryId: idA,
    duplicateIds: [idB, 'not-a-uuid-' + rawSecret],
    note: rawSecret,
  });
  assert.equal(rMerge.status, 403);
  const mergeAudits = await auditRows("outcome='denied' and actor_id=$1 and action='duplicate.merge'", [USER.aoki]);
  assert.equal(mergeAudits.length, 1);
  assert.ok(mergeAudits[0].detail.targetIds.includes(idA));
  assert.ok(mergeAudits[0].detail.targetIds.includes(idB));
  assert.equal(JSON.stringify(mergeAudits[0].detail).includes(rawSecret), false);

  // 3. Pre-lookup 403 on GET /approvals by a rep.
  const rAppList = await call(USER.aoki, 'GET', '/approvals');
  assert.equal(rAppList.status, 403);
  const appListAudits = await auditRows("outcome='denied' and action='quote.approval_list' and actor_id=$1", [USER.aoki]);
  assert.equal(appListAudits.length, 1);
  assert.equal(appListAudits[0].detail.operation, 'read');

  // 4. Unauthorized POST /approvals/:id/decide on an existing T2 approval returns 404 and logs denied audit; nonexistent returns 404 with 0 rows.
  const t2QuoteId = randomUUID();
  const t2ApprovalId = randomUUID();
  const missingApprovalId = randomUUID();
  await db.write(async (q) => {
    const t2UserId = (await q('select id from rock.app_user where tenant_id = $1 limit 1', [T2])).rows[0].id;
    await q(
      "insert into rock.quote (id, tenant_id, deal_id, quote_number, title, status, created_by) values ($1, $2, $3, 'Q-T2-0001', 'T2 Quote', 'pending_approval', $4)",
      [t2QuoteId, T2, t2DealId, t2UserId],
    );
    await q(
      "insert into rock.quote_approval (id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by) values ($1, $2, $3, 1, repeat('a', 64), 'v1', 'host', 'pending', $4)",
      [t2ApprovalId, T2, t2QuoteId, t2UserId],
    );
  });
  const rDecideCross = await call(USER.aoki, 'POST', `/approvals/${t2ApprovalId}/decide`, { decision: 'approved' });
  const rDecideMissing = await call(USER.aoki, 'POST', `/approvals/${missingApprovalId}/decide`, { decision: 'approved' });
  assert.equal(rDecideCross.status, 404);
  assert.equal(rDecideMissing.status, 404);
  assert.equal(rDecideCross.body.error, rDecideMissing.body.error);
  const decideCrossAudits = await auditRows("outcome='denied' and object_id=$1 and action='quote.approve'", [t2ApprovalId]);
  const decideMissingAudits = await auditRows("outcome='denied' and object_id=$1", [missingApprovalId]);
  assert.equal(decideCrossAudits.length, 1);
  assert.equal(decideCrossAudits[0].detail.targetScope, 'other_tenant');
  assert.equal(decideCrossAudits[0].detail.operation, 'approve');
  assert.equal(decideMissingAudits.length, 0);
});

test('OIDC callback sanitizes arbitrary error query parameters into allowlist', async () => {
  const secretValue = 'leak_idp_err_token_12345';
  const prevTenant = process.env.ROCK_TENANT_ID;
  process.env.ROCK_TENANT_ID = TENANT;
  try {
    const rUnknown = await call(null, 'GET', `/auth/oidc/callback?error=${encodeURIComponent(secretValue)}`);
    assert.equal(rUnknown.status, 401);
    const rKnown = await call(null, 'GET', '/auth/oidc/callback?error=access_denied');
    assert.equal(rKnown.status, 401);
  } finally {
    if (prevTenant === undefined) delete process.env.ROCK_TENANT_ID;
    else process.env.ROCK_TENANT_ID = prevTenant;
  }

  const rows = await auditRows("action='auth.oidc.login_failed' and detail->>'reason'='idp_error'");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].detail.errorCode, 'access_denied');
  assert.equal(rows[0].detail.operation, 'auth');
  assert.equal(rows[1].detail.errorCode, 'other_idp_error');
  assert.equal(rows[1].detail.operation, 'auth');
  assert.equal(JSON.stringify(rows).includes(secretValue), false);
});

test('unknown credentials emit [rock-auth-log] with monotonic counts and 0 audit rows; no-credential requests emit neither', async () => {
  const prevMode = process.env.ROCK_AUTH_MODE;
  const prevTenant = process.env.ROCK_TENANT_ID;
  process.env.ROCK_AUTH_MODE = 'sso';
  process.env.ROCK_TENANT_ID = TENANT;
  const beforeAudits = (await auditRows()).length;
  const beforeMetrics = getSecurityAuditMetrics();

  try {
    // 1. No-credential requests: zero audit rows, zero [rock-auth-log] warnings.
    const noCred = await captureConsole('warn', async () => {
      assert.equal((await call(null, 'GET', '/deals')).status, 401);
      assert.equal((await call(null, 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
    });
    assert.equal(noCred.logs.filter((l) => l.includes('[rock-auth-log]')).length, 0);

    // 2. 30 forged cookies + 20 forged PATs: zero audit rows, monotonic counters, no raw secret in logs.
    const forgedCookieSecret = 'forged_cookie_secret_XYZ_999';
    const forgedPatSecret = `rock_pat_${TENANT}.forgedPatSecretValueABCDEFGHIJKLMNOP123456`;
    const forged = await captureConsole('warn', async () => {
      for (let i = 0; i < 30; i += 1) {
        const r = await call(null, 'GET', '/deals', undefined, { cookie: `rock_session=${forgedCookieSecret}_${i}` });
        assert.equal(r.status, 401);
      }
      for (let i = 0; i < 20; i += 1) {
        const r = await call(null, 'POST', '/mcp', { jsonrpc: '2.0', id: i, method: 'tools/list' }, { authorization: `Bearer ${forgedPatSecret}_${i}` });
        assert.equal(r.status, 401);
      }
    });
    const authLogs = forged.logs.filter((l) => l.includes('[rock-auth-log]'));
    assert.equal(authLogs.length, 50);
    assert.equal(authLogs.some((l) => l.includes(forgedCookieSecret) || l.includes('forgedPatSecretValue')), false);

    const afterMetrics = getSecurityAuditMetrics();
    assert.equal(afterMetrics.unknownAuthAttempts.cookie - beforeMetrics.unknownAuthAttempts.cookie, 30);
    assert.equal(afterMetrics.unknownAuthAttempts.mcp_bearer - beforeMetrics.unknownAuthAttempts.mcp_bearer, 20);
  } finally {
    if (prevMode === undefined) delete process.env.ROCK_AUTH_MODE;
    else process.env.ROCK_AUTH_MODE = prevMode;
    if (prevTenant === undefined) delete process.env.ROCK_TENANT_ID;
    else process.env.ROCK_TENANT_ID = prevTenant;
  }

  const afterAudits = (await auditRows()).length;
  assert.equal(afterAudits, beforeAudits, 'forged credentials must not flood rock.audit_event');
});

test('unwritable audit_event emits [rock-audit-alert] and increments deniedWriteFailures', async () => {
  const before = getSecurityAuditMetrics().deniedWriteFailures;
  const failingDb = {
    ...db.app!,
    write: async () => { throw new Error('simulated_audit_db_down'); },
  };
  const { logs } = await captureConsole('error', () => recordDenied(failingDb as any, { tenantId: TENANT, userId: USER.aoki }, 'deal.read', 'deal', aokiDealId, { reason: 'NO_GRANT' }));
  assert.ok(logs.some((l) => l.includes('[rock-audit-alert]') && l.includes('audit_write_failed')));
  assert.ok(logs.some((l) => l.includes('[rock-error]') && l.includes('audit.denied_write')));
  assert.equal(getSecurityAuditMetrics().deniedWriteFailures, before + 1);
});

test('P2-01: manual 403 handlers emit exactly one denied audit row with zero duplicate http.*_denied rows', async () => {
  const checks: Array<{ method: string; path: string; body?: unknown; expectedAction: string }> = [
    { method: 'GET', path: '/tokens', expectedAction: 'api_token.list' },
    { method: 'GET', path: '/retention', expectedAction: 'retention.view' },
    { method: 'GET', path: '/duplicates', expectedAction: 'duplicate.list' },
    { method: 'POST', path: '/duplicates/merge', body: { entity: 'account', primaryId: randomUUID(), duplicateIds: [randomUUID()] }, expectedAction: 'duplicate.merge' },
    { method: 'GET', path: '/webhooks', expectedAction: 'webhook.list' },
    { method: 'POST', path: '/forecast/snapshots', body: { label: 'rep-denied' }, expectedAction: 'forecast.snapshot' },
  ];
  for (const ch of checks) {
    const beforeAll = await auditRows("outcome='denied' and actor_id=$1", [USER.aoki]);
    const res = await call(USER.aoki, ch.method, ch.path, ch.body);
    assert.equal(res.status, 403, `${ch.method} ${ch.path} -> ${res.status}`);
    const afterAll = await auditRows("outcome='denied' and actor_id=$1", [USER.aoki]);
    assert.equal(afterAll.length - beforeAll.length, 1, `expected exactly 1 denied audit for ${ch.method} ${ch.path}, got ${afterAll.length - beforeAll.length}`);
    assert.equal(afterAll[0].action, ch.expectedAction, `${ch.method} ${ch.path}`);
    assert.equal(afterAll[0].action.startsWith('http.'), false);
  }
});

test('P2-02: quote submit/restore 404 denial audits distinguish existing (same/cross-tenant) vs nonexistent UUID', async () => {
  const t2Quote = (await db.read((q) => q('select id from rock.quote where tenant_id = $1 limit 1', [T2]))).rows[0].id;
  const archivedQuoteId = randomUUID();
  const missingQuoteId = randomUUID();
  await db.write(async (q) => {
    const t2UserId = (await q('select id from rock.app_user where tenant_id = $1 limit 1', [T2])).rows[0].id;
    await q(
      "insert into rock.quote (id, tenant_id, deal_id, quote_number, title, status, created_by, archived_at) values ($1, $2, $3, 'Q-T2-ARCH', 'T2 Archived', 'cancelled', $4, now())",
      [archivedQuoteId, T2, t2DealId, t2UserId],
    );
  });

  const rSubCross = await call(USER.aoki, 'POST', `/quotes/${t2Quote}/submit`, { version: 1 });
  const rSubMissing = await call(USER.aoki, 'POST', `/quotes/${missingQuoteId}/submit`, { version: 1 });
  assert.equal(rSubCross.status, 404);
  assert.equal(rSubMissing.status, 404);
  assert.equal(rSubCross.body.error, rSubMissing.body.error);

  const rResArch = await call(USER.aoki, 'POST', `/quotes/${archivedQuoteId}/restore`, { version: 1 });
  const rResMissing = await call(USER.aoki, 'POST', `/quotes/${missingQuoteId}/restore`, { version: 1 });
  assert.equal(rResArch.status, 404);
  assert.equal(rResMissing.status, 404);
  assert.equal(rResArch.body.error, rResMissing.body.error);

  const subAudits = await auditRows("outcome='denied' and action='quote.submit' and object_id=$1", [t2Quote]);
  const resAudits = await auditRows("outcome='denied' and action='quote.restore' and object_id=$1", [archivedQuoteId]);
  const missAudits = await auditRows("outcome='denied' and object_id=$1", [missingQuoteId]);
  assert.equal(subAudits.length, 1);
  assert.equal(subAudits[0].detail.targetScope, 'other_tenant');
  assert.equal(resAudits.length, 1);
  assert.equal(resAudits[0].detail.targetScope, 'other_tenant');
  assert.equal(missAudits.length, 0);
});
