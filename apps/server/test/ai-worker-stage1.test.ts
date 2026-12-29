import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import type { Ctx, AiWorkerPrincipal } from '../src/access.ts';
import { createApp } from '../src/app.ts';
import { runAiWorkerInitCli } from '../src/ai-worker-init-cli.ts';
import { runAiWorkerStopCli } from '../src/ai-worker-stop-cli.ts';
import { authenticateAndGuardAiWorkerRequest, listAiWorkerScopedDealIds } from '../src/modules/ai-workers.ts';
import { applyProposal, updateControl } from '../src/modules/proposals.ts';
import { setExternalAiEnabled } from '../src/data-policy.ts';
import { createSession } from '../src/request-auth.ts';
import { validateAiWorkerStartupConfig, validateRuntimeConfig } from '../src/runtime-config.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_ai_worker_stage1';
const DB_NO_CONTROL = 'rock_mvp_test_ai_worker_no_ctl';
const TENANT_B = '00000000-0000-4000-8000-000100000099';
const ROLE_B = '00000000-0000-4000-8000-000200000099';
const USER_B_ADMIN = '00000000-0000-4000-8000-000300000099';
const USER_ADMIN2 = '00000000-0000-4000-8000-000300000098';

process.env.ROCK_DB = DB;
enableSyntheticTestPolicy();
const BASE_ENV: Record<string, string | undefined> = {
  ROCK_ENV: 'test',
  ROCK_AUTH_MODE: 'dev',
  ROCK_TENANT_ID: TENANT,
  ROCK_AI_WORKER_ENABLED: 'true',
  ROCK_WEBHOOK_EGRESS_ENABLED: 'false',
  ROCK_EXTERNAL_SYNC_ENABLED: 'false',
  ROCK_SMTP_HOST: '',
  ROCK_SLACK_BOT_TOKEN: '',
  ROCK_SLACK_WEBHOOK_URL: '',
  ROCK_DATA_MODE: 'synthetic-only',
  ROCK_SYNTHETIC_ONLY_APPROVER: 'PO Test Approver',
  ROCK_SYNTHETIC_ONLY_PURPOSE: 'ADR-0008 Stage 1 automated test',
  ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2027-03-31T23:59:59+09:00',
  ROCK_EXTERNAL_AI_ENABLED: 'false',
  ROCK_MCP_ENABLED: 'false',
  ROCK_PUBLIC_API_ENABLED: 'true',
  ROCK_P0_3_PROPOSALS_ENABLED: 'true',
  ROCK_P0_3_APPLY_ENABLED: 'true',
};

function applyEnv(overrides: Record<string, string | undefined> = {}) {
  for (const [k, v] of Object.entries({ ...BASE_ENV, ...overrides })) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  applyEnv();
  await setup(DB, true);
  db = openDb(DB);
  // Seed a second admin in TENANT (for incident resume four-eyes test) and a second tenant (for isolation tests).
  await db.write(async (q) => {
    await q(
      `insert into rock.app_user (id, tenant_id, role_id, name, email, title, active, sort)
       values ($1, $2, '00000000-0000-4000-8000-000200000001', '管理者B', 'admin2@rock.example', '部長', true, 99)`,
      [USER_ADMIN2, TENANT],
    );
    await q('insert into rock.tenant (id, name) values ($1, $2)', [TENANT_B, '別テナント']);
    await q('insert into rock.sales_role (id, tenant_id, parent_id, name, is_admin, sort) values ($1, $2, null, $3, true, 1)', [ROLE_B, TENANT_B, '管理者']);
    await q(
      `insert into rock.app_user (id, tenant_id, role_id, name, email, title, active, sort)
       values ($1, $2, $3, '別テナント管理者', 'b-admin@other.example', '部長', true, 1)`,
      [USER_B_ADMIN, TENANT_B, ROLE_B],
    );
  });
  app = createApp(db);
});

after(async () => {
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-rock-user': user,
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}

function isoPlusDays(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function fakeAiToken(suffix = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789012345'): string {
  return ['rock', 'aw', suffix].join('_');
}

function todayJstCompact(): string {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10).replaceAll('-', '');
}

test('ADR-0008 Stage 1: type separation refuses passing AiWorkerPrincipal where Ctx is required', () => {
  const acceptHumanCtx = (ctx: Ctx) => ctx.userId;
  const worker: AiWorkerPrincipal = {
    kind: 'ai_worker',
    tenantId: TENANT,
    aiWorkerId: randomUUID(),
    name: 'AI下書き担当',
    roleName: 'stalled_deal_drafter',
    sponsorUserId: USER.director,
    activeSponsorUserId: USER.director,
    tokenId: randomUUID(),
    runId: 'run-type-check',
  };
  // Compile-time guarantee: AiWorkerPrincipal must never be assignable to human Ctx.
  const _typeCheck = () => {
    // @ts-expect-error AiWorkerPrincipal must never be assignable to human Ctx
    return acceptHumanCtx(worker);
  };
  void _typeCheck;
  assert.equal('userId' in worker, false);
  assert.equal('roles' in worker, false);
  assert.equal('isAdmin' in worker, false);
});

test('ADR-0008 Stage 1 [#4 startup]: validateAiWorkerStartupConfig enforces every prerequisite', () => {
  assert.deepEqual(validateAiWorkerStartupConfig(BASE_ENV, 'test'), []);
  // ROCK_P0_3_APPLY_ENABLED=true requires ROCK_AUTH_MODE=sso globally in validateRuntimeConfig.
  assert.deepEqual(validateRuntimeConfig({ ...BASE_ENV, ROCK_AUTH_MODE: 'sso' }), []);
  // Production refuses ROCK_AI_WORKER_ENABLED=true.
  assert.ok(validateAiWorkerStartupConfig(BASE_ENV, 'production').length > 0);
  // Missing each prerequisite fails startup.
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_TENANT_ID: '' }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_WEBHOOK_EGRESS_ENABLED: undefined }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_WEBHOOK_EGRESS_ENABLED: 'true' }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_EXTERNAL_SYNC_ENABLED: undefined }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_EXTERNAL_SYNC_ENABLED: 'true' }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_SMTP_HOST: 'smtp.example.com' }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_SLACK_BOT_TOKEN: ['x', 'oxb-fake'].join('') }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/a/b/c' }, 'test').length > 0);
  // Flag OFF ignores AI worker prerequisites.
  assert.deepEqual(validateAiWorkerStartupConfig({ ROCK_AI_WORKER_ENABLED: 'false' }, 'production'), []);
});

test('ADR-0008 Stage 1 [#1-#6 + Q8]: init CLI, single-point token rejection, RLS, states, scope, Q8 dual reuse, concurrency, stop CLI', async () => {
  applyEnv();

  // Init CLI refuses G2-local DB and non-test DB names.
  await assert.rejects(() => runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: 'rock_mvp_test_g2_20261225' }));
  await assert.rejects(() => runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: 'rock_mvp' }));

  // Initialize singleton trial control row.
  const initRes = await runAiWorkerInitCli(['--tenant-id', TENANT, '--actor-id', USER.director], { ROCK_DB: DB });
  assert.equal(initRes.stage, '1');
  // Re-initializing fails.
  await assert.rejects(() => runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: DB }));

  // Criterion #2: RLS blocks unset tenant and other tenant on all 5 new tables, and rock_app cannot INSERT ai_worker_control.
  const appDb = db.app!;
  await assert.rejects(() => appDb.write((q) => q(
    `insert into rock.ai_worker_control (singleton, tenant_id, stage, expires_at) values (true, $1, '1', '2027-01-01T00:00:00+09:00')`,
    [TENANT],
  )));
  const unsetRows = await appDb.read((q) => q('select count(*)::int as n from rock.ai_worker_control'));
  assert.equal(unsetRows.rows[0].n, 0);
  const otherTenantRows = await runWithTenant(TENANT_B, () => appDb.read((q) => q('select count(*)::int as n from rock.ai_worker_control')));
  assert.equal(otherTenantRows.rows[0].n, 0);

  // Non-admin cannot register AI worker.
  assert.equal((await api(USER.aoki, 'POST', '/admin/ai-worker', {
    name: 'AI下書き',
    sponsorUserId: USER.director,
    registeredExpiresAt: isoPlusDays(30),
  })).status, 403);

  // Cross-tenant sponsor is refused.
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker', {
    name: 'AI下書き',
    sponsorUserId: USER_B_ADMIN,
    registeredExpiresAt: isoPlusDays(30),
  })).status, 422);

  // Capture app_user count before registering the AI worker (Criterion #5).
  const appUserCountBefore = Number((await db.read((q) => q('select count(*)::int as n from rock.app_user where tenant_id = $1', [TENANT]))).rows[0].n);

  // Register AI worker with primary sponsor = director, fallback = USER_ADMIN2.
  const created = await api(USER.director, 'POST', '/admin/ai-worker', {
    name: 'AI停滞商談担当',
    sponsorUserId: USER.director,
    fallbackSponsorUserId: USER_ADMIN2,
    registeredExpiresAt: isoPlusDays(60),
  });
  assert.equal(created.status, 201);
  const workerId = created.body.id as string;

  // Cross-tenant assignment refused.
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', {
    salesUserIds: [USER_B_ADMIN],
  })).status, 422);

  // Issue token (plaintext returned once).
  const tokRes = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 });
  assert.equal(tokRes.status, 201);
  const aiToken: string = tokRes.body.token;
  assert.ok(aiToken.startsWith('rock_aw_'));
  assert.equal('token_hash' in tokRes.body, false);

  // Criterion #1: AI token rejected on UI APIs, /api/v1, /api/mcp, /api/scim/v2, AND /api/v1/web-to-lead/:slug
  // even when paired with valid human auth (dev header & SSO cookie) OR valid X-Rock-Form-Token.
  const formRes = await api(USER.director, 'POST', '/web-to-lead/forms', {
    name: 'テスト受付',
    slug: 'aw-reject-test',
    defaultOwnerId: USER.aoki,
    defaultSource: 'web',
    enabled: true,
  });
  assert.equal(formRes.status, 201);
  const validFormToken = formRes.body.token as string;
  const leadsBefore = Number((await db.read((q) => q('select count(*)::int as n from rock.lead where tenant_id = $1', [TENANT]))).rows[0].n);

  // Dev mode rejections (including combined valid x-rock-user and valid X-Rock-Form-Token).
  for (const [method, path, body, headers] of [
    ['GET', '/deals', undefined, { authorization: `Bearer ${aiToken}`, 'x-rock-user': USER.director }],
    ['GET', '/me', undefined, { authorization: `Bearer ${aiToken}`, 'x-rock-user': USER.director }],
    ['GET', '/v1/deals', undefined, { authorization: `Bearer ${aiToken}` }],
    ['POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: `Bearer ${aiToken}` }],
    ['GET', '/scim/v2/Users', undefined, { authorization: `Bearer ${aiToken}` }],
    ['POST', '/v1/web-to-lead/aw-reject-test', { companyName: '拒否テスト社' }, { authorization: `Bearer ${aiToken}`, 'x-rock-form-token': validFormToken }],
    ['POST', '/v1/web-to-lead/aw-reject-test', { companyName: '拒否テスト社2' }, { 'x-rock-form-token': aiToken }],
  ] as const) {
    const r = await app.request(`/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 401, `expected 401 for ${method} ${path} in dev mode`);
    const j = await r.json() as any;
    assert.equal(j.code, 'AI_WORKER_TOKEN_NOT_ALLOWED');
  }
  const leadsAfterDev = Number((await db.read((q) => q('select count(*)::int as n from rock.lead where tenant_id = $1', [TENANT]))).rows[0].n);
  assert.equal(leadsAfterDev, leadsBefore, 'Web-to-Lead must NOT create a lead when AI token accompanies valid form token');

  // SSO mode rejection with valid human session cookie + AI token.
  const sess = await runWithTenant(TENANT, () => db.write((q) => createSession(q, {
    tenantId: TENANT, userId: USER.director, authMethod: 'oidc', provider: 'test-idp',
  })));
  applyEnv({ ROCK_AUTH_MODE: 'sso' });
  try {
    const rSso = await app.request('/api/me', {
      method: 'GET',
      headers: { cookie: `rock_session=${sess.token}`, authorization: `Bearer ${aiToken}` },
    });
    assert.equal(rSso.status, 401);
    assert.equal(((await rSso.json()) as any).code, 'AI_WORKER_TOKEN_NOT_ALLOWED');
    const rSsoW2l = await app.request('/api/v1/web-to-lead/aw-reject-test', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rock-form-token': validFormToken, authorization: `Bearer ${aiToken}` },
      body: JSON.stringify({ companyName: 'SSO拒否テスト社' }),
    });
    assert.equal(rSsoW2l.status, 401);
    assert.equal(((await rSsoW2l.json()) as any).code, 'AI_WORKER_TOKEN_NOT_ALLOWED');
  } finally {
    applyEnv({ ROCK_AUTH_MODE: 'dev' });
  }
  const leadsAfterSso = Number((await db.read((q) => q('select count(*)::int as n from rock.lead where tenant_id = $1', [TENANT]))).rows[0].n);
  assert.equal(leadsAfterSso, leadsBefore);

  // Criterion #5: AI worker never appears in app_user, /api/users, /api/admin/users, or user counts.
  const appUserCountAfter = Number((await db.read((q) => q('select count(*)::int as n from rock.app_user where tenant_id = $1', [TENANT]))).rows[0].n);
  assert.equal(appUserCountAfter, appUserCountBefore);
  const appUserHit = await db.read((q) => q('select count(*)::int as n from rock.app_user where id = $1 or name = $2', [workerId, 'AI停滞商談担当']));
  assert.equal(appUserHit.rows[0].n, 0);
  const usersRes = await api(USER.director, 'GET', '/users');
  assert.equal(usersRes.status, 200);
  assert.equal(usersRes.body.some((u: any) => u.id === workerId || u.name === 'AI停滞商談担当'), false);
  const adminUsersRes = await api(USER.director, 'GET', '/admin/users');
  assert.equal(adminUsersRes.status, 200);
  assert.equal(adminUsersRes.body.length, appUserCountBefore);
  assert.equal(adminUsersRes.body.some((u: any) => u.id === workerId || u.name === 'AI停滞商談担当'), false);

  // Valid guard call succeeds and writes audit with actor_id=null, ai_worker_id, token_id, run_id.
  const okRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-stage1-001', action: 'stage1_probe', env: BASE_ENV });
  assert.equal(okRes.ok, true);
  if (!okRes.ok) return;
  const auditRow = (await runWithTenant(TENANT, () => db.app!.read((q) => q(
    `select actor_id, ai_worker_id, token_id, auth_method, run_id, outcome from rock.audit_event
      where tenant_id = $1 and ai_worker_id = $2 and run_id = 'run-stage1-001'`,
    [TENANT, workerId],
  )))).rows[0];
  assert.ok(auditRow);
  assert.equal(auditRow.actor_id, null);
  assert.equal(auditRow.ai_worker_id, workerId);
  assert.equal(auditRow.token_id, tokRes.body.tokenId);
  assert.equal(auditRow.auth_method, 'ai_worker');
  assert.equal(auditRow.outcome, 'success');

  // Audit API filter shows AI worker nicely.
  const auditList = await api(USER.director, 'GET', '/audit?authMethod=ai_worker');
  assert.equal(auditList.status, 200);
  assert.ok(auditList.body.some((r: any) => r.ai_worker_id === workerId && r.ai_worker_name === 'AI停滞商談担当' && r.run_id === 'run-stage1-001'));

  // Scope check: unassigned returns 0 deals; assigned returns EXACTLY open stalled deals matching VISIBLE_DEALS.
  assert.deepEqual(await listAiWorkerScopedDealIds(db, okRes.principal), []);
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [USER.aoki] })).status, 200);
  const scopedIds = await listAiWorkerScopedDealIds(db, okRes.principal);
  const aokiDealsRes = await api(USER.aoki, 'GET', '/deals');
  const expectedStalled = (aokiDealsRes.body as any[])
    .filter((d) => d.owner_id === USER.aoki && d.is_open && d.is_stalled)
    .map((d) => String(d.id))
    .sort();
  assert.deepEqual(scopedIds, expectedStalled);

  // Criterion #3: External AI override ON blocks next request; turning OFF allows again.
  await setExternalAiEnabled(db, { tenantId: TENANT, userId: USER.director, isAdmin: true }, true, { env: BASE_ENV });
  const extDenied = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, env: BASE_ENV });
  assert.equal(extDenied.ok, false);
  if (!extDenied.ok) assert.equal(extDenied.code, 'EXTERNAL_AI_MUST_BE_OFF');
  await setExternalAiEnabled(db, { tenantId: TENANT, userId: USER.director, isAdmin: true }, false, { env: BASE_ENV });

  // Expired synthetic declaration blocks next request.
  const expDecl = await authenticateAndGuardAiWorkerRequest(db, {
    rawToken: aiToken,
    env: { ...BASE_ENV, ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00+09:00' },
  });
  assert.equal(expDecl.ok, false);
  if (!expDecl.ok) assert.equal(expDecl.code, 'SYNTHETIC_DECLARATION_INVALID');

  // Stop-only CLI stops trial (even with SSO broken) and persists across re-registration.
  const stopCliRes = await runAiWorkerStopCli(
    ['--tenant-id', TENANT, '--stop-kind', 'normal', '--reason', 'CLI normal stop test', '--actor-label', 'ops-cli'],
    { ROCK_DB: DB },
  );
  assert.equal(stopCliRes.stopKind, 'normal');
  const afterStop = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, env: BASE_ENV });
  assert.equal(afterStop.ok, false);
  if (!afterStop.ok) assert.equal(afterStop.code, 'AI_WORKER_STOPPED');

  // Revoke & re-register worker -> stopped state and usage counters persist!
  const usageBefore = Number((await runWithTenant(TENANT, () => db.app!.read((q) => q(
    'select coalesce(sum(used_count), 0)::int as n from rock.ai_worker_usage where tenant_id = $1',
    [TENANT],
  )))).rows[0].n);
  assert.ok(usageBefore >= 3);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/revoke')).status, 200);
  const recreated = await api(USER.director, 'POST', '/admin/ai-worker', {
    name: 'AI再登録担当',
    sponsorUserId: USER.director,
    registeredExpiresAt: isoPlusDays(30),
  });
  assert.equal(recreated.status, 201);
  const stateAfterRereg = await api(USER.director, 'GET', '/admin/ai-worker');
  assert.equal(stateAfterRereg.body.control.stopped, true);
  const usageAfter = Number((await runWithTenant(TENANT, () => db.app!.read((q) => q(
    'select coalesce(sum(used_count), 0)::int as n from rock.ai_worker_usage where tenant_id = $1',
    [TENANT],
  )))).rows[0].n);
  assert.equal(usageAfter, usageBefore);

  // Resume normal stop.
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Resume after normal stop' })).status, 200);

  // Criterion #6 + Q8: Incident stop cannot be downgraded, cannot be resumed by same admin, and PO-INC ref works ONCE per feature.
  const incidentRef = `PO-INC-${todayJstCompact()}-01`;
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'incident', reason: 'Simulated incident' })).status, 200);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'normal', reason: 'Downgrade attempt' })).status, 409);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', {
    reason: 'Same admin attempt', incidentRef, ledgerAcknowledged: true,
  })).status, 403);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Missing ledger ack', incidentRef, ledgerAcknowledged: false,
  })).status, 422);
  // First resume on AI worker succeeds.
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Approved incident resume', incidentRef, ledgerAcknowledged: true,
  })).status, 200);
  // Second incident stop + reusing the SAME ref on AI worker fails with 409.
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'incident', reason: 'Second incident' })).status, 200);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Reuse on AI worker', incidentRef, ledgerAcknowledged: true,
  })).status, 409);
  // Same incidentRef CAN be used once on proposal control (ADR-0008 Q8 separate ledger)!
  const dirCtx: Ctx = { tenantId: TENANT, userId: USER.director, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'dev' };
  const admin2Ctx: Ctx = { tenantId: TENANT, userId: USER_ADMIN2, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'dev' };
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: false, stopKind: 'incident', reasonCode: 'INCIDENT_TEST' }));
  await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef, ledgerAcknowledged: true }));
  // Reusing same ref a SECOND time on proposal control fails with 409.
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: false, stopKind: 'incident', reasonCode: 'INCIDENT_TEST' }));
  await assert.rejects(
    async () => { await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef, ledgerAcknowledged: true })); },
    (e: any) => e?.status === 409 && e?.code === 'INCIDENT_REF_ALREADY_USED',
  );
  // Resume proposal control with a fresh ref so subsequent AI worker checks aren't blocked by PROPOSALS_TENANT_DISABLED.
  const proposalRef2 = `PO-INC-${todayJstCompact()}-03`;
  await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef: proposalRef2, ledgerAcknowledged: true }));
  // Resume AI worker with a fresh ref for remaining tests.
  const incidentRef2 = `PO-INC-${todayJstCompact()}-02`;
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Resume with fresh ref', incidentRef: incidentRef2, ledgerAcknowledged: true,
  })).status, 200);

  // Criterion #6: Token reissue, registration expiry shorten, and sponsor deactivation invalidate waiting requests.
  const tok2Res = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 });
  assert.equal(tok2Res.status, 201);
  const tok2 = tok2Res.body.token as string;
  assert.equal((await authenticateAndGuardAiWorkerRequest(db, { rawToken: tok2, env: BASE_ENV })).ok, true);
  // Reissue -> old tok2 rejected immediately.
  const tok3Res = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 });
  const tok3 = tok3Res.body.token as string;
  assert.equal((await authenticateAndGuardAiWorkerRequest(db, { rawToken: tok2, env: BASE_ENV })).ok, false);
  // Shorten registration expiry to <= token expiry -> tok3 auto-revoked immediately!
  const shortExp = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  const patchShort = await api(USER.director, 'PATCH', '/admin/ai-worker', { registeredExpiresAt: shortExp });
  assert.equal(patchShort.status, 200);
  assert.equal(patchShort.body.hasActiveToken, false);
  assert.equal((await authenticateAndGuardAiWorkerRequest(db, { rawToken: tok3, env: BASE_ENV })).ok, false);

  // Sponsor deactivation blocks next request (if both primary & fallback sponsors are inactive).
  const tokSponsorRes = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 1 });
  assert.equal(tokSponsorRes.status, 201);
  const tokSponsor = tokSponsorRes.body.token as string;
  await db.write((q) => q('update rock.app_user set active = false where id = any($1::uuid[])', [[USER.director, USER_ADMIN2]]));
  try {
    const sponsorDead = await authenticateAndGuardAiWorkerRequest(db, { rawToken: tokSponsor, env: BASE_ENV });
    assert.equal(sponsorDead.ok, false);
    if (!sponsorDead.ok) assert.equal(sponsorDead.code, 'SPONSOR_INACTIVE');
  } finally {
    await db.write((q) => q('update rock.app_user set active = true where id = any($1::uuid[])', [[USER.director, USER_ADMIN2]]));
  }

  // Concurrent lock-order test (Order A: stop/revoke commits first while AI request waits -> rejected).
  const tok4Res = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 1 });
  assert.equal(tok4Res.status, 201);
  const tok4 = tok4Res.body.token as string;
  const raceResult = await new Promise<Awaited<ReturnType<typeof authenticateAndGuardAiWorkerRequest>>>((resolve, reject) => {
    void db.write(async (q) => {
      await q('select singleton from rock.ai_worker_control where singleton = true for update');
      const waiting = authenticateAndGuardAiWorkerRequest(db, { rawToken: tok4, env: BASE_ENV }).then(resolve, reject);
      await new Promise((r) => setTimeout(r, 80));
      await q("update rock.ai_worker set token_revoked_at = clock_timestamp() where tenant_id = $1 and status = 'active'", [TENANT]);
      // Commit releases lock so waiting request sees revoked token.
      setTimeout(() => void waiting, 0);
    }).catch(reject);
  });
  assert.equal(raceResult.ok, false);
  if (!raceResult.ok) assert.equal(raceResult.status, 401);

  // Concurrent lock-order test (Order A2: sponsor deactivation commits first while AI request waits -> SPONSOR_INACTIVE).
  const tokRaceSponsorRes = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 1 });
  assert.equal(tokRaceSponsorRes.status, 201);
  const tokRaceSponsor = tokRaceSponsorRes.body.token as string;
  try {
    const sponsorRace = await new Promise<Awaited<ReturnType<typeof authenticateAndGuardAiWorkerRequest>>>((resolve, reject) => {
      void db.write(async (q) => {
        await q('select singleton from rock.ai_worker_control where singleton = true for update');
        const waiting = authenticateAndGuardAiWorkerRequest(db, { rawToken: tokRaceSponsor, env: BASE_ENV }).then(resolve, reject);
        await new Promise((r) => setTimeout(r, 80));
        await q('update rock.app_user set active = false where id = any($1::uuid[])', [[USER.director, USER_ADMIN2]]);
        setTimeout(() => void waiting, 0);
      }).catch(reject);
    });
    assert.equal(sponsorRace.ok, false);
    if (!sponsorRace.ok) assert.equal(sponsorRace.code, 'SPONSOR_INACTIVE');
  } finally {
    await db.write((q) => q('update rock.app_user set active = true where id = any($1::uuid[])', [[USER.director, USER_ADMIN2]]));
  }

  // Concurrent lock-order test (Order B: AI request acquires FOR SHARE lock before stop -> AI completes ok, next request stopped).
  const completionOrder: string[] = [];
  let stopPromise: Promise<{ status: number; body: any }> | undefined;
  const pausedGuardDb = {
    read: db.read,
    write: db.write,
    close: db.close,
    app: {
      read: db.app!.read,
      close: db.app!.close,
      write: async (fn: any) => db.app!.write(async (q) => {
        let triggered = false;
        return fn(async (sql: string, params?: unknown[]) => {
          const res = await q(sql, params);
          if (!triggered && /from rock\.ai_worker_control\b[\s\S]*for share/i.test(sql)) {
            triggered = true;
            // Kick off stop while AI request holds FOR SHARE; stop must wait until AI request commits.
            stopPromise = api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'normal', reason: 'Concurrent order B stop' })
              .then((r) => { completionOrder.push('stop'); return r; });
            await new Promise((r) => setTimeout(r, 80));
          }
          return res;
        });
      }),
    },
  } as any;
  const orderBFirst = await authenticateAndGuardAiWorkerRequest(pausedGuardDb, { rawToken: tokRaceSponsor, runId: 'run-order-b', env: BASE_ENV })
    .then((r) => { completionOrder.push('ai_request'); return r; });
  assert.equal(orderBFirst.ok, true);
  assert.ok(stopPromise);
  const stopOrderBRes = await stopPromise;
  assert.equal(stopOrderBRes.status, 200);
  assert.deepEqual(completionOrder, ['ai_request', 'stop']);
  const orderBNext = await authenticateAndGuardAiWorkerRequest(db, { rawToken: tokRaceSponsor, runId: 'run-order-b-next', env: BASE_ENV });
  assert.equal(orderBNext.ok, false);
  if (!orderBNext.ok) assert.equal(orderBNext.code, 'AI_WORKER_STOPPED');
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Resume after order B test' })).status, 200);

  // Criterion #4: rule apply blocked when ai_worker_control exists and flag is OFF — even from ANOTHER tenant (TENANT_B)!
  await db.write((q) => q(
    `insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1, true, $2) on conflict (tenant_id) do update set enabled = true, updated_by = $2`,
    [TENANT_B, USER_B_ADMIN],
  ));
  applyEnv({ ROCK_AI_WORKER_ENABLED: 'false' });
  try {
    const bCtx: Ctx = { tenantId: TENANT_B, userId: USER_B_ADMIN, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'oidc' };
    await assert.rejects(
      async () => { await runWithTenant(TENANT_B, () => applyProposal(db, bCtx, randomUUID(), { idempotencyKey: 'cross-tenant-block' })); },
      (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_FLAG_OFF',
    );
  } finally {
    applyEnv({ ROCK_AI_WORKER_ENABLED: 'true' });
  }
  // With flag ON but stage='1', rule apply is still blocked (AI_WORKER_TRIAL_STAGE_BLOCKED).
  const bCtx: Ctx = { tenantId: TENANT_B, userId: USER_B_ADMIN, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'oidc' };
  await assert.rejects(
    async () => { await runWithTenant(TENANT_B, () => applyProposal(db, bCtx, randomUUID(), { idempotencyKey: 'stage1-block' })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_STAGE_BLOCKED',
  );

  // Audit write failure fails closed with 503 AUDIT_WRITE_FAILED.
  const tok5Res = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 1 });
  const tok5 = tok5Res.body.token as string;
  const auditBrokenDb = {
    read: db.read,
    close: db.close,
    app: {
      read: db.app!.read,
      close: db.app!.close,
      write: async (fn: any) => db.app!.write(async (q) => fn(async (sql: string, params?: unknown[]) => {
        if (/insert into rock\.audit_event/i.test(sql)) throw new Error('simulated audit outage');
        return q(sql, params);
      })),
    },
    write: db.write,
  } as any;
  const auditFailRes = await authenticateAndGuardAiWorkerRequest(auditBrokenDb, { rawToken: tok5, env: BASE_ENV });
  assert.equal(auditFailRes.ok, false);
  if (!auditFailRes.ok) {
    assert.equal(auditFailRes.status, 503);
    assert.equal(auditFailRes.code, 'AUDIT_WRITE_FAILED');
  }

  // End trial -> irreversible; AI worker refused and rule apply refused even at stage 3.
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/end', { reason: 'Trial finished' })).status, 200);
  const afterEnd = await authenticateAndGuardAiWorkerRequest(db, { rawToken: tok5, env: BASE_ENV });
  assert.equal(afterEnd.ok, false);
  if (!afterEnd.ok) assert.equal(afterEnd.code, 'AI_WORKER_TRIAL_ENDED');
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Cannot resume' })).status, 409);

  // Ensure token format never uses rock_pat_ prefix.
  assert.equal(fakeAiToken().startsWith('rock_pat_'), false);
});

test('ADR-0008 Stage 1: DB without ai_worker_control leaves normal rule apply behavior unchanged', async () => {
  await setup(DB_NO_CONTROL, true);
  const cleanDb = openDb(DB_NO_CONTROL);
  try {
    const status = (await cleanDb.app!.write((q) => q('select has_control from rock.ai_worker_trial_gate_status()'))).rows[0];
    assert.equal(status.has_control, false);
  } finally {
    await cleanDb.close();
  }
});
