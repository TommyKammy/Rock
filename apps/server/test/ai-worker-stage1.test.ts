import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { type Db, openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import type { AiWorkerPrincipal, Ctx } from '../src/access.ts';
import { runAiWorkerInitCli } from '../src/ai-worker-init-cli.ts';
import { runAiWorkerStopCli } from '../src/ai-worker-stop-cli.ts';
import { createApp } from '../src/app.ts';
import { setExternalAiEnabled } from '../src/data-policy.ts';
import { authenticateAndGuardAiWorkerRequest, listAiWorkerScopedDealIds } from '../src/modules/ai-workers.ts';
import { applyProposal, updateControl } from '../src/modules/proposals.ts';
import { createSession } from '../src/request-auth.ts';
import { validateAiWorkerStartupConfig, validateRuntimeConfig } from '../src/runtime-config.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_ai_worker_stage1';
const DB_NO_CONTROL = 'rock_mvp_test_ai_worker_no_ctl';
const DB_OTHER_PROP = 'rock_mvp_test_ai_worker_other_prop';
const TENANT_B = '00000000-0000-4000-8000-000100000099';
const ROLE_B = '00000000-0000-4000-8000-000200000099';
const USER_B_ADMIN = '00000000-0000-4000-8000-000300000099';
const USER_ADMIN2 = '00000000-0000-4000-8000-000300000098';
const SCIM_TOKEN = ['scim', 'test', 'stage1', 'token', 'value', '012345'].join('-');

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
  ROCK_SCIM_TOKENS: JSON.stringify({ [SCIM_TOKEN]: TENANT }),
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

function todayJstCompact(): string {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10).replaceAll('-', '');
}

/** Deterministic lock-wait barrier using pg_locks + pg_stat_activity (handles row-level transactionid waits). */
async function waitForBlockedLock(targetDb: ReturnType<typeof openDb>, relationName: string, timeoutMs = 3000): Promise<void> {
  const shortTable = relationName.includes('.') ? relationName.split('.').pop()! : relationName;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = (await targetDb.read((q) => q(
      `select count(*)::int as n
         from pg_locks l
         join pg_stat_activity a on a.pid = l.pid
        where not l.granted
          and a.datname = current_database()
          and (
            l.relation = to_regclass($1)
            or (l.locktype = 'transactionid' and a.query ilike $2)
          )`,
      [relationName, `%${shortTable}%`],
    ))).rows[0];
    if (Number(row?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for blocked lock on ${relationName}`);
}

/** Helper to run Order B (AI holds FOR SHARE on ai_worker_control first, mutation blocks until released). */
function createPausedGuardDb(baseDb: ReturnType<typeof openDb>) {
  let markLocked!: () => void;
  let releaseGuard!: () => void;
  const locked = new Promise<void>((resolve) => { markLocked = resolve; });
  const gate = new Promise<void>((resolve) => { releaseGuard = resolve; });
  const wrappedDb = {
    read: baseDb.read,
    write: baseDb.write,
    close: baseDb.close,
    app: {
      read: baseDb.app!.read,
      close: baseDb.app!.close,
      write: async (fn: any) => baseDb.app!.write(async (q) => {
        let paused = false;
        return fn(async (sql: string, params?: unknown[]) => {
          const res = await q(sql, params);
          if (!paused && /from rock\.ai_worker_control\b[\s\S]*for share/i.test(sql)) {
            paused = true;
            markLocked();
            await gate;
          }
          return res;
        });
      }),
    },
  } as unknown as Db;
  return { wrappedDb, locked, releaseGuard };
}

/** Inserts a real deal + valid v3 open rule proposal in the given tenant (for rock_app applyProposal tests). */
async function insertRealRuleProposal(
  targetDb: ReturnType<typeof openDb>,
  tenantId: string,
  ownerId: string,
  dealName: string,
): Promise<{ dealId: string; proposalId: string }> {
  const accountId = randomUUID();
  const dealId = randomUUID();
  const proposalId = randomUUID();
  await targetDb.write(async (q) => {
    await q(
      `insert into rock.account (id, tenant_id, name, industry, owner_id)
       values ($1, $2, $3, 'IT', $4)`,
      [accountId, tenantId, `${dealName} 取引先`, ownerId],
    );
    await q(
      `insert into rock.deal (id, tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id)
       values ($1, $2, $3, $4, 'discovery', 500000, current_date + 30, '初期手順', $5)`,
      [dealId, tenantId, accountId, dealName, ownerId],
    );
    await q(
      `insert into rock.ai_change_proposal
         (id, tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values,
          evidence, field_names, generator, origin_kind, human_edited_fields, status, expires_at, created_by)
       values ($1, $2, 'deal', $3, 'deal.update', 1, $4::jsonb, $5::jsonb, $6::jsonb, $7::text[], $8::jsonb,
               'rule', '{}'::text[], 'open', clock_timestamp() + interval '7 days', $9)`,
      [
        proposalId,
        tenantId,
        dealId,
        JSON.stringify({ next_step: '初期手順' }),
        JSON.stringify({ next_step: '提案で更新された手順' }),
        JSON.stringify({ inputSha256: 'a'.repeat(64), inputChars: 12, sourceDealVersion: 1 }),
        ['next_step'],
        JSON.stringify({ ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_v3'] }),
        ownerId,
      ],
    );
  });
  return { dealId, proposalId };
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
  assert.ok(validateAiWorkerStartupConfig(BASE_ENV, 'production').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_TENANT_ID: '' }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_WEBHOOK_EGRESS_ENABLED: undefined }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_WEBHOOK_EGRESS_ENABLED: 'true' }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_EXTERNAL_SYNC_ENABLED: undefined }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_EXTERNAL_SYNC_ENABLED: 'true' }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_SMTP_HOST: 'smtp.example.com' }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_SLACK_BOT_TOKEN: ['x', 'oxb-fake'].join('') }, 'test').length > 0);
  assert.ok(validateAiWorkerStartupConfig({ ...BASE_ENV, ROCK_SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/a/b/c' }, 'test').length > 0);
  assert.deepEqual(validateAiWorkerStartupConfig({ ROCK_AI_WORKER_ENABLED: 'false' }, 'production'), []);
});

test('ADR-0008 Stage 1 [#1-#6 + Q8]: CLIs, 5-table RLS, single-point token rejection, proposal control parity, dual-order concurrency, rock_app apply gate', async () => {
  applyEnv();
  const appDb = db.app!;
  const dirCtx: Ctx = { tenantId: TENANT, userId: USER.director, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'dev' };
  const admin2Ctx: Ctx = { tenantId: TENANT, userId: USER_ADMIN2, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'dev' };
  const bCtx: Ctx = { tenantId: TENANT_B, userId: USER_B_ADMIN, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'oidc' };

  // P2-01: Both init CLI and stop CLI enforce identical target DB guardrails (empty, non-test, G2-local).
  for (const badDb of ['', 'rock_mvp', 'rock_mvp_test_g2_20261225']) {
    await assert.rejects(() => runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: badDb }));
    await assert.rejects(() => runAiWorkerStopCli(
      ['--tenant-id', TENANT, '--actor-id', USER.director, '--reason', 'bad db'],
      { ROCK_DB: badDb },
    ));
  }

  // Initialize singleton trial control row.
  const initRes = await runAiWorkerInitCli(['--tenant-id', TENANT, '--actor-id', USER.director], { ROCK_DB: DB });
  assert.equal(initRes.stage, '1');
  await assert.rejects(() => runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: DB }));

  // Non-admin cannot register AI worker; cross-tenant sponsor is refused.
  assert.equal((await api(USER.aoki, 'POST', '/admin/ai-worker', {
    name: 'AI下書き',
    sponsorUserId: USER.director,
    registeredExpiresAt: isoPlusDays(30),
  })).status, 403);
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
  assert.equal(created.body.version, 1);
  const workerId = created.body.id as string;

  // Cross-tenant assignment refused.
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', {
    salesUserIds: [USER_B_ADMIN],
  })).status, 422);

  // Seed one row in every remaining new table (incident_ref, assignment, usage) so 5-table RLS tests check non-empty tables.
  const seedRef = `PO-INC-${todayJstCompact()}-99`;
  await db.write(async (q) => {
    await q(
      'insert into rock.ai_worker_incident_ref (tenant_id, incident_ref, used_by) values ($1, $2, $3)',
      [TENANT, seedRef, USER.director],
    );
    await q(
      `insert into rock.ai_worker_usage (tenant_id, bucket_kind, bucket_key, used_count)
       values ($1, 'minute', '202601010000', 1)`,
      [TENANT],
    );
  });
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [USER.aoki] })).status, 200);

  // Criterion #2: ALL 5 new tables enforce RLS fail-closed for unset tenant AND TENANT_B.
  const newTables = [
    'rock.ai_worker_incident_ref',
    'rock.ai_worker_control',
    'rock.ai_worker',
    'rock.ai_worker_assignment',
    'rock.ai_worker_usage',
  ] as const;
  for (const tbl of newTables) {
    const unsetN = Number((await appDb.read((q) => q(`select count(*)::int as n from ${tbl}`))).rows[0].n);
    assert.equal(unsetN, 0, `${tbl} must return 0 rows with unset tenant`);
    const otherN = Number((await runWithTenant(TENANT_B, () => appDb.read((q) => q(`select count(*)::int as n from ${tbl}`)))).rows[0].n);
    assert.equal(otherN, 0, `${tbl} must return 0 rows for TENANT_B`);
  }
  // Direct writes rejected by RLS/privileges.
  await assert.rejects(() => appDb.write((q) => q(
    `insert into rock.ai_worker_control (singleton, tenant_id, stage, expires_at) values (true, $1, '1', '2027-01-01T00:00:00+09:00')`,
    [TENANT],
  )));
  await assert.rejects(async () => {
    await runWithTenant(TENANT_B, () => appDb.write((q) => q(
      `insert into rock.ai_worker_assignment (tenant_id, ai_worker_id, sales_user_id, assigned_by) values ($1, $2, $3, $4)`,
      [TENANT_B, workerId, USER_B_ADMIN, USER_B_ADMIN],
    )));
  });
  await assert.rejects(() => appDb.write((q) => q(
    `insert into rock.ai_worker_incident_ref (tenant_id, incident_ref, used_by) values ($1, 'PO-INC-20261229-98', $2)`,
    [TENANT, USER.director],
  )));

  // Issue real AI token (verify prefix directly on the issued token, NOT a dummy value).
  const tokRes = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 });
  assert.equal(tokRes.status, 201);
  const aiToken: string = tokRes.body.token;
  assert.ok(aiToken.startsWith('rock_aw_'));
  assert.equal(aiToken.startsWith('rock_pat_'), false);
  assert.equal('token_hash' in tokRes.body, false);

  // Criterion #1: AI token rejected on ALL 5 entrypoints in BOTH dev and SSO modes (even paired with valid auth / form token).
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
    assert.equal(((await r.json()) as any).code, 'AI_WORKER_TOKEN_NOT_ALLOWED');
  }
  assert.equal(Number((await db.read((q) => q('select count(*)::int as n from rock.lead where tenant_id = $1', [TENANT]))).rows[0].n), leadsBefore);

  const sess = await runWithTenant(TENANT, () => db.write((q) => createSession(q, {
    tenantId: TENANT, userId: USER.director, authMethod: 'oidc', provider: 'test-idp',
  })));
  applyEnv({ ROCK_AUTH_MODE: 'sso' });
  try {
    for (const [method, path, body, headers] of [
      ['GET', '/deals', undefined, { cookie: `rock_session=${sess.token}`, authorization: `Bearer ${aiToken}` }],
      ['GET', '/me', undefined, { cookie: `rock_session=${sess.token}`, authorization: `Bearer ${aiToken}` }],
      ['GET', '/v1/deals', undefined, { cookie: `rock_session=${sess.token}`, authorization: `Bearer ${aiToken}` }],
      ['POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { cookie: `rock_session=${sess.token}`, authorization: `Bearer ${aiToken}` }],
      ['GET', '/scim/v2/Users', undefined, { cookie: `rock_session=${sess.token}`, authorization: `Bearer ${aiToken}` }],
      ['POST', '/v1/web-to-lead/aw-reject-test', { companyName: 'SSO拒否テスト社' }, { cookie: `rock_session=${sess.token}`, 'x-rock-form-token': validFormToken, authorization: `Bearer ${aiToken}` }],
    ] as const) {
      const r = await app.request(`/api${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(r.status, 401, `expected 401 for ${method} ${path} in SSO mode`);
      assert.equal(((await r.json()) as any).code, 'AI_WORKER_TOKEN_NOT_ALLOWED');
    }
  } finally {
    applyEnv({ ROCK_AUTH_MODE: 'dev' });
  }
  assert.equal(Number((await db.read((q) => q('select count(*)::int as n from rock.lead where tenant_id = $1', [TENANT]))).rows[0].n), leadsBefore);

  // Criterion #5: AI worker never appears in app_user, /api/users, /api/admin/users, real SCIM /Users, or notifications.
  assert.equal(Number((await db.read((q) => q('select count(*)::int as n from rock.app_user where tenant_id = $1', [TENANT]))).rows[0].n), appUserCountBefore);
  const usersRes = await api(USER.director, 'GET', '/users');
  assert.equal(usersRes.status, 200);
  assert.equal(usersRes.body.some((u: any) => u.id === workerId || u.name === 'AI停滞商談担当'), false);
  const adminUsersRes = await api(USER.director, 'GET', '/admin/users');
  assert.equal(adminUsersRes.status, 200);
  assert.equal(adminUsersRes.body.length, appUserCountBefore);
  assert.equal(adminUsersRes.body.some((u: any) => u.id === workerId || u.name === 'AI停滞商談担当'), false);
  const scimRes = await app.request('/api/scim/v2/Users', {
    method: 'GET',
    headers: { authorization: `Bearer ${SCIM_TOKEN}` },
  });
  assert.equal(scimRes.status, 200);
  const scimText = await scimRes.text();
  assert.equal(scimText.includes(workerId), false);
  assert.equal(scimText.includes('AI停滞商談担当'), false);
  const notifHits = Number((await db.read((q) => q('select count(*)::int as n from rock.notification where user_id = $1', [workerId]))).rows[0].n);
  assert.equal(notifHits, 0);

  // P1-02 (Q2 Option A): Missing ai_proposal_control row MUST deny AI worker requests!
  const noPropCtl = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-no-prop-ctl', env: BASE_ENV });
  assert.equal(noPropCtl.ok, false);
  if (!noPropCtl.ok) assert.equal(noPropCtl.code, 'PROPOSALS_TENANT_DISABLED');

  // Enable tenant proposal control, then verify env flag OFF also denies.
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: true, reasonCode: 'STAGE1_ENABLE' }));
  const flagOffProp = await authenticateAndGuardAiWorkerRequest(db, {
    rawToken: aiToken,
    runId: 'run-prop-flag-off',
    env: { ...BASE_ENV, ROCK_P0_3_PROPOSALS_ENABLED: 'false' },
  });
  assert.equal(flagOffProp.ok, false);
  if (!flagOffProp.ok) assert.equal(flagOffProp.code, 'PROPOSALS_FEATURE_DISABLED');

  // Now both feature flag & tenant proposal control are enabled -> AI request succeeds!
  const okRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-stage1-001', action: 'stage1_probe', env: BASE_ENV });
  assert.equal(okRes.ok, true);
  if (!okRes.ok) return;
  const auditRow = (await runWithTenant(TENANT, () => appDb.read((q) => q(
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

  const auditList = await api(USER.director, 'GET', '/audit?authMethod=ai_worker');
  assert.equal(auditList.status, 200);
  assert.ok(auditList.body.some((r: any) => r.ai_worker_id === workerId && r.ai_worker_name === 'AI停滞商談担当' && r.run_id === 'run-stage1-001'));

  // Scope check: seed open stalled, open non-stalled, closed stalled, and archived stalled deals for aoki.
  await db.write(async (q) => {
    const acc = (await q('select id from rock.account where tenant_id = $1 and archived_at is null order by id limit 1', [TENANT])).rows[0];
    await q(
      `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at)
       values ($1, $2, '停滞確認用商談', 'discovery', 300000, current_date + 30, '連絡', $3, clock_timestamp() - interval '30 days')`,
      [TENANT, acc.id, USER.aoki],
    );
    await q(
      `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at)
       values ($1, $2, '非停滞商談', 'discovery', 300000, current_date + 30, '連絡', $3, clock_timestamp())`,
      [TENANT, acc.id, USER.aoki],
    );
    await q(
      `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at)
       values ($1, $2, '受注済停滞商談', 'won', 300000, current_date + 30, '連絡', $3, clock_timestamp() - interval '30 days')`,
      [TENANT, acc.id, USER.aoki],
    );
    await q(
      `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at, archived_at)
       values ($1, $2, 'アーカイブ停滞商談', 'discovery', 300000, current_date + 30, '連絡', $3, clock_timestamp() - interval '30 days', clock_timestamp())`,
      [TENANT, acc.id, USER.aoki],
    );
  });
  const scopedIds = await listAiWorkerScopedDealIds(db, okRes.principal);
  assert.ok(scopedIds.length > 0, 'expected at least one open stalled deal for USER.aoki');
  const aokiDealsRes = await api(USER.aoki, 'GET', '/deals');
  const expectedStalled = (aokiDealsRes.body as any[])
    .filter((d) => d.owner_id === USER.aoki && d.is_open && d.is_stalled)
    .map((d) => String(d.id))
    .sort();
  assert.deepEqual(scopedIds, expectedStalled);
  // Clear assignments -> 0 deals.
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [] })).status, 200);
  assert.deepEqual(await listAiWorkerScopedDealIds(db, okRes.principal), []);
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [USER.aoki] })).status, 200);

  // Criterion #3: External AI override ON blocks next request; expired declaration blocks next request.
  await setExternalAiEnabled(db, { tenantId: TENANT, userId: USER.director, isAdmin: true }, true, { env: BASE_ENV });
  const extDenied = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, env: BASE_ENV });
  assert.equal(extDenied.ok, false);
  if (!extDenied.ok) assert.equal(extDenied.code, 'EXTERNAL_AI_MUST_BE_OFF');
  await setExternalAiEnabled(db, { tenantId: TENANT, userId: USER.director, isAdmin: true }, false, { env: BASE_ENV });

  const expDecl = await authenticateAndGuardAiWorkerRequest(db, {
    rawToken: aiToken,
    env: { ...BASE_ENV, ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00+09:00' },
  });
  assert.equal(expDecl.ok, false);
  if (!expDecl.ok) assert.equal(expDecl.code, 'SYNTHETIC_DECLARATION_INVALID');

  // P1-04 (Q3 Option A): Stop-only CLI requires --actor-id, verifies active admin/sponsor, records stopped_by, and preserves 4-eyes on Web resume.
  await assert.rejects(() => runAiWorkerStopCli(['--tenant-id', TENANT, '--stop-kind', 'normal', '--reason', 'no actor'], { ROCK_DB: DB }));
  await assert.rejects(() => runAiWorkerStopCli(['--tenant-id', TENANT, '--actor-id', USER.aoki, '--stop-kind', 'normal', '--reason', 'unauthorized'], { ROCK_DB: DB }));
  await db.write((q) => q('update rock.app_user set active = false where id = $1', [USER_ADMIN2]));
  try {
    await assert.rejects(() => runAiWorkerStopCli(['--tenant-id', TENANT, '--actor-id', USER_ADMIN2, '--stop-kind', 'normal', '--reason', 'inactive'], { ROCK_DB: DB }));
  } finally {
    await db.write((q) => q('update rock.app_user set active = true where id = $1', [USER_ADMIN2]));
  }
  const stopCliRes = await runAiWorkerStopCli(
    ['--tenant-id', TENANT, '--actor-id', USER.director, '--stop-kind', 'incident', '--reason', 'CLI incident stop test'],
    { ROCK_DB: DB },
  );
  assert.equal(stopCliRes.stopKind, 'incident');
  assert.equal(stopCliRes.stoppedBy, USER.director);
  // Same admin (USER.director) CANNOT resume CLI incident stop via Web API!
  const cliIncidentRef = `PO-INC-${todayJstCompact()}-11`;
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', {
    reason: 'Same admin attempt after CLI stop', incidentRef: cliIncidentRef, ledgerAcknowledged: true,
  })).status, 403);
  // Different admin (USER_ADMIN2) CAN resume.
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Admin2 resumes CLI incident stop', incidentRef: cliIncidentRef, ledgerAcknowledged: true,
  })).status, 200);

  // Stop normally via CLI, then verify minute counter & stopped state persist across revoke + re-registration (with fallback sponsor!).
  await runAiWorkerStopCli(
    ['--tenant-id', TENANT, '--actor-id', USER.director, '--stop-kind', 'normal', '--reason', 'CLI normal stop'],
    { ROCK_DB: DB },
  );
  const afterStop = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, env: BASE_ENV });
  assert.equal(afterStop.ok, false);
  if (!afterStop.ok) assert.equal(afterStop.code, 'AI_WORKER_STOPPED');

  const usageBefore = Number((await runWithTenant(TENANT, () => appDb.read((q) => q(
    `select coalesce(sum(used_count), 0)::int as n from rock.ai_worker_usage where tenant_id = $1 and bucket_key <> '202601010000'`,
    [TENANT],
  )))).rows[0].n);
  const auditCountBefore = Number((await runWithTenant(TENANT, () => appDb.read((q) => q(
    `select count(*)::int as n from rock.audit_event where tenant_id = $1 and auth_method = 'ai_worker'`,
    [TENANT],
  )))).rows[0].n);
  assert.equal(usageBefore, auditCountBefore, 'minute counter must match authenticated AI audit rows exactly');

  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/revoke')).status, 200);
  const recreated = await api(USER.director, 'POST', '/admin/ai-worker', {
    name: 'AI再登録担当',
    sponsorUserId: USER.director,
    fallbackSponsorUserId: USER_ADMIN2,
    registeredExpiresAt: isoPlusDays(30),
  });
  assert.equal(recreated.status, 201);
  assert.equal(recreated.body.fallbackSponsorUserId, USER_ADMIN2);
  const stateAfterRereg = await api(USER.director, 'GET', '/admin/ai-worker');
  assert.equal(stateAfterRereg.body.control.stopped, true);
  const usageAfter = Number((await runWithTenant(TENANT, () => appDb.read((q) => q(
    `select coalesce(sum(used_count), 0)::int as n from rock.ai_worker_usage where tenant_id = $1 and bucket_key <> '202601010000'`,
    [TENANT],
  )))).rows[0].n);
  assert.equal(usageAfter, usageBefore);

  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Resume after normal stop' })).status, 200);

  // Criterion #6 + Q8: incident stop cannot downgrade; PO-INC ref works ONCE per feature.
  const incidentRef = `PO-INC-${todayJstCompact()}-01`;
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'incident', reason: 'Simulated incident' })).status, 200);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'normal', reason: 'Downgrade attempt' })).status, 409);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', {
    reason: 'Same admin attempt', incidentRef, ledgerAcknowledged: true,
  })).status, 403);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Missing ledger ack', incidentRef, ledgerAcknowledged: false,
  })).status, 422);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Approved incident resume', incidentRef, ledgerAcknowledged: true,
  })).status, 200);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'incident', reason: 'Second incident' })).status, 200);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Reuse on AI worker', incidentRef, ledgerAcknowledged: true,
  })).status, 409);
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: false, stopKind: 'incident', reasonCode: 'INCIDENT_TEST' }));
  await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef, ledgerAcknowledged: true }));
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: false, stopKind: 'incident', reasonCode: 'INCIDENT_TEST' }));
  await assert.rejects(
    async () => { await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef, ledgerAcknowledged: true })); },
    (e: any) => e?.status === 409 && e?.code === 'INCIDENT_REF_ALREADY_USED',
  );
  // Re-enable proposal control + resume AI worker for concurrency tests.
  await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef: `PO-INC-${todayJstCompact()}-03`, ledgerAcknowledged: true }));
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Resume with fresh ref', incidentRef: `PO-INC-${todayJstCompact()}-02`, ledgerAcknowledged: true,
  })).status, 200);

  // Dual-order concurrency (P1-01 + P2-05) with deterministic pg_locks wait:
  // 1) Sponsor change A (director) -> B (USER_ADMIN2)
  const tokRaceRes = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 });
  assert.equal(tokRaceRes.status, 201);
  let activeTok = tokRaceRes.body.token as string;

  // 1-A: Sponsor change commits first while AI waits -> waiting AI request gets 409 AI_WORKER_REGISTRATION_CHANGED;
  // new request with SAME token succeeds with activeSponsorUserId = USER_ADMIN2.
  const spOrderA = await new Promise<Awaited<ReturnType<typeof authenticateAndGuardAiWorkerRequest>>>((resolve, reject) => {
    void db.write(async (q) => {
      await q('select singleton from rock.ai_worker_control where singleton = true for update');
      const waiting = authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-sp-a', env: BASE_ENV }).then(resolve, reject);
      await waitForBlockedLock(db, 'rock.ai_worker_control');
      await q(
        `update rock.ai_worker set sponsor_user_id = $2, version = version + 1, updated_at = clock_timestamp()
          where tenant_id = $1 and status = 'active'`,
        [TENANT, USER_ADMIN2],
      );
      setTimeout(() => void waiting, 0);
    }).catch(reject);
  });
  assert.equal(spOrderA.ok, false);
  if (!spOrderA.ok) assert.equal(spOrderA.code, 'AI_WORKER_REGISTRATION_CHANGED');
  const spAfterA = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-sp-a-after', env: BASE_ENV });
  assert.equal(spAfterA.ok, true);
  if (spAfterA.ok) assert.equal(spAfterA.principal.activeSponsorUserId, USER_ADMIN2);

  // 1-B: AI holds FOR SHARE first while PATCH sponsor change (USER_ADMIN2 -> USER.director) waits.
  {
    const { wrappedDb, locked, releaseGuard } = createPausedGuardDb(db);
    const aiProm = authenticateAndGuardAiWorkerRequest(wrappedDb, { rawToken: activeTok, runId: 'run-sp-b', env: BASE_ENV });
    await locked;
    const patchProm = api(USER.director, 'PATCH', '/admin/ai-worker', { sponsorUserId: USER.director });
    await waitForBlockedLock(db, 'rock.ai_worker_control');
    releaseGuard();
    const [aiR, patchR] = await Promise.all([aiProm, patchProm]);
    assert.equal(aiR.ok, true);
    if (aiR.ok) assert.equal(aiR.principal.activeSponsorUserId, USER_ADMIN2);
    assert.equal(patchR.status, 200);
    const nextR = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-sp-b-next', env: BASE_ENV });
    assert.equal(nextR.ok, true);
    if (nextR.ok) assert.equal(nextR.principal.activeSponsorUserId, USER.director);
  }

  // 2) Token reissue (Order A & Order B)
  // 2-A
  let issuedNewTok = '';
  const reissueOrderA = await new Promise<Awaited<ReturnType<typeof authenticateAndGuardAiWorkerRequest>>>((resolve, reject) => {
    void db.write(async (q) => {
      await q('select singleton from rock.ai_worker_control where singleton = true for update');
      const waiting = authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-reissue-a', env: BASE_ENV }).then(resolve, reject);
      await waitForBlockedLock(db, 'rock.ai_worker_control');
      // Rotate token hash directly in locked tx (same as POST /token).
      issuedNewTok = ['rock', 'aw', 'RotatedTokenA012345678901234567890123456'].join('_');
      const crypto = await import('node:crypto');
      const newHash = crypto.createHash('sha256').update(issuedNewTok).digest('hex');
      await q(
        `update rock.ai_worker set token_id = $2::uuid, token_hash = $3, token_revoked_at = null, updated_at = clock_timestamp()
          where tenant_id = $1 and status = 'active'`,
        [TENANT, randomUUID(), newHash],
      );
      setTimeout(() => void waiting, 0);
    }).catch(reject);
  });
  assert.equal(reissueOrderA.ok, false);
  if (!reissueOrderA.ok) assert.equal(reissueOrderA.status, 401);
  activeTok = issuedNewTok;

  // 2-B: AI holds FOR SHARE first while POST /token reissue waits.
  {
    const { wrappedDb, locked, releaseGuard } = createPausedGuardDb(db);
    const aiProm = authenticateAndGuardAiWorkerRequest(wrappedDb, { rawToken: activeTok, runId: 'run-reissue-b', env: BASE_ENV });
    await locked;
    const reissueProm = api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 });
    await waitForBlockedLock(db, 'rock.ai_worker_control');
    releaseGuard();
    const [aiR, reissueR] = await Promise.all([aiProm, reissueProm]);
    assert.equal(aiR.ok, true);
    assert.equal(reissueR.status, 201);
    assert.equal((await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, env: BASE_ENV })).ok, false);
    activeTok = reissueR.body.token as string;
  }

  // 3) Registration expiry shorten (auto-revoking token) (Order A & Order B)
  // 3-A: shorten commits first while AI waits -> waiting AI rejected (401).
  const shortA = await new Promise<Awaited<ReturnType<typeof authenticateAndGuardAiWorkerRequest>>>((resolve, reject) => {
    void db.write(async (q) => {
      await q('select singleton from rock.ai_worker_control where singleton = true for update');
      const waiting = authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-shorten-a', env: BASE_ENV }).then(resolve, reject);
      await waitForBlockedLock(db, 'rock.ai_worker_control');
      await q(
        `update rock.ai_worker
            set registered_expires_at = clock_timestamp() + interval '5 days',
                token_revoked_at = clock_timestamp(),
                version = version + 1
          where tenant_id = $1 and status = 'active'`,
        [TENANT],
      );
      setTimeout(() => void waiting, 0);
    }).catch(reject);
  });
  assert.equal(shortA.ok, false);
  if (!shortA.ok) assert.equal(shortA.status, 401);

  // 3-B: AI holds FOR SHARE first while PATCH shorten waits -> AI succeeds, next request rejected (401).
  const tokShortB = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 4 });
  assert.equal(tokShortB.status, 201);
  activeTok = tokShortB.body.token as string;
  {
    const { wrappedDb, locked, releaseGuard } = createPausedGuardDb(db);
    const aiProm = authenticateAndGuardAiWorkerRequest(wrappedDb, { rawToken: activeTok, runId: 'run-shorten-b', env: BASE_ENV });
    await locked;
    const patchProm = api(USER.director, 'PATCH', '/admin/ai-worker', { registeredExpiresAt: isoPlusDays(2) });
    await waitForBlockedLock(db, 'rock.ai_worker_control');
    releaseGuard();
    const [aiR, patchR] = await Promise.all([aiProm, patchProm]);
    assert.equal(aiR.ok, true);
    assert.equal(patchR.status, 200);
    assert.equal(patchR.body.hasActiveToken, false);
    assert.equal((await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, env: BASE_ENV })).ok, false);
  }

  // 4) Normal stop (Order A & Order B)
  const tokStopRes = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 1 });
  assert.equal(tokStopRes.status, 201);
  activeTok = tokStopRes.body.token as string;
  // 4-A
  const stopOrderA = await new Promise<Awaited<ReturnType<typeof authenticateAndGuardAiWorkerRequest>>>((resolve, reject) => {
    void db.write(async (q) => {
      await q('select singleton from rock.ai_worker_control where singleton = true for update');
      const waiting = authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-stop-a', env: BASE_ENV }).then(resolve, reject);
      await waitForBlockedLock(db, 'rock.ai_worker_control');
      await q(
        `update rock.ai_worker_control set stopped = true, stop_kind = 'normal', stopped_at = clock_timestamp(), stopped_by = $2
          where singleton = true and tenant_id = $1`,
        [TENANT, USER.director],
      );
      setTimeout(() => void waiting, 0);
    }).catch(reject);
  });
  assert.equal(stopOrderA.ok, false);
  if (!stopOrderA.ok) assert.equal(stopOrderA.code, 'AI_WORKER_STOPPED');
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Resume for stop order B' })).status, 200);
  // 4-B
  {
    const { wrappedDb, locked, releaseGuard } = createPausedGuardDb(db);
    const aiProm = authenticateAndGuardAiWorkerRequest(wrappedDb, { rawToken: activeTok, runId: 'run-stop-b', env: BASE_ENV });
    await locked;
    const stopProm = api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'normal', reason: 'Concurrent order B stop' });
    await waitForBlockedLock(db, 'rock.ai_worker_control');
    releaseGuard();
    const [aiR, stopR] = await Promise.all([aiProm, stopProm]);
    assert.equal(aiR.ok, true);
    assert.equal(stopR.status, 200);
    const nextR = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, env: BASE_ENV });
    assert.equal(nextR.ok, false);
    if (!nextR.ok) assert.equal(nextR.code, 'AI_WORKER_STOPPED');
    assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Resume after order B' })).status, 200);
  }

  // Sponsor + fallback deactivation (both configured on active worker!).
  await db.write((q) => q('update rock.app_user set active = false where id = any($1::uuid[])', [[USER.director, USER_ADMIN2]]));
  try {
    const sponsorDead = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, env: BASE_ENV });
    assert.equal(sponsorDead.ok, false);
    if (!sponsorDead.ok) assert.equal(sponsorDead.code, 'SPONSOR_INACTIVE');
  } finally {
    await db.write((q) => q('update rock.app_user set active = true where id = any($1::uuid[])', [[USER.director, USER_ADMIN2]]));
  }

  // P2-06: Audit write failure fails closed with 503 AUDIT_WRITE_FAILED on BOTH success & denied paths and rolls back minute counter!
  const usagePreAuditFail = Number((await runWithTenant(TENANT, () => appDb.read((q) => q(
    `select coalesce(sum(used_count), 0)::int as n from rock.ai_worker_usage where tenant_id = $1 and bucket_key <> '202601010000'`,
    [TENANT],
  )))).rows[0].n);
  const auditBrokenDb = {
    read: db.read,
    write: db.write,
    close: db.close,
    app: {
      read: appDb.read,
      close: appDb.close,
      write: async (fn: any) => appDb.write(async (q) => fn(async (sql: string, params?: unknown[]) => {
        if (/insert into rock\.audit_event/i.test(sql)) throw new Error('simulated audit outage');
        return q(sql, params);
      })),
    },
  } as unknown as Db;
  const auditFailSuccess = await authenticateAndGuardAiWorkerRequest(auditBrokenDb, { rawToken: activeTok, env: BASE_ENV });
  assert.equal(auditFailSuccess.ok, false);
  if (!auditFailSuccess.ok) { assert.equal(auditFailSuccess.status, 503); assert.equal(auditFailSuccess.code, 'AUDIT_WRITE_FAILED'); }
  const auditFailDenied = await authenticateAndGuardAiWorkerRequest(auditBrokenDb, {
    rawToken: activeTok,
    env: { ...BASE_ENV, ROCK_AI_WORKER_ENABLED: 'false' },
  });
  assert.equal(auditFailDenied.ok, false);
  if (!auditFailDenied.ok) { assert.equal(auditFailDenied.status, 503); assert.equal(auditFailDenied.code, 'AUDIT_WRITE_FAILED'); }
  const usagePostAuditFail = Number((await runWithTenant(TENANT, () => appDb.read((q) => q(
    `select coalesce(sum(used_count), 0)::int as n from rock.ai_worker_usage where tenant_id = $1 and bucket_key <> '202601010000'`,
    [TENANT],
  )))).rows[0].n);
  assert.equal(usagePostAuditFail, usagePreAuditFail, 'rolled-back audit failure must not increment minute counter');

  // P2-04: Retryable PG lock/deadlock error returns AI_WORKER_RETRY_REQUIRED (distinct from AUDIT_WRITE_FAILED).
  const deadlockDb = {
    read: db.read,
    write: db.write,
    close: db.close,
    app: {
      read: appDb.read,
      close: appDb.close,
      write: async () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); },
    },
  } as unknown as Db;
  const dlRes = await authenticateAndGuardAiWorkerRequest(deadlockDb, { rawToken: activeTok, env: BASE_ENV });
  assert.equal(dlRes.ok, false);
  if (!dlRes.ok) { assert.equal(dlRes.status, 503); assert.equal(dlRes.code, 'AI_WORKER_RETRY_REQUIRED'); }

  // Criterion #4 + P1-03 + P2-06: Real rule proposal apply via rock_app (db.app!) across TENANT_B!
  const gateUnset = (await appDb.write((q) => q('select has_control from rock.ai_worker_trial_gate_status()'))).rows[0];
  assert.equal(gateUnset.has_control, true);
  const gateOther = (await runWithTenant(TENANT_B, () => appDb.write((q) => q('select has_control from rock.ai_worker_trial_gate_status()')))).rows[0];
  assert.equal(gateOther.has_control, true);

  await db.write((q) => q(
    `insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1, true, $2)
     on conflict (tenant_id) do update set enabled = true, updated_by = $2`,
    [TENANT_B, USER_B_ADMIN],
  ));
  const { dealId: bDealId, proposalId: bPropId } = await insertRealRuleProposal(db, TENANT_B, USER_B_ADMIN, '他テナント適用試験');
  const bKey = 'cross-tenant-rock-app-key';

  applyEnv({ ROCK_AI_WORKER_ENABLED: 'false' });
  try {
    await assert.rejects(
      async () => { await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey })); },
      (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_FLAG_OFF',
    );
  } finally {
    applyEnv({ ROCK_AI_WORKER_ENABLED: 'true' });
  }
  await assert.rejects(
    async () => { await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_STAGE_BLOCKED',
  );
  // Proposal must still be open and deal unchanged.
  assert.equal((await db.read((q) => q('select status from rock.ai_change_proposal where id = $1', [bPropId]))).rows[0].status, 'open');
  assert.equal((await db.read((q) => q('select next_step from rock.deal where id = $1', [bDealId]))).rows[0].next_step, '初期手順');

  // P1-03: stage='3', expiry passes AFTER dealForUpdate lock -> post-lock clock check rejects with AI_WORKER_TRIAL_EXPIRED!
  await db.write((q) => q(
    `update rock.ai_worker_control set stage = '3', expires_at = clock_timestamp() + interval '200 milliseconds' where singleton = true`,
  ));
  const slowAfterDealLockDb = {
    read: appDb.read,
    close: appDb.close,
    write: async (fn: any) => appDb.write(async (q) => fn(async (sql: string, params?: unknown[]) => {
      const res = await q(sql, params);
      if (/from rock\.deal\b[\s\S]*for update/i.test(sql)) {
        await new Promise((r) => setTimeout(r, 280));
      }
      return res;
    })),
  } as unknown as Db;
  await assert.rejects(
    async () => { await runWithTenant(TENANT_B, () => applyProposal(slowAfterDealLockDb, bCtx, bPropId, { idempotencyKey: bKey })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_EXPIRED',
  );

  // Restore future expiry at stage='3' -> real apply via db.app succeeds!
  await db.write((q) => q(
    `update rock.ai_worker_control set stage = '3', expires_at = '2027-03-31T23:59:59+09:00' where singleton = true`,
  ));
  const applied = await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey }));
  assert.equal(applied.ok, true);
  assert.equal((await db.read((q) => q('select next_step from rock.deal where id = $1', [bDealId]))).rows[0].next_step, '提案で更新された手順');

  // End trial -> irreversible; AI worker refused AND idempotent replay at stage='3' refused with AI_WORKER_TRIAL_ENDED!
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/end', { reason: 'Trial finished' })).status, 200);
  const afterEnd = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, env: BASE_ENV });
  assert.equal(afterEnd.ok, false);
  if (!afterEnd.ok) assert.equal(afterEnd.code, 'AI_WORKER_TRIAL_ENDED');
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Cannot resume' })).status, 409);
  await assert.rejects(
    async () => { await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_ENDED',
  );
});

test('ADR-0008 Stage 1 [P2-02]: init CLI refuses DB with existing proposal in another tenant', async () => {
  await setup(DB_OTHER_PROP, true);
  const otherDb = openDb(DB_OTHER_PROP);
  try {
    await otherDb.write(async (q) => {
      await q('insert into rock.tenant (id, name) values ($1, $2)', [TENANT_B, '別テナント']);
      await q('insert into rock.sales_role (id, tenant_id, parent_id, name, is_admin, sort) values ($1, $2, null, $3, true, 1)', [ROLE_B, TENANT_B, '管理者']);
      await q(
        `insert into rock.app_user (id, tenant_id, role_id, name, email, title, active, sort)
         values ($1, $2, $3, '別テナント管理者', 'b-admin@other.example', '部長', true, 1)`,
        [USER_B_ADMIN, TENANT_B, ROLE_B],
      );
    });
    await insertRealRuleProposal(otherDb, TENANT_B, USER_B_ADMIN, '既存提案');
    await assert.rejects(
      () => runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: DB_OTHER_PROP }),
      /すでに提案の記録がある/,
    );
  } finally {
    await otherDb.close();
  }
});

test('ADR-0008 Stage 1: DB without ai_worker_control allows normal rule apply via rock_app unchanged', async () => {
  await setup(DB_NO_CONTROL, true);
  const cleanDb = openDb(DB_NO_CONTROL);
  try {
    const status = (await cleanDb.app!.write((q) => q('select has_control from rock.ai_worker_trial_gate_status()'))).rows[0];
    assert.equal(status.has_control, false);
    const dirCtx: Ctx = { tenantId: TENANT, userId: USER.director, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'oidc' };
    await cleanDb.write((q) => q(
      `insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1, true, $2)
       on conflict (tenant_id) do update set enabled = true, updated_by = $2`,
      [TENANT, USER.director],
    ));
    const { dealId, proposalId } = await insertRealRuleProposal(cleanDb, TENANT, USER.director, '通常DB適用');
    const res = await runWithTenant(TENANT, () => applyProposal(cleanDb.app!, dirCtx, proposalId, { idempotencyKey: 'no-ctl-apply' }));
    assert.equal(res.ok, true);
    assert.equal((await cleanDb.read((q) => q('select next_step from rock.deal where id = $1', [dealId]))).rows[0].next_step, '提案で更新された手順');
  } finally {
    await cleanDb.close();
  }
});
