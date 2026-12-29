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
const USER_ADMIN3 = '00000000-0000-4000-8000-000300000097';
const USER_HEX_SPONSOR = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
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
    const repRoleId = (await q('select id from rock.sales_role where tenant_id = $1 and not is_admin order by sort desc limit 1', [TENANT])).rows[0].id as string;
    await q(
      `insert into rock.app_user (id, tenant_id, role_id, name, email, title, active, sort)
       values ($1, $2, '00000000-0000-4000-8000-000200000001', '管理者B', 'admin2@rock.example', '部長', true, 99)`,
      [USER_ADMIN2, TENANT],
    );
    await q(
      `insert into rock.app_user (id, tenant_id, role_id, name, email, title, active, sort)
       values ($1, $2, '00000000-0000-4000-8000-000200000001', '管理者C', 'admin3@rock.example', '部長', true, 100)`,
      [USER_ADMIN3, TENANT],
    );
    await q(
      `insert into rock.app_user (id, tenant_id, role_id, name, email, title, active, sort)
       values ($1, $2, $3, '英字UUID責任者', 'hex-sponsor@rock.example', '営業', true, 101)`,
      [USER_HEX_SPONSOR, TENANT, repRoleId],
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

async function apiWith(targetApp: ReturnType<typeof createApp>, user: string, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const res = await targetApp.request(`/api${path}`, {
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
const api = (user: string, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) =>
  apiWith(app, user, method, path, body, extraHeaders);

function isoPlusDays(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function todayJstCompact(): string {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10).replaceAll('-', '');
}

/** Deterministic exact waiter->holder PID barrier using pg_blocking_pids() (R2-02 / P2-01). */
async function waitForBlockedByPid(
  targetDb: ReturnType<typeof openDb>,
  holderPid: number,
  waiterPid?: number,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = (await targetDb.read((q) => waiterPid
      ? q(
          `select count(*)::int as n
             from pg_stat_activity a
            where a.datname = current_database()
              and a.pid = $2::int
              and $1::int = any(pg_blocking_pids(a.pid))`,
          [holderPid, waiterPid],
        )
      : q(
          `select count(*)::int as n
             from pg_stat_activity a
            where a.datname = current_database()
              and $1::int = any(pg_blocking_pids(a.pid))`,
          [holderPid],
        ))).rows[0];
    if (Number(row?.n ?? 0) > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for ${waiterPid ? `waiter PID ${waiterPid}` : 'a session'} blocked by holder PID ${holderPid}`);
}

/** Captures the actual pg_backend_pid() of a waiter DB/app transaction on its first query. */
function createPidCapturingDb(baseDb: ReturnType<typeof openDb>) {
  let resolved = false;
  let resolvePid!: (pid: number) => void;
  const pidPromise = new Promise<number>((r) => { resolvePid = r; });
  const wrapWrite = (origWrite: Db['write']): Db['write'] => async (fn: any) => origWrite(async (q) => {
    if (!resolved) {
      resolved = true;
      resolvePid(Number((await q('select pg_backend_pid() as pid')).rows[0].pid));
    }
    return fn(q);
  });
  const wrappedDb = {
    read: baseDb.read,
    close: baseDb.close,
    write: wrapWrite(baseDb.write),
    app: baseDb.app ? {
      read: baseDb.app.read,
      close: baseDb.app.close,
      write: wrapWrite(baseDb.app.write),
    } : undefined,
  } as unknown as Db;
  return { wrappedDb, pidPromise, pausedApp: createApp(wrappedDb) };
}

/** Pause helper for AI guard (Order B) or real HTTP mutations (Order A), exposing holder PID cleanly. */
function createPausedGuardDb(baseDb: ReturnType<typeof openDb>, matchSql = /from rock\.ai_worker_control\b[\s\S]*for (?:share|update)/i) {
  let holderPid = 0;
  let markLocked!: (pid: number) => void;
  let release!: () => void;
  const locked = new Promise<number>((resolve) => { markLocked = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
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
          if (!paused && matchSql.test(sql)) {
            paused = true;
            holderPid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
            markLocked(holderPid);
            await gate;
          }
          return res;
        });
      }),
    },
  } as unknown as Db;
  return { wrappedDb, locked, release, getPid: () => holderPid };
}

function createPausedMutationApp(baseDb: ReturnType<typeof openDb>, matchSql: RegExp) {
  let holderPid = 0;
  let markLocked!: (pid: number) => void;
  let release!: () => void;
  const locked = new Promise<number>((resolve) => { markLocked = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const wrapWrite = (origWrite: Db['write']): Db['write'] => async (fn: any) => origWrite(async (q) => {
    let paused = false;
    return fn(async (sql: string, params?: unknown[]) => {
      const res = await q(sql, params);
      if (!paused && matchSql.test(sql)) {
        paused = true;
        holderPid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
        markLocked(holderPid);
        await gate;
      }
      return res;
    });
  });
  const wrappedDb = {
    read: baseDb.read,
    close: baseDb.close,
    write: wrapWrite(baseDb.write),
    app: baseDb.app ? {
      read: baseDb.app.read,
      close: baseDb.app.close,
      write: wrapWrite(baseDb.app.write),
    } : undefined,
  } as unknown as Db;
  return { pausedApp: createApp(wrappedDb), locked, release, getPid: () => holderPid };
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

test('ADR-0008 Stage 1 [#1-#6 + Q8 + R1/R2]: CLIs, 5-table RLS, single-point token rejection, full dual-order concurrency, rock_app apply gate', async () => {
  applyEnv();
  const appDb = db.app!;
  const dirCtx: Ctx = { tenantId: TENANT, userId: USER.director, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'dev' };
  const admin2Ctx: Ctx = { tenantId: TENANT, userId: USER_ADMIN2, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'dev' };
  const bCtx: Ctx = { tenantId: TENANT_B, userId: USER_B_ADMIN, isAdmin: true, roles: ['rep', 'manager', 'admin'], authMethod: 'oidc' };

  const countMinuteUsage = async () => Number((await runWithTenant(TENANT, () => appDb.read((q) => q(
    `select coalesce(sum(used_count), 0)::int as n from rock.ai_worker_usage where tenant_id = $1 and bucket_key <> '202601010000'`,
    [TENANT],
  )))).rows[0].n);
  const countRunAudit = async (runId: string, expectedOutcome?: 'success' | 'denied') => {
    const rows = (await runWithTenant(TENANT, () => appDb.read((q) => q(
      `select outcome from rock.audit_event where tenant_id = $1 and auth_method = 'ai_worker' and run_id = $2`,
      [TENANT, runId],
    )))).rows as { outcome: string }[];
    if (expectedOutcome !== undefined) {
      const wrong = rows.filter((r) => r.outcome !== expectedOutcome);
      assert.equal(wrong.length, 0, `run_id ${runId} had unexpected audit outcomes: ${JSON.stringify(wrong)}`);
    }
    return rows.length;
  };
  const bizEventTotals = async () => {
    const r = (await db.read((q) => q(
      `select (select count(*)::int from rock.deal_event where tenant_id = $1) as de,
              (select count(*)::int from rock.outbox_event where tenant_id = $1 and event_type <> 'user.updated') as oe`,
      [TENANT],
    ))).rows[0];
    return { dealEvents: Number(r.de), outboxEvents: Number(r.oe) };
  };

  // P2-01: Both init CLI and stop CLI enforce identical target DB guardrails.
  for (const badDb of ['', 'rock_mvp', 'rock_mvp_test_g2_20261225']) {
    await assert.rejects(() => runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: badDb }));
    await assert.rejects(() => runAiWorkerStopCli(
      ['--tenant-id', TENANT, '--actor-id', USER.director, '--reason', 'bad db'],
      { ROCK_DB: badDb },
    ));
  }

  const initRes = await runAiWorkerInitCli(['--tenant-id', TENANT, '--actor-id', USER.director], { ROCK_DB: DB });
  assert.equal(initRes.stage, '1');
  await assert.rejects(() => runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: DB }));

  assert.equal((await api(USER.aoki, 'POST', '/admin/ai-worker', {
    name: 'AI下書き', sponsorUserId: USER.director, registeredExpiresAt: isoPlusDays(30),
  })).status, 403);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker', {
    name: 'AI下書き', sponsorUserId: USER_B_ADMIN, registeredExpiresAt: isoPlusDays(30),
  })).status, 422);

  const appUserCountBefore = Number((await db.read((q) => q('select count(*)::int as n from rock.app_user where tenant_id = $1', [TENANT]))).rows[0].n);

  const created = await api(USER.director, 'POST', '/admin/ai-worker', {
    name: 'AI停滞商談担当',
    sponsorUserId: USER.director,
    fallbackSponsorUserId: USER_ADMIN2,
    registeredExpiresAt: isoPlusDays(60),
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.version, 1);
  const workerId = created.body.id as string;

  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [USER_B_ADMIN] })).status, 422);

  // Seed one row in every remaining new table for non-empty 5-table RLS tests.
  await db.write(async (q) => {
    await q(
      'insert into rock.ai_worker_incident_ref (tenant_id, incident_ref, used_by) values ($1, $2, $3)',
      [TENANT, `PO-INC-${todayJstCompact()}-99`, USER.director],
    );
    await q(
      `insert into rock.ai_worker_usage (tenant_id, bucket_kind, bucket_key, used_count)
       values ($1, 'minute', '202601010000', 1)`,
      [TENANT],
    );
  });
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [USER.aoki] })).status, 200);

  // Criterion #2: ALL 5 new tables fail-closed on SELECT AND reject writes when tenant unset or TENANT_B.
  const newTables = [
    'rock.ai_worker_incident_ref',
    'rock.ai_worker_control',
    'rock.ai_worker',
    'rock.ai_worker_assignment',
    'rock.ai_worker_usage',
  ] as const;
  for (const tbl of newTables) {
    assert.equal(Number((await appDb.read((q) => q(`select count(*)::int as n from ${tbl}`))).rows[0].n), 0, `${tbl} unset SELECT`);
    assert.equal(Number((await runWithTenant(TENANT_B, () => appDb.read((q) => q(`select count(*)::int as n from ${tbl}`)))).rows[0].n), 0, `${tbl} TENANT_B SELECT`);
  }
  const writeRejects: Array<() => Promise<unknown>> = [
    () => appDb.write((q) => q(`insert into rock.ai_worker_control (singleton, tenant_id, stage, expires_at) values (true, $1, '1', '2027-01-01T00:00:00+09:00')`, [TENANT])),
    () => appDb.write((q) => q(`insert into rock.ai_worker_incident_ref (tenant_id, incident_ref, used_by) values ($1, 'PO-INC-20261229-98', $2)`, [TENANT, USER.director])),
    () => appDb.write((q) => q(`insert into rock.ai_worker (tenant_id, name, sponsor_user_id, registered_expires_at, created_by) values ($1, 'x', $2, clock_timestamp() + interval '1 day', $2)`, [TENANT, USER.director])),
    () => appDb.write((q) => q(`insert into rock.ai_worker_assignment (tenant_id, ai_worker_id, sales_user_id, assigned_by) values ($1, $2, $3, $3)`, [TENANT, workerId, USER.aoki])),
    () => appDb.write((q) => q(`insert into rock.ai_worker_usage (tenant_id, bucket_kind, bucket_key, used_count) values ($1, 'minute', '202601010001', 1)`, [TENANT])),
    async () => runWithTenant(TENANT_B, () => appDb.write((q) => q(`insert into rock.ai_worker_assignment (tenant_id, ai_worker_id, sales_user_id, assigned_by) values ($1, $2, $3, $3)`, [TENANT_B, workerId, USER_B_ADMIN]))),
    async () => runWithTenant(TENANT_B, () => appDb.write((q) => q(`insert into rock.ai_worker (tenant_id, name, sponsor_user_id, registered_expires_at, created_by) values ($1, 'x', $2, clock_timestamp() + interval '1 day', $2)`, [TENANT_B, USER.director]))),
    async () => runWithTenant(TENANT_B, () => appDb.write((q) => q(`insert into rock.ai_worker_usage (tenant_id, bucket_kind, bucket_key, used_count) values ($1, 'minute', '202601010002', 1)`, [TENANT]))),
    async () => runWithTenant(TENANT_B, () => appDb.write((q) => q(`insert into rock.ai_worker_incident_ref (tenant_id, incident_ref, used_by) values ($1, 'PO-INC-20261229-97', $2)`, [TENANT, USER.director]))),
  ];
  for (const fn of writeRejects) {
    await assert.rejects(fn);
  }
  // Cross-tenant UPDATE affects 0 rows under RLS and leaves TENANT control row unchanged.
  const crossUpd = await runWithTenant(TENANT_B, () => appDb.write((q) => q(`update rock.ai_worker_control set stopped = true where singleton = true`)));
  assert.equal(crossUpd.rowCount, 0);
  assert.equal((await db.read((q) => q('select stopped from rock.ai_worker_control where singleton = true'))).rows[0].stopped, false);

  // Issue real AI token.
  const tokRes = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 });
  assert.equal(tokRes.status, 201);
  const aiToken: string = tokRes.body.token;
  assert.ok(aiToken.startsWith('rock_aw_'));
  assert.equal(aiToken.startsWith('rock_pat_'), false);
  assert.equal('token_hash' in tokRes.body, false);

  // Criterion #1: AI token rejected on ALL 5 entrypoints in BOTH dev and SSO modes (0 leads created).
  const formRes = await api(USER.director, 'POST', '/web-to-lead/forms', {
    name: 'テスト受付', slug: 'aw-reject-test', defaultOwnerId: USER.aoki, defaultSource: 'web', enabled: true,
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
      method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 401, `dev ${method} ${path}`);
    assert.equal(((await r.json()) as any).code, 'AI_WORKER_TOKEN_NOT_ALLOWED');
  }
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
        method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(r.status, 401, `sso ${method} ${path}`);
      assert.equal(((await r.json()) as any).code, 'AI_WORKER_TOKEN_NOT_ALLOWED');
    }
  } finally {
    applyEnv({ ROCK_AUTH_MODE: 'dev' });
  }
  assert.equal(Number((await db.read((q) => q('select count(*)::int as n from rock.lead where tenant_id = $1', [TENANT]))).rows[0].n), leadsBefore);

  // Criterion #5: excluded from app_user, /users, /admin/users, real SCIM /Users, notifications.
  assert.equal(Number((await db.read((q) => q('select count(*)::int as n from rock.app_user where tenant_id = $1', [TENANT]))).rows[0].n), appUserCountBefore);
  assert.equal((await api(USER.director, 'GET', '/users')).body.some((u: any) => u.id === workerId || u.name === 'AI停滞商談担当'), false);
  const adminUsersRes = await api(USER.director, 'GET', '/admin/users');
  assert.equal(adminUsersRes.status, 200);
  assert.equal(adminUsersRes.body.length, appUserCountBefore);
  assert.equal(adminUsersRes.body.some((u: any) => u.id === workerId || u.name === 'AI停滞商談担当'), false);
  const scimRes = await app.request('/api/scim/v2/Users', { method: 'GET', headers: { authorization: `Bearer ${SCIM_TOKEN}` } });
  assert.equal(scimRes.status, 200);
  const scimText = await scimRes.text();
  assert.equal(scimText.includes(workerId), false);
  assert.equal(scimText.includes('AI停滞商談担当'), false);
  // Verify real notification path never targets AI worker (temporarily allow token issuance to fire a real notification).
  applyEnv({ ROCK_MCP_ENABLED: 'true' });
  try {
    const tokNotif = await api(USER.director, 'POST', '/tokens', {
      name: 'AI非混入確認用', userId: USER.aoki, expiresInDays: 7, scopes: ['api:read'],
    });
    assert.equal(tokNotif.status, 201);
  } finally {
    applyEnv();
  }
  assert.ok(Number((await db.read((q) => q('select count(*)::int as n from rock.notification where user_id = $1', [USER.aoki]))).rows[0].n) >= 1);
  assert.equal(Number((await db.read((q) => q('select count(*)::int as n from rock.notification where user_id = $1', [workerId]))).rows[0].n), 0);

  // Track business events: AI worker guard requests must NEVER emit deal_event or non-user.updated outbox_event!
  const bizBeforeGuard = await bizEventTotals();

  // P1-02: Missing proposal control row denies; flag OFF denies; both ON succeeds.
  const noPropCtl = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-no-prop-ctl', env: BASE_ENV });
  assert.equal(noPropCtl.ok, false);
  if (!noPropCtl.ok) assert.equal(noPropCtl.code, 'PROPOSALS_TENANT_DISABLED');
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: true, reasonCode: 'STAGE1_ENABLE' }));
  const flagOffProp = await authenticateAndGuardAiWorkerRequest(db, {
    rawToken: aiToken, runId: 'run-prop-flag-off', env: { ...BASE_ENV, ROCK_P0_3_PROPOSALS_ENABLED: 'false' },
  });
  assert.equal(flagOffProp.ok, false);
  if (!flagOffProp.ok) assert.equal(flagOffProp.code, 'PROPOSALS_FEATURE_DISABLED');

  const okRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-stage1-001', action: 'stage1_probe', env: BASE_ENV });
  assert.equal(okRes.ok, true);
  if (!okRes.ok) return;
  assert.equal(await countRunAudit('run-stage1-001', 'success'), 1);

  // P2-02: Restore detailed audit field checks and /api/audit?authMethod=ai_worker API verification.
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

  // Direct guard check for proposal control disabled (enabled = false).
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: false, stopKind: 'normal', reasonCode: 'STAGE1_PROP_STOP' }));
  const propStopPre = await countMinuteUsage();
  const propStopRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-prop-ctl-off', env: BASE_ENV });
  assert.equal(propStopRes.ok, false);
  if (!propStopRes.ok) assert.equal(propStopRes.code, 'PROPOSALS_TENANT_DISABLED');
  assert.equal((await countMinuteUsage()) - propStopPre, 1);
  assert.equal(await countRunAudit('run-prop-ctl-off', 'denied'), 1);
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: true, reasonCode: 'STAGE1_PROP_REENABLE' }));

  // Extra §4 state coverage: emergency stop, missing env control row, awaiting_report, MCP ON, external AI ON, expired declaration, registration expired, token expired.
  await db.write((q) => q('update rock.ai_environment_control set runtime_stopped = true where id = 1'));
  const emStop = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-em-stop', env: BASE_ENV });
  assert.equal(emStop.ok, false);
  if (!emStop.ok) assert.equal(emStop.code, 'EMERGENCY_STOPPED');
  await db.write((q) => q('delete from rock.ai_environment_control where id = 1'));
  const missingEnvCtl = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-missing-env', env: BASE_ENV });
  assert.equal(missingEnvCtl.ok, false);
  if (!missingEnvCtl.ok) assert.equal(missingEnvCtl.code, 'ENV_CONTROL_MISSING');
  await db.write((q) => q('insert into rock.ai_environment_control (id, runtime_stopped) values (1, false)'));

  // awaiting_report is verified after monotonic 1 -> 2 -> 3 -> awaiting_report advancement at the end (migration 050).

  const mcpOnRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-mcp-on', env: { ...BASE_ENV, ROCK_MCP_ENABLED: 'true' } });
  assert.equal(mcpOnRes.ok, false);
  if (!mcpOnRes.ok) assert.equal(mcpOnRes.code, 'MCP_MUST_BE_OFF');

  await setExternalAiEnabled(db, { tenantId: TENANT, userId: USER.director, isAdmin: true }, true, { env: BASE_ENV });
  const extDenied = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-ext-on', env: BASE_ENV });
  assert.equal(extDenied.ok, false);
  if (!extDenied.ok) assert.equal(extDenied.code, 'EXTERNAL_AI_MUST_BE_OFF');
  await setExternalAiEnabled(db, { tenantId: TENANT, userId: USER.director, isAdmin: true }, false, { env: BASE_ENV });

  const expDecl = await authenticateAndGuardAiWorkerRequest(db, {
    rawToken: aiToken, runId: 'run-exp-decl', env: { ...BASE_ENV, ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00+09:00' },
  });
  assert.equal(expDecl.ok, false);
  if (!expDecl.ok) assert.equal(expDecl.code, 'SYNTHETIC_DECLARATION_INVALID');

  const savedTokExp = (await db.read((q) => q("select token_expires_at, registered_expires_at from rock.ai_worker where status = 'active'"))).rows[0];
  await db.write((q) => q("update rock.ai_worker set token_expires_at = clock_timestamp() - interval '1 second' where status = 'active'"));
  const tokExpRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-tok-exp', env: BASE_ENV });
  assert.equal(tokExpRes.ok, false);
  if (!tokExpRes.ok) assert.equal(tokExpRes.code, 'AI_WORKER_TOKEN_EXPIRED');
  await db.write((q) => q("update rock.ai_worker set registered_expires_at = clock_timestamp() - interval '1 second' where status = 'active'"));
  const regExpRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-reg-exp', env: BASE_ENV });
  assert.equal(regExpRes.ok, false);
  if (!regExpRes.ok) assert.equal(regExpRes.code, 'AI_WORKER_REGISTRATION_EXPIRED');
  await db.write((q) => q("update rock.ai_worker set token_expires_at = $1, registered_expires_at = $2 where status = 'active'", [savedTokExp.token_expires_at, savedTokExp.registered_expires_at]));

  // Scope check: open stalled included; non-stalled, closed, archived, unassigned excluded.
  await db.write(async (q) => {
    const acc = (await q('select id from rock.account where tenant_id = $1 and archived_at is null order by id limit 1', [TENANT])).rows[0];
    await q(`insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at) values ($1, $2, '停滞確認用商談', 'discovery', 300000, current_date + 30, '連絡', $3, clock_timestamp() - interval '30 days')`, [TENANT, acc.id, USER.aoki]);
    await q(`insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at) values ($1, $2, '非停滞商談', 'discovery', 300000, current_date + 30, '連絡', $3, clock_timestamp())`, [TENANT, acc.id, USER.aoki]);
    await q(`insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at) values ($1, $2, '受注済停滞商談', 'won', 300000, current_date + 30, '連絡', $3, clock_timestamp() - interval '30 days')`, [TENANT, acc.id, USER.aoki]);
    await q(`insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at, archived_at) values ($1, $2, 'アーカイブ停滞商談', 'discovery', 300000, current_date + 30, '連絡', $3, clock_timestamp() - interval '30 days', clock_timestamp())`, [TENANT, acc.id, USER.aoki]);
  });
  const scopedIds = await listAiWorkerScopedDealIds(db, okRes.principal);
  assert.ok(scopedIds.length > 0);
  const expectedStalled = ((await api(USER.aoki, 'GET', '/deals')).body as any[])
    .filter((d) => d.owner_id === USER.aoki && d.is_open && d.is_stalled)
    .map((d) => String(d.id))
    .sort();
  assert.deepEqual(scopedIds, expectedStalled);
  // P2-02: Restore empty-assignment check -> 0 deals.
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [] })).status, 200);
  assert.deepEqual(await listAiWorkerScopedDealIds(db, okRes.principal), []);
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [USER.aoki] })).status, 200);

  // P2-04: Unauthorized Web stop writes EXACTLY 1 denied audit total (0 http.post_denied duplicates).
  const auditDenyCounts = async () => {
    const r = (await db.read((q) => q(
      `select
         (select count(*)::int from rock.audit_event where tenant_id = $1 and outcome = 'denied') as total_denied,
         (select count(*)::int from rock.audit_event where tenant_id = $1 and action = 'ai_worker.stop' and outcome = 'denied') as stop_denied,
         (select count(*)::int from rock.audit_event where tenant_id = $1 and action = 'http.post_denied') as http_denied`,
      [TENANT],
    ))).rows[0];
    return { total: Number(r.total_denied), stop: Number(r.stop_denied), http: Number(r.http_denied) };
  };
  const stopDenyPre = await auditDenyCounts();
  const unauthStopRes = await api(USER.aoki, 'POST', '/admin/ai-worker/stop', { stopKind: 'normal', reason: 'unauthorized web stop' });
  assert.equal(unauthStopRes.status, 403);
  const stopDenyPost = await auditDenyCounts();
  assert.equal(stopDenyPost.total - stopDenyPre.total, 1, 'total denied audit delta must be exactly 1');
  assert.equal(stopDenyPost.stop - stopDenyPre.stop, 1, 'ai_worker.stop denied audit delta must be exactly 1');
  assert.equal(stopDenyPost.http - stopDenyPre.http, 0, 'http.post_denied must not be emitted when denialAudited=true');

  // Stop CLI auth + R2-04/P2-02 real hex-letter uppercase UUID non-admin sponsor + 4-eyes Web resume.
  await assert.rejects(() => runAiWorkerStopCli(['--tenant-id', TENANT, '--stop-kind', 'normal', '--reason', 'no actor'], { ROCK_DB: DB }));
  await assert.rejects(() => runAiWorkerStopCli(['--tenant-id', TENANT, '--actor-id', USER.aoki, '--stop-kind', 'normal', '--reason', 'unauthorized'], { ROCK_DB: DB }));
  await db.write((q) => q("update rock.ai_worker set sponsor_user_id = $1 where status = 'active'", [USER_HEX_SPONSOR]));
  assert.notEqual(USER_HEX_SPONSOR.toUpperCase(), USER_HEX_SPONSOR);
  const upperSponsorStop = await runAiWorkerStopCli(
    ['--tenant-id', TENANT, '--actor-id', USER_HEX_SPONSOR.toUpperCase(), '--stop-kind', 'normal', '--reason', 'uppercase hex sponsor stop'],
    { ROCK_DB: DB },
  );
  assert.equal(upperSponsorStop.stoppedBy, USER_HEX_SPONSOR);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Resume after sponsor CLI stop' })).status, 200);
  await db.write((q) => q("update rock.ai_worker set sponsor_user_id = $1 where status = 'active'", [USER.director]));

  const stopCliInc = await runAiWorkerStopCli(
    ['--tenant-id', TENANT, '--actor-id', USER.director, '--stop-kind', 'incident', '--reason', 'CLI incident stop'],
    { ROCK_DB: DB },
  );
  assert.equal(stopCliInc.stoppedBy, USER.director);
  const cliIncidentRef = `PO-INC-${todayJstCompact()}-11`;
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', {
    reason: 'Same admin', incidentRef: cliIncidentRef, ledgerAcknowledged: true,
  })).status, 403);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Other admin', incidentRef: cliIncidentRef, ledgerAcknowledged: true,
  })).status, 200);

  // Stop, revoke, re-register: stopped state + minute counter persist & match audit rows exactly.
  await runAiWorkerStopCli(['--tenant-id', TENANT, '--actor-id', USER.director, '--stop-kind', 'normal', '--reason', 'normal stop'], { ROCK_DB: DB });
  const afterStop = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-after-stop', env: BASE_ENV });
  assert.equal(afterStop.ok, false);
  if (!afterStop.ok) assert.equal(afterStop.code, 'AI_WORKER_STOPPED');
  const usageBefore = await countMinuteUsage();
  const auditCountBefore = Number((await runWithTenant(TENANT, () => appDb.read((q) => q(
    `select count(*)::int as n from rock.audit_event where tenant_id = $1 and auth_method = 'ai_worker'`, [TENANT],
  )))).rows[0].n);
  assert.equal(usageBefore, auditCountBefore);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/revoke')).status, 200);
  const recreated = await api(USER.director, 'POST', '/admin/ai-worker', {
    name: 'AI再登録担当', sponsorUserId: USER.director, fallbackSponsorUserId: USER_ADMIN2, registeredExpiresAt: isoPlusDays(30),
  });
  assert.equal(recreated.status, 201);
  assert.equal((await api(USER.director, 'GET', '/admin/ai-worker')).body.control.stopped, true);
  assert.equal(await countMinuteUsage(), usageBefore);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Resume after rereg' })).status, 200);

  // Q8: incident ref usable 1x per feature + direct guard check for AI_WORKER_INCIDENT_STOPPED.
  const incidentRef = `PO-INC-${todayJstCompact()}-01`;
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'incident', reason: 'Sim inc' })).status, 200);
  const incStopPre = await countMinuteUsage();
  const incGuardRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: aiToken, runId: 'run-inc-stopped', env: BASE_ENV });
  // Note: aiToken is from first registration (revoked) — test with active token after issuing one below as well.
  assert.equal(incGuardRes.ok, false);
  void incStopPre;
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'normal', reason: 'Downgrade' })).status, 409);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', { reason: 'No ack', incidentRef, ledgerAcknowledged: false })).status, 422);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', { reason: 'OK', incidentRef, ledgerAcknowledged: true })).status, 200);
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'incident', reason: 'Sim inc 2' })).status, 200);
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', { reason: 'Reuse', incidentRef, ledgerAcknowledged: true })).status, 409);
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: false, stopKind: 'incident', reasonCode: 'INCIDENT_TEST' }));
  await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef, ledgerAcknowledged: true }));
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: false, stopKind: 'incident', reasonCode: 'INCIDENT_TEST' }));
  await assert.rejects(
    async () => { await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef, ledgerAcknowledged: true })); },
    (e: any) => e?.status === 409 && e?.code === 'INCIDENT_REF_ALREADY_USED',
  );
  await runWithTenant(TENANT, () => updateControl(db, admin2Ctx, { enabled: true, reasonCode: 'INCIDENT_RESUME', incidentRef: `PO-INC-${todayJstCompact()}-03`, ledgerAcknowledged: true }));
  assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
    reason: 'Fresh ref', incidentRef: `PO-INC-${todayJstCompact()}-02`, ledgerAcknowledged: true,
  })).status, 200);

  // Fallback handover: deactivate primary sponsor while fallback is active -> succeeds with fallback sponsor.
  const tokStart = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 });
  assert.equal(tokStart.status, 201);
  let activeTok = tokStart.body.token as string;
  await db.write((q) => q('update rock.app_user set active = false where id = $1', [USER.director]));
  try {
    const fbRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-fallback', env: BASE_ENV });
    assert.equal(fbRes.ok, true);
    if (fbRes.ok) assert.equal(fbRes.principal.activeSponsorUserId, USER_ADMIN2);
  } finally {
    await db.write((q) => q('update rock.app_user set active = true where id = $1', [USER.director]));
  }

  // R1-01: Request 1 holds ai_worker_control FOR UPDATE and already read clock BEFORE expiry;
  // Request 2 blocks on Request 1 until AFTER expiry -> Request 1 ok, Request 2 sees AI_WORKER_TRIAL_EXPIRED!
  await db.write((q) => q("update rock.ai_worker_control set expires_at = clock_timestamp() + interval '200 milliseconds' where singleton = true"));
  {
    const { wrappedDb, locked, release } = createPausedGuardDb(db, /as minute_key/i);
    const req1 = authenticateAndGuardAiWorkerRequest(wrappedDb, { rawToken: activeTok, runId: 'run-r101-1', env: BASE_ENV });
    const pid1 = await locked;
    let req2: Promise<Awaited<ReturnType<typeof authenticateAndGuardAiWorkerRequest>>>;
    try {
      req2 = authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-r101-2', env: BASE_ENV });
      await waitForBlockedByPid(db, pid1);
      await new Promise((r) => setTimeout(r, 260));
    } finally {
      release();
    }
    const [r1, r2] = await Promise.all([req1, req2!]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, false);
    if (!r2.ok) assert.equal(r2.code, 'AI_WORKER_TRIAL_EXPIRED');
    assert.equal(await countRunAudit('run-r101-2'), 1);
  }
  await db.write((q) => q("update rock.ai_worker_control set expires_at = '2027-03-31T23:59:59+09:00' where singleton = true"));

  // R1-02 + R2-02 + R2-03 + P2-01: Full dual-order concurrency matrix with exact waiter+holder PIDs and leak-free cleanup.
  const runOrderA = async (
    label: string,
    matchSql: RegExp,
    mutate: (pApp: ReturnType<typeof createApp>) => Promise<{ status: number; body: any }>,
    runId: string,
    token = activeTok,
  ) => {
    const { pausedApp, locked, release } = createPausedMutationApp(db, matchSql);
    const { wrappedDb: waiterDb, pidPromise: waiterPidPromise } = createPidCapturingDb(db);
    const mutProm = mutate(pausedApp);
    const mutPid = await Promise.race([
      locked,
      mutProm.then((r) => { throw new Error(`${label} Order A mutation ended before pausing: ${r.status} ${JSON.stringify(r.body)}`); }),
    ]);
    let aiProm: Promise<Awaited<ReturnType<typeof authenticateAndGuardAiWorkerRequest>>> | undefined;
    const usagePre = await countMinuteUsage();
    const withWaitTimeout = <T,>(p: Promise<T>, msg: string): Promise<T> => new Promise<T>((res, rej) => {
      const t = setTimeout(() => rej(new Error(msg)), 5000);
      p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
    });
    let waitErr: unknown;
    try {
      aiProm = authenticateAndGuardAiWorkerRequest(waiterDb, { rawToken: token, runId, env: BASE_ENV });
      const waiterPid = await withWaitTimeout(waiterPidPromise, `${label} Order A waiter pid timeout`);
      await waitForBlockedByPid(db, mutPid, waiterPid);
    } catch (e) {
      waitErr = e;
    } finally {
      release();
    }
    const [mutSettle, aiSettle] = await Promise.allSettled([mutProm, ...(aiProm ? [aiProm] : [])]);
    if (waitErr) throw waitErr;
    if (mutSettle.status === 'rejected') throw mutSettle.reason;
    if (!aiSettle || aiSettle.status === 'rejected') throw aiSettle?.reason ?? new Error(`${label} Order A AI promise missing`);
    const mutR = mutSettle.value;
    const aiR = aiSettle.value;
    assert.ok(mutR.status >= 200 && mutR.status < 300, `${label} Order A mut status ${mutR.status}`);
    return { mutR, aiR, usageDelta: (await countMinuteUsage()) - usagePre, auditCount: (outcome?: 'success' | 'denied') => countRunAudit(runId, outcome) };
  };

  const runOrderB = async (
    label: string,
    pauseMatch: RegExp,
    mutate: (waiterApp: ReturnType<typeof createApp>) => Promise<{ status: number; body: any }>,
    runId: string,
    token = activeTok,
  ) => {
    const { wrappedDb, locked, release } = createPausedGuardDb(db, pauseMatch);
    const { pausedApp: waiterApp, pidPromise: waiterPidPromise } = createPidCapturingDb(db);
    const aiProm = authenticateAndGuardAiWorkerRequest(wrappedDb, { rawToken: token, runId, env: BASE_ENV });
    const usagePreB = await countMinuteUsage();
    const aiPid = await Promise.race([
      locked,
      aiProm.then((r) => { throw new Error(`${label} Order B AI guard ended before pausing: ${JSON.stringify(r)}`); }),
    ]);
    let mutProm: Promise<{ status: number; body: any }> | undefined;
    const withWaitTimeout = <T,>(p: Promise<T>, msg: string): Promise<T> => new Promise<T>((res, rej) => {
      const t = setTimeout(() => rej(new Error(msg)), 5000);
      p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
    });
    let waitErr: unknown;
    try {
      mutProm = mutate(waiterApp);
      const waiterPid = await withWaitTimeout(waiterPidPromise, `${label} Order B waiter pid timeout`);
      await waitForBlockedByPid(db, aiPid, waiterPid);
    } catch (e) {
      waitErr = e;
    } finally {
      release();
    }
    const [aiSettle, mutSettle] = await Promise.allSettled([aiProm, ...(mutProm ? [mutProm] : [])]);
    if (waitErr) throw waitErr;
    if (aiSettle.status === 'rejected') throw aiSettle.reason;
    if (!mutSettle || mutSettle.status === 'rejected') throw mutSettle?.reason ?? new Error(`${label} Order B mut promise missing`);
    const aiR = aiSettle.value;
    const mutR = mutSettle.value;
    assert.ok(mutR.status >= 200 && mutR.status < 300, `${label} Order B mut status ${mutR.status}`);
    return { aiR, mutR, usageDelta: (await countMinuteUsage()) - usagePreB, auditCount: (outcome?: 'success' | 'denied') => countRunAudit(runId, outcome) };
  };

  // (1) Sponsor change A -> B -> A (real PATCH /admin/ai-worker)
  {
    const a = await runOrderA('sponsor', /update rock\.ai_worker\b/i, (pApp) => apiWith(pApp, USER.director, 'PATCH', '/admin/ai-worker', { sponsorUserId: USER_ADMIN2 }), 'run-sp-a');
    assert.equal(a.aiR.ok, false);
    if (!a.aiR.ok) assert.equal(a.aiR.code, 'AI_WORKER_REGISTRATION_CHANGED');
    assert.equal(a.usageDelta, 1);
    assert.equal(await a.auditCount('denied'), 1);
    const afterA = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-sp-a-new', env: BASE_ENV });
    assert.equal(afterA.ok, true);
    if (afterA.ok) assert.equal(afterA.principal.activeSponsorUserId, USER_ADMIN2);

    const b = await runOrderB('sponsor', /from rock\.ai_worker_control\b[\s\S]*for (?:share|update)/i, (wApp) => apiWith(wApp, USER.director, 'PATCH', '/admin/ai-worker', { sponsorUserId: USER.director }), 'run-sp-b');
    assert.equal(b.aiR.ok, true);
    if (b.aiR.ok) assert.equal(b.aiR.principal.activeSponsorUserId, USER_ADMIN2);
    assert.equal(b.usageDelta, 1);
    assert.equal(await b.auditCount('success'), 1);
  }

  // (2) Token-preserving registration expiry shorten (real PATCH keeping expiry > token expiry)
  {
    const a = await runOrderA('shorten-preserve', /update rock\.ai_worker\b/i, (pApp) => apiWith(pApp, USER.director, 'PATCH', '/admin/ai-worker', { registeredExpiresAt: isoPlusDays(25) }), 'run-shp-a');
    assert.equal(a.aiR.ok, false);
    if (!a.aiR.ok) assert.equal(a.aiR.code, 'AI_WORKER_REGISTRATION_CHANGED');
    assert.equal(a.usageDelta, 1);
    assert.equal(await a.auditCount('denied'), 1);
    const afterA = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-shp-a-new', env: BASE_ENV });
    assert.equal(afterA.ok, true);

    const b = await runOrderB('shorten-preserve', /from rock\.ai_worker_control\b[\s\S]*for (?:share|update)/i, (wApp) => apiWith(wApp, USER.director, 'PATCH', '/admin/ai-worker', { registeredExpiresAt: isoPlusDays(20) }), 'run-shp-b');
    assert.equal(b.aiR.ok, true);
    assert.equal(b.usageDelta, 1);
    assert.equal(await b.auditCount('success'), 1);
  }

  // (3) Token reissue (real POST /admin/ai-worker/token)
  {
    const oldTok = activeTok;
    const a = await runOrderA('reissue', /update rock\.ai_worker\b/i, (pApp) => apiWith(pApp, USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 }), 'run-rei-a', oldTok);
    assert.equal(a.aiR.ok, false);
    if (!a.aiR.ok) assert.equal(a.aiR.status, 401);
    assert.equal(a.usageDelta, 0);
    assert.equal(await a.auditCount(), 0);
    activeTok = a.mutR.body.token as string;

    const prevTok = activeTok;
    const b = await runOrderB('reissue', /from rock\.ai_worker_control\b[\s\S]*for (?:share|update)/i, (wApp) => apiWith(wApp, USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 }), 'run-rei-b', prevTok);
    assert.equal(b.aiR.ok, true);
    assert.equal(b.usageDelta, 1);
    assert.equal(await b.auditCount('success'), 1);
    assert.equal((await authenticateAndGuardAiWorkerRequest(db, { rawToken: prevTok, env: BASE_ENV })).ok, false);
    activeTok = b.mutR.body.token as string;
  }

  // (4) Standalone token revoke (real DELETE /admin/ai-worker/token)
  {
    const a = await runOrderA('revoke', /update rock\.ai_worker\b/i, (pApp) => apiWith(pApp, USER.director, 'DELETE', '/admin/ai-worker/token'), 'run-rev-a', activeTok);
    assert.equal(a.aiR.ok, false);
    if (!a.aiR.ok) assert.equal(a.aiR.status, 401);
    assert.equal(a.usageDelta, 0);
    assert.equal(await a.auditCount(), 0);

    const freshTok = (await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 })).body.token as string;
    const b = await runOrderB('revoke', /from rock\.ai_worker_control\b[\s\S]*for (?:share|update)/i, (wApp) => apiWith(wApp, USER.director, 'DELETE', '/admin/ai-worker/token'), 'run-rev-b', freshTok);
    assert.equal(b.aiR.ok, true);
    assert.equal(b.usageDelta, 1);
    assert.equal(await b.auditCount('success'), 1);
    assert.equal((await authenticateAndGuardAiWorkerRequest(db, { rawToken: freshTok, env: BASE_ENV })).ok, false);
  }

  // (5) Auto-revoking registration expiry shorten (real PATCH <= token expiry)
  {
    const tA = (await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 10 })).body.token as string;
    const a = await runOrderA('shorten-revoke', /update rock\.ai_worker\b/i, (pApp) => apiWith(pApp, USER.director, 'PATCH', '/admin/ai-worker', { registeredExpiresAt: isoPlusDays(5) }), 'run-shr-a', tA);
    assert.equal(a.aiR.ok, false);
    if (!a.aiR.ok) assert.equal(a.aiR.status, 401);
    assert.equal(a.usageDelta, 0);
    assert.equal(await a.auditCount(), 0);

    const tB = (await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 4 })).body.token as string;
    const b = await runOrderB('shorten-revoke', /from rock\.ai_worker_control\b[\s\S]*for (?:share|update)/i, (wApp) => apiWith(wApp, USER.director, 'PATCH', '/admin/ai-worker', { registeredExpiresAt: isoPlusDays(2) }), 'run-shr-b', tB);
    assert.equal(b.aiR.ok, true);
    assert.equal(b.usageDelta, 1);
    assert.equal(await b.auditCount('success'), 1);
    assert.equal(b.mutR.body.hasActiveToken, false);
    assert.equal((await authenticateAndGuardAiWorkerRequest(db, { rawToken: tB, env: BASE_ENV })).ok, false);
  }

  // (6) Normal stop (real POST /admin/ai-worker/stop) + direct AI_WORKER_INCIDENT_STOPPED check
  activeTok = (await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 1 })).body.token as string;
  {
    const a = await runOrderA('stop', /update rock\.ai_worker_control\b/i, (pApp) => apiWith(pApp, USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'normal', reason: 'order A stop' }), 'run-stop-a', activeTok);
    assert.equal(a.aiR.ok, false);
    if (!a.aiR.ok) assert.equal(a.aiR.code, 'AI_WORKER_STOPPED');
    assert.equal(a.usageDelta, 1);
    assert.equal(await a.auditCount('denied'), 1);
    assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'resume for stop B' })).status, 200);

    const b = await runOrderB('stop', /from rock\.ai_worker_control\b[\s\S]*for (?:share|update)/i, (wApp) => apiWith(wApp, USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'normal', reason: 'order B stop' }), 'run-stop-b', activeTok);
    assert.equal(b.aiR.ok, true);
    assert.equal(b.usageDelta, 1);
    assert.equal(await b.auditCount('success'), 1);
    const nextR = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-stop-b-next', env: BASE_ENV });
    assert.equal(nextR.ok, false);
    if (!nextR.ok) assert.equal(nextR.code, 'AI_WORKER_STOPPED');
    // Direct check for AI_WORKER_INCIDENT_STOPPED with active token.
    assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/stop', { stopKind: 'incident', reason: 'inc guard check' })).status, 200);
    const incPre = await countMinuteUsage();
    const incRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-inc-active', env: BASE_ENV });
    assert.equal(incRes.ok, false);
    if (!incRes.ok) assert.equal(incRes.code, 'AI_WORKER_INCIDENT_STOPPED');
    assert.equal((await countMinuteUsage()) - incPre, 1);
    assert.equal(await countRunAudit('run-inc-active', 'denied'), 1);
    assert.equal((await api(USER_ADMIN2, 'POST', '/admin/ai-worker/resume', {
      reason: 'resume after inc guard check', incidentRef: `PO-INC-${todayJstCompact()}-15`, ledgerAcknowledged: true,
    })).status, 200);
  }

  // (7) P1-01 + P2-01: REAL PATCH /api/admin/users/:id dual-order concurrency (no deadlock with org.ts tenant FOR NO KEY UPDATE!).
  // Use USER_ADMIN3 as acting admin so both director and USER_ADMIN2 can be deactivated without hitting last-admin rule.
  {
    // 7a: Primary sponsor deactivation -> fallback handover (Order A & Order B)
    try {
      const a = await runOrderA(
        'primary-deact-handover',
        /update rock\.app_user\b/i,
        (pApp) => apiWith(pApp, USER_ADMIN3, 'PATCH', `/admin/users/${USER.director}`, { active: false }),
        'run-prim-deact-a',
        activeTok,
      );
      assert.equal(a.aiR.ok, true);
      if (a.aiR.ok) assert.equal(a.aiR.principal.activeSponsorUserId, USER_ADMIN2);
      assert.equal(a.usageDelta, 1);
      assert.equal(await a.auditCount('success'), 1);
    } finally {
      await api(USER_ADMIN3, 'PATCH', `/admin/users/${USER.director}`, { active: true });
    }
    {
      try {
        const b = await runOrderB(
          'primary-deact-handover',
          /from rock\.app_user\b[\s\S]*for share/i,
          (wApp) => apiWith(wApp, USER_ADMIN3, 'PATCH', `/admin/users/${USER.director}`, { active: false }),
          'run-prim-deact-b',
          activeTok,
        );
        assert.equal(b.aiR.ok, true);
        if (b.aiR.ok) assert.equal(b.aiR.principal.activeSponsorUserId, USER.director);
        assert.equal(b.usageDelta, 1);
        assert.equal(await b.auditCount('success'), 1);
        const afterB = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-prim-deact-b-next', env: BASE_ENV });
        assert.equal(afterB.ok, true);
        if (afterB.ok) assert.equal(afterB.principal.activeSponsorUserId, USER_ADMIN2);
      } finally {
        await api(USER_ADMIN3, 'PATCH', `/admin/users/${USER.director}`, { active: true });
      }
    }

    // 7b: Final sponsor deactivation (director already inactive, deactivate fallback USER_ADMIN2 via real PATCH /admin/users/:id)
    assert.equal((await api(USER_ADMIN3, 'PATCH', `/admin/users/${USER.director}`, { active: false })).status, 200);
    try {
      const a = await runOrderA(
        'final-deact',
        /update rock\.app_user\b/i,
        (pApp) => apiWith(pApp, USER_ADMIN3, 'PATCH', `/admin/users/${USER_ADMIN2}`, { active: false }),
        'run-deact-a',
        activeTok,
      );
      assert.equal(a.aiR.ok, false);
      if (!a.aiR.ok) assert.equal(a.aiR.code, 'SPONSOR_INACTIVE');
      assert.equal(a.usageDelta, 1);
      assert.equal(await a.auditCount('denied'), 1);
    } finally {
      await api(USER_ADMIN3, 'PATCH', `/admin/users/${USER_ADMIN2}`, { active: true });
    }
    try {
      const b = await runOrderB(
        'final-deact',
        /from rock\.app_user\b[\s\S]*for share/i,
        (wApp) => apiWith(wApp, USER_ADMIN3, 'PATCH', `/admin/users/${USER_ADMIN2}`, { active: false }),
        'run-deact-b',
        activeTok,
      );
      assert.equal(b.aiR.ok, true);
      assert.equal(b.usageDelta, 1);
      assert.equal(await b.auditCount('success'), 1);
      const nextR = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-deact-b-next', env: BASE_ENV });
      assert.equal(nextR.ok, false);
      if (!nextR.ok) assert.equal(nextR.code, 'SPONSOR_INACTIVE');
    } finally {
      await api(USER_ADMIN3, 'PATCH', `/admin/users/${USER_ADMIN2}`, { active: true });
      await api(USER_ADMIN3, 'PATCH', `/admin/users/${USER.director}`, { active: true });
    }
  }

  // Verify ZERO business events (deal_event / outbox_event) emitted by AI worker guard requests!
  const bizAfterGuard = await bizEventTotals();
  assert.equal(bizAfterGuard.dealEvents, bizBeforeGuard.dealEvents, 'AI worker guard must emit 0 deal_event rows');
  assert.equal(bizAfterGuard.outboxEvents, bizBeforeGuard.outboxEvents, 'AI worker guard must emit 0 outbox_event rows');

  // Audit failure fails closed on BOTH success & denied paths without incrementing minute counter.
  const usagePreAuditFail = await countMinuteUsage();
  const auditBrokenDb = {
    read: db.read, write: db.write, close: db.close,
    app: {
      read: appDb.read, close: appDb.close,
      write: async (fn: any) => appDb.write(async (q) => fn(async (sql: string, params?: unknown[]) => {
        if (/insert into rock\.audit_event/i.test(sql)) throw new Error('simulated audit outage');
        return q(sql, params);
      })),
    },
  } as unknown as Db;
  const auditFailSuccess = await authenticateAndGuardAiWorkerRequest(auditBrokenDb, { rawToken: activeTok, env: BASE_ENV });
  assert.equal(auditFailSuccess.ok, false);
  if (!auditFailSuccess.ok) { assert.equal(auditFailSuccess.status, 503); assert.equal(auditFailSuccess.code, 'AUDIT_WRITE_FAILED'); }
  const auditFailDenied = await authenticateAndGuardAiWorkerRequest(auditBrokenDb, { rawToken: activeTok, env: { ...BASE_ENV, ROCK_AI_WORKER_ENABLED: 'false' } });
  assert.equal(auditFailDenied.ok, false);
  if (!auditFailDenied.ok) { assert.equal(auditFailDenied.status, 503); assert.equal(auditFailDenied.code, 'AUDIT_WRITE_FAILED'); }
  assert.equal(await countMinuteUsage(), usagePreAuditFail);

  // Deadlock classification.
  const deadlockDb = {
    read: db.read, write: db.write, close: db.close,
    app: { read: appDb.read, close: appDb.close, write: async () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); } },
  } as unknown as Db;
  const dlRes = await authenticateAndGuardAiWorkerRequest(deadlockDb, { rawToken: activeTok, env: BASE_ENV });
  assert.equal(dlRes.ok, false);
  if (!dlRes.ok) { assert.equal(dlRes.status, 503); assert.equal(dlRes.code, 'AI_WORKER_RETRY_REQUIRED'); }

  // Criterion #4 + P1-03 + R2-01 + R2-05: real rule proposal apply via rock_app across TENANT_B.
  assert.equal((await appDb.write((q) => q('select has_control from rock.ai_worker_trial_gate_status()'))).rows[0].has_control, true);
  assert.equal((await runWithTenant(TENANT_B, () => appDb.write((q) => q('select has_control from rock.ai_worker_trial_gate_status()')))).rows[0].has_control, true);
  await db.write((q) => q(
    `insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1, true, $2)
     on conflict (tenant_id) do update set enabled = true, updated_by = $2`,
    [TENANT_B, USER_B_ADMIN],
  ));
  const { dealId: bDealId, proposalId: bPropId } = await insertRealRuleProposal(db, TENANT_B, USER_B_ADMIN, '他テナント適用試験');
  const bKey = 'cross-tenant-rock-app-key';

  applyEnv({ ROCK_AI_WORKER_ENABLED: 'false' });
  try {
    await assert.rejects(async () => { await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey })); },
      (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_FLAG_OFF');
  } finally {
    applyEnv({ ROCK_AI_WORKER_ENABLED: 'true' });
  }
  await assert.rejects(async () => { await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_STAGE_BLOCKED');
  // P2-02: Restore invariance checks immediately after rejected cross-tenant applies.
  assert.equal((await db.read((q) => q('select status from rock.ai_change_proposal where id = $1', [bPropId]))).rows[0].status, 'open');
  assert.equal((await db.read((q) => q('select next_step from rock.deal where id = $1', [bDealId]))).rows[0].next_step, '初期手順');
  assert.equal(Number((await db.read((q) => q('select count(*)::int as n from rock.ai_proposal_apply where proposal_id = $1', [bPropId]))).rows[0].n), 0);

  // R2-05: Missing ai_environment_control row on trial DB blocks applyProposal.
  // Migration 050 enforces monotonic 1 -> 2 -> 3 advancement.
  await db.write((q) => q("update rock.ai_worker_control set stage = '2' where singleton = true"));
  await db.write((q) => q("update rock.ai_worker_control set stage = '3', expires_at = '2027-03-31T23:59:59+09:00' where singleton = true"));
  await db.write((q) => q('delete from rock.ai_environment_control where id = 1'));
  await assert.rejects(async () => { await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey })); },
    (e: any) => e?.status === 503 && e?.code === 'ENV_CONTROL_MISSING');
  await db.write((q) => q('insert into rock.ai_environment_control (id, runtime_stopped) values (1, false)'));

  // P1-03 + R2-01: Normal apply post-deal-lock expiry (assert delay hook ran!).
  let dealLockDelayHit = false;
  await db.write((q) => q("update rock.ai_worker_control set stage = '3', expires_at = clock_timestamp() + interval '200 milliseconds' where singleton = true"));
  const slowAfterDealLockDb = {
    read: appDb.read, close: appDb.close,
    write: async (fn: any) => appDb.write(async (q) => fn(async (sql: string, params?: unknown[]) => {
      const res = await q(sql, params);
      if (/from rock\.deal\b[\s\S]*for update/i.test(sql)) {
        dealLockDelayHit = true;
        await new Promise((r) => setTimeout(r, 280));
      }
      return res;
    })),
  } as unknown as Db;
  await assert.rejects(async () => { await runWithTenant(TENANT_B, () => applyProposal(slowAfterDealLockDb, bCtx, bPropId, { idempotencyKey: bKey })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_EXPIRED');
  assert.equal(dealLockDelayHit, true, 'post-deal-lock expiry delay hook must have executed');
  assert.equal((await db.read((q) => q('select status from rock.ai_change_proposal where id = $1', [bPropId]))).rows[0].status, 'open');

  // Apply succeeds at stage='3' with future expiry.
  await db.write((q) => q("update rock.ai_worker_control set stage = '3', expires_at = '2027-03-31T23:59:59+09:00' where singleton = true"));
  const applied = await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey }));
  assert.equal(applied.ok, true);
  assert.equal((await db.read((q) => q('select next_step from rock.deal where id = $1', [bDealId]))).rows[0].next_step, '提案で更新された手順');

  // R2-01: Idempotent replay expires AFTER existingApply lookup (assert delay hook ran!).
  let replayDelayHit = false;
  await db.write((q) => q("update rock.ai_worker_control set stage = '3', expires_at = clock_timestamp() + interval '200 milliseconds' where singleton = true"));
  const slowReplayDb = {
    read: appDb.read, close: appDb.close,
    write: async (fn: any) => appDb.write(async (q) => fn(async (sql: string, params?: unknown[]) => {
      const res = await q(sql, params);
      if (/from rock\.ai_proposal_apply\b/i.test(sql)) {
        replayDelayHit = true;
        await new Promise((r) => setTimeout(r, 280));
      }
      return res;
    })),
  } as unknown as Db;
  await assert.rejects(async () => { await runWithTenant(TENANT_B, () => applyProposal(slowReplayDb, bCtx, bPropId, { idempotencyKey: bKey })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_EXPIRED');
  assert.equal(replayDelayHit, true, 'idempotent replay delay hook must have executed');

  // Advance 3 -> awaiting_report monotonically and verify AI_WORKER_AWAITING_REPORT guard before ending trial.
  await db.write((q) => q("update rock.ai_worker_control set stage = 'awaiting_report', expires_at = '2027-03-31T23:59:59+09:00' where singleton = true"));
  const awaitingRes = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, runId: 'run-awaiting', env: BASE_ENV });
  assert.equal(awaitingRes.ok, false);
  if (!awaitingRes.ok) assert.equal(awaitingRes.code, 'AI_WORKER_AWAITING_REPORT');

  // End trial -> irreversible; AI worker refused AND replay at awaiting_report refused with AI_WORKER_TRIAL_ENDED.
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/end', { reason: 'Trial finished' })).status, 200);
  const afterEnd = await authenticateAndGuardAiWorkerRequest(db, { rawToken: activeTok, env: BASE_ENV });
  assert.equal(afterEnd.ok, false);
  if (!afterEnd.ok) assert.equal(afterEnd.code, 'AI_WORKER_TRIAL_ENDED');
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'Cannot resume' })).status, 409);
  await assert.rejects(async () => { await runWithTenant(TENANT_B, () => applyProposal(appDb, bCtx, bPropId, { idempotencyKey: bKey })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_ENDED');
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
    // P2-03: Hold FOR UPDATE on rock.ai_environment_control and prove non-trial DB apply + replay NEVER block on it!
    await cleanDb.write((q) => q('insert into rock.ai_environment_control (id, runtime_stopped) values (1, false) on conflict (id) do nothing'));
    let markEnvLocked!: () => void;
    let releaseEnvLock!: () => void;
    const envLocked = new Promise<void>((r) => { markEnvLocked = r; });
    const envGate = new Promise<void>((r) => { releaseEnvLock = r; });
    const envLockHolder = cleanDb.write(async (q) => {
      await q('select id from rock.ai_environment_control where id = 1 for update');
      markEnvLocked();
      await envGate;
    });
    try {
      await envLocked;
      const res = await runWithTenant(TENANT, () => applyProposal(cleanDb.app!, dirCtx, proposalId, { idempotencyKey: 'no-ctl-apply' }));
      assert.equal(res.ok, true);
      const replay = await runWithTenant(TENANT, () => applyProposal(cleanDb.app!, dirCtx, proposalId, { idempotencyKey: 'no-ctl-apply' }));
      assert.equal(replay.ok, true);
    } finally {
      releaseEnvLock();
      await envLockHolder;
    }
    assert.equal((await cleanDb.read((q) => q('select next_step from rock.deal where id = $1', [dealId]))).rows[0].next_step, '提案で更新された手順');
  } finally {
    await cleanDb.close();
  }
});
