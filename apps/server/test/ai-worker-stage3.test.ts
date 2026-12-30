import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { type Ctx } from '../src/access.ts';
import { runAiWorkerInitCli } from '../src/ai-worker-init-cli.ts';
import { runAiWorkerAdvanceStageCli } from '../src/ai-worker-stage-cli.ts';
import { runAiWorkerStopCli } from '../src/ai-worker-stop-cli.ts';
import { applyProposal, purgeProposals, rejectProposal, reviseProposal, updateControl } from '../src/modules/proposals.ts';
import { runProposalReconcileCli } from '../src/proposal-reconcile-cli.ts';
import { runProposalInvestigationCli } from '../src/proposal-investigate-cli.ts';
import { clearTestPolicyEnv, enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_ai_worker_stage3';
const USER_EXTRA_SALES = '00000000-0000-4000-8000-000300000095';
const USER_SHARED = '00000000-0000-4000-8000-000300000094';

const SAVED_ENV = new Map<string, string | undefined>();
const ENV_KEYS = [
  'ROCK_DB', 'ROCK_ENV', 'ROCK_AUTH_MODE', 'ROCK_PUBLIC_URL', 'ROCK_APPROVAL_ENGINE',
  'ROCK_P0_3_PROPOSALS_ENABLED', 'ROCK_P0_3_APPLY_ENABLED', 'ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED',
  'ROCK_AI_WORKER_ENABLED', 'ROCK_TENANT_ID',
  'ROCK_WEBHOOK_EGRESS_ENABLED', 'ROCK_EXTERNAL_SYNC_ENABLED',
  'ROCK_EXTERNAL_AI_ENABLED', 'ROCK_MCP_ENABLED',
  'ROCK_DATA_MODE', 'ROCK_SYNTHETIC_ONLY_APPROVER', 'ROCK_SYNTHETIC_ONLY_PURPOSE', 'ROCK_SYNTHETIC_ONLY_EXPIRES_AT',
] as const;

function applyEnv(over: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
let accountId: string;
let otherAccountId: string;
let workerToken: string;
let aiWorkerId: string;

const baseTrialEnv = () => ({
  ROCK_DB: DB,
  ROCK_ENV: 'test',
  ROCK_AUTH_MODE: 'dev',
  ROCK_PUBLIC_URL: 'http://127.0.0.1:8790',
  ROCK_APPROVAL_ENGINE: 'host',
  ROCK_P0_3_PROPOSALS_ENABLED: 'true',
  ROCK_P0_3_APPLY_ENABLED: 'true',
  ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'false',
  ROCK_AI_WORKER_ENABLED: 'true',
  ROCK_TENANT_ID: TENANT,
  ROCK_WEBHOOK_EGRESS_ENABLED: 'false',
  ROCK_EXTERNAL_SYNC_ENABLED: 'false',
  ROCK_EXTERNAL_AI_ENABLED: 'false',
  ROCK_MCP_ENABLED: 'false',
});

async function api(user: string, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'x-rock-user': user, ...extraHeaders };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(`/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) return { status: res.status, body: (await res.json()) as any, headers: res.headers };
  return { status: res.status, body: await res.text(), headers: res.headers };
}

async function agent(method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; token?: string } = {}) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${opts.token ?? workerToken}`,
    'x-rock-run-id': 'stage3-test-run',
    ...(opts.headers ?? {}),
  };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(`/api/agent/v1${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, body: (await res.json()) as any, headers: res.headers };
}

async function resetUsageBuckets() {
  await db.write((q) => q('delete from rock.ai_worker_usage where tenant_id = $1', [TENANT]));
}

async function createStalledDeal(ownerId: string, name: string) {
  return (await db.write((q) => q(
    `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, owner_id, last_contact_at)
     values ($1, $2, $3, 'discovery', 500000, current_date + 30, '初期の次の一手', $4, clock_timestamp() - interval '30 days')
     returning id`,
    [TENANT, accountId, name, ownerId],
  ))).rows[0].id as string;
}

async function createDealDoc(dealId: string, ownerId: string, title: string, text: string) {
  return (await db.write((q) => q(
    `insert into rock.note_document (tenant_id, deal_id, title, doc, version, created_by, updated_by)
     values ($1, $2, $3, $4::jsonb, 1, $5, $5) returning id`,
    [TENANT, dealId, title, JSON.stringify({ id: 'd', version: 1, title, blocks: [{ id: 'b1', type: 'paragraph', content: [{ type: 'text', text }] }] }), ownerId],
  ))).rows[0].id as string;
}

async function createDealActivity(dealId: string, actorId: string, kind: 'note' | 'call' | 'meeting' | 'email', body: string) {
  return Number((await db.write((q) => q(
    `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body)
     values ($1, $2, $3, $4, $5) returning id`,
    [TENANT, dealId, actorId, kind, body],
  ))).rows[0].id);
}

async function submitDraft(
  dealId: string,
  effectKind: 'deal.update' | 'task.create',
  proposedValues: Record<string, unknown>,
  idemKey: string,
  citedRefs?: string[],
) {
  const ctxRes = await agent('GET', `/deals/${dealId}/context`);
  assert.equal(ctxRes.status, 200, JSON.stringify(ctxRes.body));
  const useCited = citedRefs ?? (ctxRes.body.documents[0] ? [`note_document:${ctxRes.body.documents[0].id}`] : []);
  const sub = await agent('POST', '/drafts', {
    headers: { 'Idempotency-Key': idemKey },
    body: { dealId, effectKind, proposedValues, contextId: ctxRes.body.contextId, citedRefs: useCited },
  });
  assert.equal(sub.status, 201, JSON.stringify(sub.body));
  return { draftId: sub.body.draftId as string, contextId: ctxRes.body.contextId as string, ctx: ctxRes.body };
}

function humanCtx(userId: string, opts: { isAdmin?: boolean; roles?: ('rep' | 'manager' | 'admin')[] } = {}): Ctx {
  return {
    tenantId: TENANT,
    userId,
    isAdmin: opts.isAdmin ?? false,
    roles: opts.roles ?? ['rep'],
    authMethod: 'oidc',
  };
}

/** Polls pg_locks/pg_stat_activity until a real lock waiter exists (no fixed sleeps). */
async function waitForLockWaiter(targetPid: number, timeoutMs = 4000): Promise<number> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await db.read((q) => q(
      `select pid from pg_stat_activity
        where datname = current_database()
          and wait_event_type = 'Lock'
          and pid <> $1`,
      [targetPid],
    ));
    if (r.rows.length > 0) return Number(r.rows[0].pid);
    await new Promise((res) => setTimeout(res, 15));
  }
  throw new Error('timed out waiting for DB lock waiter');
}

async function applyAsOwner(userId: string, draftId: string, idempotencyKey: string, opts: { isAdmin?: boolean; roles?: ('rep' | 'manager' | 'admin')[] } = {}) {
  return runWithTenant(TENANT, () => applyProposal(db.app!, humanCtx(userId, opts), draftId, { idempotencyKey }));
}

async function setNextStepDeny(overrides: Record<string, unknown>) {
  await db.write((q) => q(
    `insert into rock.access_policy_override (tenant_id, overrides, policy_revision)
     values ($1, $2::jsonb, 1)
     on conflict (tenant_id) do update set overrides = excluded.overrides, policy_revision = rock.access_policy_override.policy_revision + 1`,
    [TENANT, JSON.stringify(overrides)],
  ));
}

async function clearAccessPolicy() {
  await db.write((q) => q('delete from rock.access_policy_override where tenant_id = $1', [TENANT]));
}

before(async () => {
  for (const k of ENV_KEYS) SAVED_ENV.set(k, process.env[k]);
  applyEnv(baseTrialEnv());
  enableSyntheticTestPolicy();
  await setup(DB, true);
  db = openDb(DB);
  const accs = (await db.read((q) => q('select id from rock.account where tenant_id = $1 and archived_at is null order by id limit 2', [TENANT]))).rows;
  accountId = String(accs[0].id);
  otherAccountId = String(accs[1].id);
  const repRoleId = (await db.read((q) => q('select id from rock.sales_role where tenant_id = $1 and not is_admin order by sort desc limit 1', [TENANT]))).rows[0].id as string;
  await db.write((q) => q(
    `insert into rock.app_user (id, tenant_id, role_id, name, email, title, active, sort)
     values ($1,$2,$3,'交代先営業','extra-sales@rock.example','営業',true,97),
            ($4,$2,$3,'共有先営業','shared-sales@rock.example','営業',true,96)`,
    [USER_EXTRA_SALES, TENANT, repRoleId, USER_SHARED],
  ));

  await runAiWorkerInitCli(['--tenant-id', TENANT], { ROCK_DB: DB });
  await runAiWorkerAdvanceStageCli(['--tenant-id', TENANT, '--to', '2', '--actor-id', USER.director, '--reason', 'stage3 test setup'], { ROCK_DB: DB });
  await runAiWorkerAdvanceStageCli(['--tenant-id', TENANT, '--to', '3', '--actor-id', USER.director, '--reason', 'stage3 test setup'], { ROCK_DB: DB });
  const dirCtx = humanCtx(USER.director, { isAdmin: true, roles: ['rep', 'manager', 'admin'] });
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: true, reasonCode: 'STAGE3_TEST' }));
  app = createApp(db);

  const reg = await api(USER.director, 'POST', '/admin/ai-worker', {
    name: 'AI段階3検証担当', sponsorUserId: USER.director,
    registeredExpiresAt: new Date(Date.now() + 30 * 86400_000).toISOString(),
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  aiWorkerId = String(reg.body.id);
  assert.equal((await api(USER.director, 'PUT', '/admin/ai-worker/assignments', { salesUserIds: [USER.aoki, USER_EXTRA_SALES] })).status, 200);
  const tok = await api(USER.director, 'POST', '/admin/ai-worker/token', { ttlDays: 14 });
  assert.equal(tok.status, 201, JSON.stringify(tok.body));
  workerToken = String(tok.body.token);
});

after(async () => {
  clearTestPolicyEnv();
  for (const [k, v] of SAVED_ENV.entries()) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await db.close();
});

test('Stage 3 [16]: premise changes (owner A->B->A, doc/archive, activity, contact, account merge) block apply; deal.update and task.create coexist', async () => {
  await resetUsageBuckets();

  // Owner A -> B -> A must STILL block both deal.update and task.create
  const dOwner = await createStalledDeal(USER.aoki, 'AC16担当者往復');
  const du1 = await submitDraft(dOwner, 'deal.update', { next_step: '往復テスト案' }, 'ac16-owner-du');
  const tc1 = await submitDraft(dOwner, 'task.create', { title: '往復タスク案' }, 'ac16-owner-tc');
  await db.write(async (q) => {
    await q('update rock.deal set owner_id = $2, version = version + 1 where id = $1', [dOwner, USER_EXTRA_SALES]);
    await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, old_value, new_value) values ($1,$2,$3,'owner',$4,$5)", [TENANT, dOwner, USER.director, USER.aoki, USER_EXTRA_SALES]);
    await q('update rock.deal set owner_id = $2, version = version + 1 where id = $1', [dOwner, USER.aoki]);
    await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, old_value, new_value) values ($1,$2,$3,'owner',$4,$5)", [TENANT, dOwner, USER.director, USER_EXTRA_SALES, USER.aoki]);
  });
  const rDu1 = await applyAsOwner(USER.aoki, du1.draftId, 'ac16-apply-owner-du');
  assert.equal(rDu1.ok, false);
  assert.equal((rDu1 as any).status, 409);
  const rTc1 = await applyAsOwner(USER.aoki, tc1.draftId, 'ac16-apply-owner-tc');
  assert.equal(rTc1.ok, false);
  assert.equal((rTc1 as any).status, 409);

  // Document update, activity addition, contact timestamp update, and account_id merge each block apply
  for (const [label, mutate] of [
    ['doc-update', async (_dealId: string, docId: string) => {
      await db.write((q) => q('update rock.note_document set version = version + 1 where id = $1', [docId]));
    }],
    ['doc-archive', async (_dealId: string, docId: string) => {
      await db.write((q) => q('update rock.note_document set archived_at = clock_timestamp() where id = $1', [docId]));
    }],
    ['activity-add', async (dealId: string) => {
      await createDealActivity(dealId, USER.aoki, 'note', '追加活動');
    }],
    ['contact-touch', async (dealId: string) => {
      await db.write((q) => q('update rock.deal set last_contact_at = clock_timestamp() where id = $1', [dealId]));
    }],
    ['account-merge', async (dealId: string) => {
      await db.write((q) => q('update rock.deal set account_id = $2 where id = $1', [dealId, otherAccountId]));
    }],
  ] as const) {
    const dealId = await createStalledDeal(USER.aoki, `AC16-${label}`);
    const docId = await createDealDoc(dealId, USER.aoki, `議事録-${label}`, '元の本文');
    const du = await submitDraft(dealId, 'deal.update', { next_step: `更新案-${label}` }, `ac16-${label}-du`);
    const tc = await submitDraft(dealId, 'task.create', { title: `タスク案-${label}` }, `ac16-${label}-tc`);
    await mutate(dealId, docId);
    const resDu = await applyAsOwner(USER.aoki, du.draftId, `ac16-apply-${label}-du`).catch((e) => ({ ok: false as const, status: e?.status, code: e?.code }));
    assert.equal(resDu.ok, false, `${label} deal.update must conflict`);
    assert.equal((resDu as any).status, 409);
    if (label === 'doc-archive') assert.equal((resDu as any).code, 'EVIDENCE_UNAVAILABLE');
    const resTc = await applyAsOwner(USER.aoki, tc.draftId, `ac16-apply-${label}-tc`).catch((e) => ({ ok: false as const, status: e?.status, code: e?.code }));
    assert.equal(resTc.ok, false, `${label} task.create must conflict`);
    assert.equal((resTc as any).status, 409);
    if (label === 'doc-archive') assert.equal((resTc as any).code, 'EVIDENCE_UNAVAILABLE');
  }

  // Applying deal.update first MUST allow task.create (same snapshot) to still apply cleanly + ai_draft event check [L]
  const dBoth = await createStalledDeal(USER.aoki, 'AC16両方確定');
  await createDealDoc(dBoth, USER.aoki, '両方確定議事録', '本文');
  const duBoth = await submitDraft(dBoth, 'deal.update', { next_step: '先に確定する次の一手' }, 'ac16-both-du');
  const tcBoth = await submitDraft(dBoth, 'task.create', { title: '後から確定するタスク' }, 'ac16-both-tc');
  const appliedDu = await applyAsOwner(USER.aoki, duBoth.draftId, 'ac16-both-apply-du');
  assert.equal(appliedDu.ok, true, JSON.stringify(appliedDu));
  const appliedTc = await applyAsOwner(USER.aoki, tcBoth.draftId, 'ac16-both-apply-tc');
  assert.equal(appliedTc.ok, true, JSON.stringify(appliedTc));

  // Verify ai_draft history events [L]: exactly 1 per apply, no draft values in body, excluded from fingerprint
  const aiEvents = (await db.read((q) => q(
    "select id, kind, body, old_value, new_value from rock.deal_event where tenant_id = $1 and deal_id = $2 and kind = 'ai_draft' order by id",
    [TENANT, dBoth],
  ))).rows;
  assert.equal(aiEvents.length, 2);
  for (const ev of aiEvents) {
    assert.equal(String(ev.body).includes('先に確定する次の一手'), false);
    assert.equal(String(ev.body).includes('後から確定するタスク'), false);
    assert.equal(ev.old_value, null);
    assert.equal(ev.new_value, null);
  }

  // Verify timeline.ts renders ai_draft with dedicated eventType/summary (NOT generic fallback)
  const tl = await api(USER.aoki, 'GET', `/deals/${dBoth}/timeline`);
  assert.equal(tl.status, 200);
  const aiEntry = tl.body.entries.find((e: any) => e.eventType === 'rock.ai_draft');
  assert.ok(aiEntry, 'timeline must emit rock.ai_draft entry');
  assert.equal(aiEntry.summary, 'AI下書きを確定しました');
  assert.notEqual(aiEntry.summary, '活動を記録しました');
});

test('Stage 3 [17, G, N]: owner-only access (manager/shared/admin/prev owner 404), post-revision handover, and zero leak into general APIs', async () => {
  await resetUsageBuckets();
  const dealId = await createStalledDeal(USER.aoki, 'AC17権限と交代');
  await createDealDoc(dealId, USER.aoki, '権限検証議事録', '本文');
  await db.write((q) => q(
    `insert into rock.deal_team_member (tenant_id, deal_id, user_id, role, access_level, created_by)
     values ($1, $2, $3, 'support', 'write', $4)`,
    [TENANT, dealId, USER_SHARED, USER.director],
  ));
  const draft = await submitDraft(dealId, 'deal.update', { next_step: '権限検証案' }, 'ac17-draft');

  // Manager (east), shared user, and admin (director) all receive 404 on every endpoint.
  for (const nonOwner of [USER.east, USER_SHARED, USER.director]) {
    assert.equal((await api(nonOwner, 'GET', `/deals/${dealId}/agent-drafts`)).status, 404);
    assert.equal((await api(nonOwner, 'GET', `/proposals/${draft.draftId}`)).status, 404);
    assert.equal((await api(nonOwner, 'POST', `/proposals/${draft.draftId}/revision`, { proposedValues: { next_step: '侵入' } })).status, 404);
    assert.equal((await api(nonOwner, 'POST', `/proposals/${draft.draftId}/reject`, {})).status, 404);
    await assert.rejects(
      async () => { await applyAsOwner(nonOwner, draft.draftId, `non-owner-${nonOwner}`); },
      (e: any) => e?.status === 404,
    );
  }

  // Condition N: agent draft counts live ONLY on /agent-drafts/counts, never on /deals, /deals/query, /v1/deals, /views, /search, /exports, or outbox_event.
  const ownerCounts = await api(USER.aoki, 'GET', '/agent-drafts/counts');
  assert.equal(ownerCounts.status, 200);
  assert.equal(ownerCounts.body.enabled, true);
  assert.equal(ownerCounts.body.counts[dealId], 1);
  const mgrCounts = await api(USER.east, 'GET', '/agent-drafts/counts');
  assert.equal(mgrCounts.body.counts[dealId], undefined);
  const dealRes = await api(USER.aoki, 'GET', `/deals/${dealId}`);
  assert.equal(JSON.stringify(dealRes.body).includes('権限検証案'), false);
  assert.equal('agentDraftCount' in dealRes.body, false);
  const queryRes = await api(USER.aoki, 'POST', '/views/query', { objectType: 'deal', page: 1, pageSize: 25 });
  assert.equal(queryRes.status, 200);
  assert.equal(JSON.stringify(queryRes.body).includes('権限検証案'), false);
  assert.equal(JSON.stringify(queryRes.body).includes('agentDraft'), false);
  const viewsRes = await api(USER.aoki, 'GET', '/views?entity=deal');
  assert.equal(JSON.stringify(viewsRes.body).includes('権限検証案'), false);
  const prevPubApi = process.env.ROCK_PUBLIC_API_ENABLED;
  const prevMcp = process.env.ROCK_MCP_ENABLED;
  process.env.ROCK_PUBLIC_API_ENABLED = 'true';
  process.env.ROCK_MCP_ENABLED = 'true';
  try {
    const pubTok = await api(USER.director, 'POST', '/tokens', { name: 'stage3-n-check', userId: USER.aoki, scopes: ['api:read'], expiresInDays: 7 });
    assert.equal(pubTok.status, 201, JSON.stringify(pubTok.body));
    const v1Deals = await app.request('/api/v1/deals', { headers: { authorization: `Bearer ${pubTok.body.token}` } });
    assert.equal(v1Deals.status, 200);
    const v1Body = await v1Deals.text();
    assert.equal(v1Body.includes('権限検証案'), false);
    assert.equal(v1Body.includes('agentDraft'), false);
  } finally {
    if (prevPubApi === undefined) delete process.env.ROCK_PUBLIC_API_ENABLED;
    else process.env.ROCK_PUBLIC_API_ENABLED = prevPubApi;
    if (prevMcp === undefined) delete process.env.ROCK_MCP_ENABLED;
    else process.env.ROCK_MCP_ENABLED = prevMcp;
  }
  const searchRes = await api(USER.aoki, 'GET', '/search?q=権限検証案');
  assert.equal(JSON.stringify(searchRes.body).includes('権限検証案'), false);
  const csvRes = await api(USER.director, 'GET', '/exports/deals');
  assert.equal(String(csvRes.body).includes('権限検証案'), false);
  const outboxLeaks = (await db.read((q) => q(
    "select count(*)::int as n from rock.outbox_event where tenant_id = $1 and payload::text like '%権限検証案%'",
    [TENANT],
  ))).rows[0].n;
  assert.equal(outboxLeaks, 0);

  // Condition G: owner revises the draft, then ownership moves to USER_EXTRA_SALES.
  // Only the new owner can see and close it (as conflict); previous owner who revised gets 404.
  const rev = await api(USER.aoki, 'POST', `/proposals/${draft.draftId}/revision`, { proposedValues: { next_step: '人修正後の案' } });
  assert.equal(rev.status, 201, JSON.stringify(rev.body));
  const revId = String(rev.body.proposal.id);

  await db.write(async (q) => {
    await q('update rock.deal set owner_id = $2, version = version + 1 where id = $1', [dealId, USER_EXTRA_SALES]);
    await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, old_value, new_value) values ($1,$2,$3,'owner',$4,$5)", [TENANT, dealId, USER.director, USER.aoki, USER_EXTRA_SALES]);
  });

  assert.equal((await api(USER.aoki, 'GET', `/deals/${dealId}/agent-drafts`)).status, 404);
  assert.equal((await api(USER.aoki, 'GET', `/proposals/${revId}`)).status, 404);
  assert.equal((await api(USER.aoki, 'POST', `/proposals/${revId}/reject`, {})).status, 404);

  const newOwnerList = await api(USER_EXTRA_SALES, 'GET', `/deals/${dealId}/agent-drafts`);
  assert.equal(newOwnerList.status, 200);
  const item = newOwnerList.body.drafts.find((d: any) => d.id === revId);
  assert.ok(item);
  assert.equal(item.premiseChanged, true);
  const closed = await api(USER_EXTRA_SALES, 'POST', `/proposals/${revId}/reject`, {});
  assert.equal(closed.status, 200);
  assert.equal(closed.body.outcome, 'conflict');
  assert.equal(closed.body.proposal.status, 'conflict');
});

test('Stage 3 [18, K, M]: archived uncited returnedRef hides values across ALL states (incl replay) after context purge; tamper rejected; replay ignores new activity', async () => {
  await resetUsageBuckets();
  const dealId = await createStalledDeal(USER.aoki, 'AC18根拠非表示');
  const citedDocId = await createDealDoc(dealId, USER.aoki, '挙げた議事録', '挙げた本文秘密');
  const uncitedDocId = await createDealDoc(dealId, USER.aoki, '挙げていない議事録', '未引用本文秘密');
  const draft = await submitDraft(dealId, 'deal.update', { next_step: '根拠テストの次の一手' }, 'ac18-draft', [`note_document:${citedDocId}`]);

  // Condition M: tampered generator / evidence rejected with 422 on BOTH revise and apply without changing status
  const origRow = (await db.read((q) => q('select generator, evidence from rock.ai_change_proposal where id = $1', [draft.draftId]))).rows[0];
  const tamperRow = async (gen: unknown, ev: unknown) => {
    await db.write(async (q) => {
      await q('alter table rock.ai_change_proposal disable trigger ai_change_proposal_guard_update');
      try {
        await q('update rock.ai_change_proposal set generator = $2::jsonb, evidence = $3::jsonb where id = $1', [draft.draftId, JSON.stringify(gen), JSON.stringify(ev)]);
      } finally {
        await q('alter table rock.ai_change_proposal enable trigger ai_change_proposal_guard_update');
      }
    });
  };
  try {
    await tamperRow({ ...origRow.generator, schemaVersion: 2 }, origRow.evidence);
    assert.equal((await api(USER.aoki, 'POST', `/proposals/${draft.draftId}/revision`, { proposedValues: { next_step: '改ざん修正試行' } })).status, 422);
    await assert.rejects(
      async () => { await applyAsOwner(USER.aoki, draft.draftId, 'ac18-tamper-gen'); },
      (e: any) => e?.status === 422 && e?.code === 'INVALID_VALUE',
    );
    await tamperRow(origRow.generator, { ...origRow.evidence, extraKey: true });
    const revTamperEv = await api(USER.aoki, 'POST', `/proposals/${draft.draftId}/revision`, { proposedValues: { next_step: '根拠改ざん試行' } });
    assert.equal(revTamperEv.status, 422);
    assert.equal(revTamperEv.body.code, 'INVALID_EVIDENCE');
    await assert.rejects(
      async () => { await applyAsOwner(USER.aoki, draft.draftId, 'ac18-tamper-ev'); },
      (e: any) => e?.status === 422 && e?.code === 'INVALID_EVIDENCE',
    );
  } finally {
    await tamperRow(origRow.generator, origRow.evidence);
  }
  assert.equal((await db.read((q) => q('select status from rock.ai_change_proposal where id = $1', [draft.draftId]))).rows[0].status, 'open');

  // Apply cleanly, add a new activity afterwards, then verify idempotent replay STILL succeeds without fingerprint mismatch [K]
  const applied = await applyAsOwner(USER.aoki, draft.draftId, 'ac18-apply-key');
  assert.equal(applied.ok, true);
  await createDealActivity(dealId, USER.aoki, 'note', '確定後の追加活動');
  const replay = await applyAsOwner(USER.aoki, draft.draftId, 'ac18-apply-key');
  assert.equal(replay.ok, true);
  assert.equal((replay as any).body.idempotentReplay, true);

  // Delete ai_worker_context (simulate 24h expiry) and archive the UNCITED doc -> ALL reads & replay must hide values and refs!
  await db.write((q) => q('delete from rock.ai_worker_context where tenant_id = $1 and deal_id = $2', [TENANT, dealId]));
  await db.write((q) => q('update rock.note_document set archived_at = now() where id = $1', [uncitedDocId]));

  const listAfter = await api(USER.aoki, 'GET', `/deals/${dealId}/agent-drafts`);
  const dAfter = listAfter.body.drafts.find((d: any) => d.id === draft.draftId);
  assert.equal(dAfter.evidenceVisible, false);
  assert.equal(dAfter.baseValues, null);
  assert.equal(dAfter.proposedValues, null);
  assert.deepEqual(dAfter.evidenceRefs, []);
  const detailAfter = await api(USER.aoki, 'GET', `/proposals/${draft.draftId}`);
  assert.equal(detailAfter.body.evidenceVisible, false);
  assert.equal(detailAfter.body.proposedValues, null);
  const replayAfterArchive = await applyAsOwner(USER.aoki, draft.draftId, 'ac18-apply-key');
  assert.equal(replayAfterArchive.ok, true);
  assert.equal((replayAfterArchive as any).body.proposal.evidenceVisible, false);
  assert.equal((replayAfterArchive as any).body.proposal.proposedValues, null);
  assert.deepEqual((replayAfterArchive as any).body.proposal.evidenceRefs, []);

  // Replay denied with 404 after ownership handover even for original applier [K]
  await db.write((q) => q('update rock.deal set owner_id = $2, version = version + 1 where id = $1', [dealId, USER_EXTRA_SALES]));
  await assert.rejects(
    async () => { await applyAsOwner(USER.aoki, draft.draftId, 'ac18-apply-key'); },
    (e: any) => e?.status === 404,
  );
  // Suppress unused warning
  assert.ok(citedDocId);
});

test('Stage 3 [19, H, I, 21]: 2x human revision lineage, reject vs conflict cooldown, next_step deny (rep/manager), reconcile/investigate CLI, and purge', async () => {
  await resetUsageBuckets();
  const dealId = await createStalledDeal(USER.aoki, 'AC19修正とCLI');
  await createDealDoc(dealId, USER.aoki, '修正議事録', '修正用本文');
  const root = await submitDraft(dealId, 'task.create', { title: '元のタスク', priority: 'normal', kind: 'todo' }, 'ac19-task');
  const origRow = (await db.read((q) => q('select generator, evidence, expires_at from rock.ai_change_proposal where id = $1', [root.draftId]))).rows[0];

  // Revise twice -> generator, evidence, expires_at, and cumulative humanEditedFields stay intact
  const r1 = await api(USER.aoki, 'POST', `/proposals/${root.draftId}/revision`, { proposedValues: { title: '修正1タスク', priority: 'normal', kind: 'todo' } });
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  const r2 = await api(USER.aoki, 'POST', `/proposals/${r1.body.proposal.id}/revision`, { proposedValues: { title: '修正1タスク', priority: 'high', kind: 'todo' } });
  assert.equal(r2.status, 201, JSON.stringify(r2.body));
  const rev2Id = String(r2.body.proposal.id);
  const rev2Row = (await db.read((q) => q('select generator, evidence, expires_at, human_edited_fields from rock.ai_change_proposal where id = $1', [rev2Id]))).rows[0];
  assert.deepEqual(rev2Row.generator, origRow.generator);
  assert.deepEqual(rev2Row.evidence, origRow.evidence);
  assert.equal(new Date(rev2Row.expires_at).getTime(), new Date(origRow.expires_at).getTime());
  assert.deepEqual([...rev2Row.human_edited_fields].sort(), ['priority', 'title']);

  // New agent draft submission must NOT replace human revision, and rule proposals must NOT replace agent drafts (AC 19)
  const ctxAc19 = await agent('GET', `/deals/${dealId}/context`);
  assert.equal(ctxAc19.status, 200);
  const blockedOverwrite = await agent('POST', '/drafts', {
    headers: { 'Idempotency-Key': 'ac19-overwrite-attempt' },
    body: { dealId, effectKind: 'task.create', proposedValues: { title: '上書き試行' }, contextId: ctxAc19.body.contextId, citedRefs: [] },
  });
  assert.equal(blockedOverwrite.status, 409);
  assert.ok(['HUMAN_REVISION_EXISTS', 'DRAFT_ALREADY_OPEN'].includes(blockedOverwrite.body.code), JSON.stringify(blockedOverwrite.body));
  assert.equal((await db.read((q) => q('select status from rock.ai_change_proposal where id = $1', [rev2Id]))).rows[0].status, 'open');

  const ruleCoexist = await api(USER.aoki, 'POST', `/deals/${dealId}/proposals`, { text: '次回: ルール共存確認タスクを作成する' });
  assert.equal(ruleCoexist.status, 201, JSON.stringify(ruleCoexist.body));
  assert.equal((await db.read((q) => q('select status from rock.ai_change_proposal where id = $1', [rev2Id]))).rows[0].status, 'open');
  const ruleIds = (ruleCoexist.body.openProposals ?? []).map((p: any) => String(p.id));
  assert.equal(ruleIds.includes(rev2Id), false);

  // Apply revised task -> reconcile CLI reports 0 discrepancies, investigate CLI shows agent metadata + ai_draft event
  const appTask = await applyAsOwner(USER.aoki, rev2Id, 'ac19-apply-task');
  assert.equal(appTask.ok, true, JSON.stringify(appTask));
  const rec = await runProposalReconcileCli(['--tenant-id', TENANT], { ROCK_DB: DB });
  assert.equal(rec.ok, true, JSON.stringify(rec.discrepancies));
  assert.equal(rec.discrepancies.length, 0);

  const inv = await runProposalInvestigationCli(
    ['--tenant-id', TENANT, '--requested-by', USER.director, '--approval-ref', 'PO-INV-20261230-01', '--target-id', rev2Id, '--expires-at', new Date(Date.now() + 3600_000).toISOString()],
    { ROCK_DB: DB },
  );
  assert.equal(inv.aiWorkerId, aiWorkerId);
  assert.equal(inv.evidenceVisible, true);
  assert.ok(inv.historyEvents.some((e) => e.kind === 'ai_draft'));

  // Condition H: rejecting unchanged draft triggers 'rejected' + 14-day cooldown; closing stale draft triggers 'conflict' + NO cooldown
  const dH1 = await createStalledDeal(USER.aoki, 'AC-H-却下');
  const h1 = await submitDraft(dH1, 'deal.update', { next_step: '却下テスト案' }, 'ac-h-1');
  const rej1 = await api(USER.aoki, 'POST', `/proposals/${h1.draftId}/reject`, {});
  assert.equal(rej1.status, 200);
  assert.equal(rej1.body.outcome, 'rejected');
  const ctxH1 = await agent('GET', `/deals/${dH1}/context`);
  const blockedH1 = await agent('POST', '/drafts', {
    headers: { 'Idempotency-Key': 'ac-h-1-after' },
    body: { dealId: dH1, effectKind: 'deal.update', proposedValues: { next_step: '再送信案' }, contextId: ctxH1.body.contextId, citedRefs: [] },
  });
  assert.equal(blockedH1.status, 409);
  assert.equal(blockedH1.body.code, 'DRAFT_COOLDOWN_ACTIVE');

  const dH2 = await createStalledDeal(USER.aoki, 'AC-H-前提変更');
  const h2 = await submitDraft(dH2, 'deal.update', { next_step: '前提変更案' }, 'ac-h-2');
  await createDealActivity(dH2, USER.aoki, 'note', '前提変更活動');
  const cls2 = await api(USER.aoki, 'POST', `/proposals/${h2.draftId}/reject`, {});
  assert.equal(cls2.status, 200);
  assert.equal(cls2.body.outcome, 'conflict');
  const h2Next = await submitDraft(dH2, 'deal.update', { next_step: '次の下書き案' }, 'ac-h-2-next');
  assert.ok(h2Next.draftId);

  // Condition I: denying Deal.next_step for rep-only OR manager-only hides value and blocks revise/apply on open draft
  const dI = await createStalledDeal(USER.aoki, 'AC-I-項目制限');
  const draftI = await submitDraft(dI, 'deal.update', { next_step: '隠れる次の一手' }, 'ac-i-1');
  try {
    for (const ov of [{ rep: { denyFields: { Deal: ['next_step'] } } }, { manager: { denyFields: { Deal: ['next_step'] } } }]) {
      await setNextStepDeny(ov);
      const listI = await api(USER.aoki, 'GET', `/deals/${dI}/agent-drafts`);
      const itemI = listI.body.drafts.find((x: any) => x.id === draftI.draftId);
      assert.equal(itemI.fieldRestricted, true);
      assert.equal(itemI.proposedValues, null);
      assert.equal(itemI.baseValues, null);
      assert.equal((await api(USER.aoki, 'POST', `/proposals/${draftI.draftId}/revision`, { proposedValues: { next_step: '書込試行' } })).status, 409);
      await assert.rejects(
        async () => { await applyAsOwner(USER.aoki, draftI.draftId, `ac-i-${Object.keys(ov)[0]}`); },
        (e: any) => e?.status === 409 && e?.code === 'FIELD_RESTRICTED',
      );
    }
  } finally {
    await clearAccessPolicy();
  }

  // Condition 21: purgeProposals sweeps 2-revision lineage (root + r1 + r2) + rejected 30-day draft + idempotency records after retention_until passes
  await db.write(async (q) => {
    await q('alter table rock.ai_change_proposal disable trigger ai_change_proposal_guard_update');
    try {
      await q(
        `update rock.ai_change_proposal set retention_until = clock_timestamp() - interval '1 day'
          where tenant_id = $1 and id = any($2::uuid[])`,
        [TENANT, [rev2Id, h1.draftId]],
      );
    } finally {
      await q('alter table rock.ai_change_proposal enable trigger ai_change_proposal_guard_update');
    }
  });
  const dirCtx = humanCtx(USER.director, { isAdmin: true, roles: ['rep', 'manager', 'admin'] });
  const purged = await purgeProposals(db, dirCtx);
  assert.ok(purged.purged >= 4, JSON.stringify(purged));
  const left = (await db.read((q) => q(
    'select id, proposed_values, evidence, payload_purged_at from rock.ai_change_proposal where id = any($1::uuid[])',
    [[root.draftId, r1.body.proposal.id, rev2Id, h1.draftId]],
  ))).rows;
  assert.equal(left.every((r) => r.proposed_values === null && r.evidence === null && r.payload_purged_at !== null), true);
  assert.equal((await db.read((q) => q('select count(*)::int as n from rock.ai_worker_idempotency where proposal_id = $1', [root.draftId]))).rows[0].n, 0);
});

test('Stage 3 [20, J, O, 22]: normal stop allows apply; incident stop blocks apply/revise; post-lock 7-day expiry; real lock-wait retryable 503; awaiting_report blocks all applies', async () => {
  await resetUsageBuckets();
  const dStop = await createStalledDeal(USER.aoki, 'AC20停止検証');
  const draftStop = await submitDraft(dStop, 'deal.update', { next_step: '停止テスト案' }, 'ac20-stop');

  // Normal stop: human CAN apply!
  await runAiWorkerStopCli(['--tenant-id', TENANT, '--actor-id', USER.director, '--stop-kind', 'normal', '--reason', 'normal stop test'], { ROCK_DB: DB });
  const normalApply = await applyAsOwner(USER.aoki, draftStop.draftId, 'ac20-normal-apply');
  assert.equal(normalApply.ok, true, JSON.stringify(normalApply));

  // Resume normal stop cleanly so we can test incident stop
  const dirCtx = humanCtx(USER.director, { isAdmin: true, roles: ['rep', 'manager', 'admin'] });
  assert.equal((await api(USER.director, 'POST', '/admin/ai-worker/resume', { reason: 'resume for incident test' })).status, 200);

  // Condition J (1): draft expires while waiting on deal lock -> returns 410 PROPOSAL_EXPIRED and commits expired status
  const dExp = await createStalledDeal(USER.aoki, 'AC-J-期限またぎ');
  const draftExp = await submitDraft(dExp, 'deal.update', { next_step: '期限テスト案' }, 'ac-j-exp');
  await db.write(async (q) => {
    await q('alter table rock.ai_change_proposal disable trigger ai_change_proposal_guard_update');
    try {
      await q(`update rock.ai_change_proposal set expires_at = clock_timestamp() + interval '150 milliseconds' where id = $1`, [draftExp.draftId]);
    } finally {
      await q('alter table rock.ai_change_proposal enable trigger ai_change_proposal_guard_update');
    }
  });
  let holderPid = 0;
  let releaseLock!: () => void;
  const lockReleased = new Promise<void>((res) => { releaseLock = res; });
  const holderDone = db.write(async (q) => {
    holderPid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
    await q('select id from rock.deal where id = $1 for update', [dExp]);
    await lockReleased;
  });
  while (!holderPid) await new Promise((res) => setTimeout(res, 10));
  const applyPromise = applyAsOwner(USER.aoki, draftExp.draftId, 'ac-j-apply');
  await waitForLockWaiter(holderPid);
  await new Promise((res) => setTimeout(res, 220));
  releaseLock();
  await holderDone;
  const expRes = await applyPromise;
  assert.equal(expRes.ok, false);
  assert.equal((expRes as any).status, 410);
  assert.equal((expRes as any).code, 'PROPOSAL_EXPIRED');

  // Condition J (2): trial expires while waiting on deal lock -> returns 409 AI_WORKER_TRIAL_EXPIRED and 0 applies
  const dTrialExp = await createStalledDeal(USER.aoki, 'AC-J-試行期限またぎ');
  const draftTrialExp = await submitDraft(dTrialExp, 'deal.update', { next_step: '試行期限テスト案' }, 'ac-j-trial-exp');
  const origTrialExp = (await db.read((q) => q('select expires_at from rock.ai_worker_control where tenant_id = $1 and singleton = true', [TENANT]))).rows[0].expires_at;
  try {
    await db.write((q) => q(`update rock.ai_worker_control set expires_at = clock_timestamp() + interval '150 milliseconds' where tenant_id = $1 and singleton = true`, [TENANT]));
    let thPid = 0;
    let releaseTrialLock!: () => void;
    const trialLockReleased = new Promise<void>((res) => { releaseTrialLock = res; });
    const trialHolderDone = db.write(async (q) => {
      thPid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      await q('select id from rock.deal where id = $1 for update', [dTrialExp]);
      await trialLockReleased;
    });
    while (!thPid) await new Promise((res) => setTimeout(res, 10));
    const trialApplyProm = applyAsOwner(USER.aoki, draftTrialExp.draftId, 'ac-j-trial-apply').catch((e) => e);
    await waitForLockWaiter(thPid);
    await new Promise((res) => setTimeout(res, 220));
    releaseTrialLock();
    await trialHolderDone;
    const trialExpErr = await trialApplyProm;
    assert.equal((trialExpErr as any)?.status, 409, String(trialExpErr));
    assert.equal((trialExpErr as any)?.code, 'AI_WORKER_TRIAL_EXPIRED');
    assert.equal((await db.read((q) => q('select count(*)::int as n from rock.ai_proposal_apply where proposal_id = $1', [draftTrialExp.draftId]))).rows[0].n, 0);
  } finally {
    await db.write((q) => q('update rock.ai_worker_control set expires_at = $2 where tenant_id = $1 and singleton = true', [TENANT, origTrialExp]));
  }

  // Condition O: lock timeout / deadlock on revise/reject returns 503 APPLY_RETRY_REQUIRED without mutating row
  const dLock = await createStalledDeal(USER.aoki, 'AC-O-待ち合い');
  const draftLock = await submitDraft(dLock, 'deal.update', { next_step: '待ち合いテスト案' }, 'ac-o-lock');
  await db.write(async (q) => {
    await q('select id from rock.ai_change_proposal where id = $1 for update', [draftLock.draftId]);
    await assert.rejects(
      async () => {
        await runWithTenant(TENANT, async () => {
          const fastDb = openDb(DB);
          try {
            await fastDb.write(async (q2) => {
              await q2("set local lock_timeout = '100ms'");
              await q2('select id from rock.ai_change_proposal where id = $1 for update', [draftLock.draftId]);
            });
          } finally {
            await fastDb.close();
          }
        });
      },
      (e: any) => e?.code === '55P03',
    );
  });
  // Verify rejectProposal & reviseProposal return 503 APPLY_RETRY_REQUIRED when row lock times out
  const revSpyDb = openDb(DB);
  try {
    const rejLockTx = await db.write(async (q) => {
      await q('select id from rock.deal where id = $1 for update', [dLock]);
      const errPromise = (async () => {
        try {
          return await runWithTenant(TENANT, () => rejectProposal(revSpyDb.app!, humanCtx(USER.aoki), draftLock.draftId));
        } catch (e) {
          return e;
        }
      })();
      // Wait for real waiter, then cancel the waiter backend to simulate PG lock abort (57014)
      const myPid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      const waiterPid = await waitForLockWaiter(myPid);
      await q('select pg_cancel_backend($1)', [waiterPid]);
      return errPromise;
    });
    assert.equal((rejLockTx as any)?.status, 503, String(rejLockTx));
    assert.equal((rejLockTx as any)?.code, 'APPLY_RETRY_REQUIRED');
    assert.equal((await db.read((q) => q('select status from rock.ai_change_proposal where id = $1', [draftLock.draftId]))).rows[0].status, 'open');

    const revLockTx = await db.write(async (q) => {
      await q('select id from rock.deal where id = $1 for update', [dLock]);
      const errPromise = (async () => {
        try {
          return await runWithTenant(TENANT, () => reviseProposal(revSpyDb.app!, humanCtx(USER.aoki), draftLock.draftId, { proposedValues: { next_step: '競合修正案' } }));
        } catch (e) {
          return e;
        }
      })();
      const myPid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      const waiterPid = await waitForLockWaiter(myPid);
      await q('select pg_cancel_backend($1)', [waiterPid]);
      return errPromise;
    });
    assert.equal((revLockTx as any)?.status, 503, String(revLockTx));
    assert.equal((revLockTx as any)?.code, 'APPLY_RETRY_REQUIRED');
    assert.equal((await db.read((q) => q('select status from rock.ai_change_proposal where id = $1', [draftLock.draftId]))).rows[0].status, 'open');
  } finally {
    await revSpyDb.close();
  }

  // Condition 20: state guards (proposal tenant stop, emergency stop, external AI on, doc archive) reject apply with 0 applies
  await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: false, reasonCode: 'STAGE3_STOP' }));
  try {
    await assert.rejects(
      async () => { await applyAsOwner(USER.aoki, draftLock.draftId, 'ac20-prop-stop'); },
      (e: any) => e?.status === 409 && e?.code === 'PROPOSALS_TENANT_DISABLED',
    );
  } finally {
    await runWithTenant(TENANT, () => updateControl(db, dirCtx, { enabled: true, reasonCode: 'STAGE3_RESUME' }));
  }

  await db.write((q) => q('update rock.ai_environment_control set runtime_stopped = true where id = 1'));
  try {
    await assert.rejects(
      async () => { await applyAsOwner(USER.aoki, draftLock.draftId, 'ac20-env-stop'); },
      (e: any) => e?.status === 409,
    );
  } finally {
    await db.write((q) => q('update rock.ai_environment_control set runtime_stopped = false where id = 1'));
  }

  await db.write((q) => q('update rock.ai_environment_control set external_ai_enabled = true where id = 1'));
  try {
    await assert.rejects(
      async () => { await applyAsOwner(USER.aoki, draftLock.draftId, 'ac20-ext-ai'); },
      (e: any) => e?.status === 409,
    );
  } finally {
    await db.write((q) => q('update rock.ai_environment_control set external_ai_enabled = false where id = 1'));
  }

  const dDocRace = await createStalledDeal(USER.aoki, 'AC20議事録アーカイブ競合');
  const raceDocId = await createDealDoc(dDocRace, USER.aoki, '競合議事録', '本文');
  const draftDocRace = await submitDraft(dDocRace, 'deal.update', { next_step: '競合アーカイブ案' }, 'ac20-doc-race');
  await db.write((q) => q('update rock.note_document set archived_at = clock_timestamp() where id = $1', [raceDocId]));
  await assert.rejects(
    async () => { await applyAsOwner(USER.aoki, draftDocRace.draftId, 'ac20-doc-race-apply'); },
    (e: any) => e?.status === 409 && e?.code === 'EVIDENCE_UNAVAILABLE',
  );
  assert.equal((await db.read((q) => q('select count(*)::int as n from rock.ai_proposal_apply where proposal_id = $1', [draftDocRace.draftId]))).rows[0].n, 0);

  // Condition 20: concurrent bulk handover & task completion vs apply leave 0 partial applies and 0 missing audits
  const dTaskRace = await createStalledDeal(USER.aoki, 'AC20タスク並行');
  const draftTaskRace = await submitDraft(dTaskRace, 'task.create', { title: '並行作成タスク' }, 'ac20-task-race');
  const existingTaskId = (await db.write((q) => q(
    `insert into rock.task (tenant_id, deal_id, title, kind, priority, status, assignee_id, created_by)
     values ($1, $2, '既存完了対象', 'todo', 'normal', 'open', $3, $3) returning id`,
    [TENANT, dTaskRace, USER.aoki],
  ))).rows[0].id as string;
  const [taskApplyR, taskCompleteR] = await Promise.all([
    applyAsOwner(USER.aoki, draftTaskRace.draftId, 'ac20-task-race-apply').catch((e) => ({ ok: false, err: e })),
    api(USER.aoki, 'POST', `/tasks/${existingTaskId}/complete`, { version: 1 }),
  ]);
  assert.equal(taskCompleteR.status, 200);
  if ((taskApplyR as any).ok) {
    assert.equal((await db.read((q) => q('select count(*)::int as n from rock.ai_proposal_apply where proposal_id = $1', [draftTaskRace.draftId]))).rows[0].n, 1);
    assert.equal((await db.read((q) => q("select count(*)::int as n from rock.deal_event where deal_id = $1 and kind = 'ai_draft'", [dTaskRace]))).rows[0].n, 1);
  } else {
    assert.equal((await db.read((q) => q('select count(*)::int as n from rock.ai_proposal_apply where proposal_id = $1', [draftTaskRace.draftId]))).rows[0].n, 0);
  }

  const dHoRace = await createStalledDeal(USER.aoki, 'AC20一括引継並行');
  const draftHoRace = await submitDraft(dHoRace, 'deal.update', { next_step: '一括引継並行案' }, 'ac20-ho-race');
  const [hoApplyR, hoExecR] = await Promise.all([
    applyAsOwner(USER.aoki, draftHoRace.draftId, 'ac20-ho-race-apply').catch((e) => ({ ok: false, err: e })),
    api(USER.director, 'POST', '/admin/handover', { fromUserId: USER.aoki, toUserId: USER_EXTRA_SALES, resources: ['deals'], includeClosed: false }),
  ]);
  // Note: handover may return 500 on real PG 40P01 deadlock (same contract verified in Stage 2).
  assert.ok([200, 409, 500, 503].includes(hoExecR.status), String(hoExecR.status));
  const hoAppliedN = (await db.read((q) => q('select count(*)::int as n from rock.ai_proposal_apply where proposal_id = $1', [draftHoRace.draftId]))).rows[0].n;
  const hoEventN = (await db.read((q) => q("select count(*)::int as n from rock.deal_event where deal_id = $1 and kind = 'ai_draft'", [dHoRace]))).rows[0].n;
  assert.equal(hoAppliedN, hoEventN, `partial apply detected: apply=${hoAppliedN} event=${hoEventN} res=${JSON.stringify(hoApplyR)}`);
  // Restore ownership to aoki for remaining assertions
  await db.write((q) => q('update rock.deal set owner_id = $2 where tenant_id = $1 and owner_id = $3', [TENANT, USER.aoki, USER_EXTRA_SALES]));

  // Incident stop blocks agent revise, apply, and replay — while close/reject stays allowed!
  await runAiWorkerStopCli(['--tenant-id', TENANT, '--actor-id', USER.director, '--stop-kind', 'incident', '--reason', 'incident stop test'], { ROCK_DB: DB });
  await assert.rejects(
    async () => { await applyAsOwner(USER.aoki, draftLock.draftId, 'ac20-inc-apply'); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_INCIDENT_STOPPED',
  );
  await assert.rejects(
    async () => { await applyAsOwner(USER.aoki, draftStop.draftId, 'ac20-normal-apply'); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_INCIDENT_STOPPED',
  );
  await assert.rejects(
    async () => { await runWithTenant(TENANT, () => reviseProposal(db.app!, humanCtx(USER.aoki), draftLock.draftId, { proposedValues: { next_step: '事故中修正' } })); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_INCIDENT_STOPPED',
  );
  const closeUnderIncident = await api(USER.aoki, 'POST', `/proposals/${draftLock.draftId}/reject`, {});
  assert.equal(closeUnderIncident.status, 200);

  // Condition 22: advancing to awaiting_report blocks ALL applies (including rule proposals)
  const dAwait = await createStalledDeal(USER.aoki, 'AC22報告待ち');
  const ruleGen = await api(USER.aoki, 'POST', `/deals/${dAwait}/proposals`, { text: '次回: 報告待ちルール確認' });
  assert.equal(ruleGen.status, 201);
  const ruleId = String(ruleGen.body.openProposals[0].id);
  await runAiWorkerAdvanceStageCli(['--tenant-id', TENANT, '--to', 'awaiting_report', '--actor-id', USER.director, '--reason', 'finish trial'], { ROCK_DB: DB });
  await assert.rejects(
    async () => { await applyAsOwner(USER.aoki, ruleId, 'ac22-rule-apply'); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_STAGE_BLOCKED',
  );

  // Condition 22: ending the trial permanently blocks rule apply, simulated restart, advance-stage back to 3, and resume
  const endRes = await api(USER.director, 'POST', '/admin/ai-worker/end', { reason: 'stage3 complete' });
  assert.equal(endRes.status, 200, JSON.stringify(endRes.body));
  await assert.rejects(
    async () => { await applyAsOwner(USER.aoki, ruleId, 'ac22-ended-rule-apply'); },
    (e: any) => e?.status === 409 && e?.code === 'AI_WORKER_TRIAL_ENDED',
  );
  const restartedApp = createApp(db);
  const resumeAfterEnd = await restartedApp.request('/api/admin/ai-worker/resume', {
    method: 'POST',
    headers: { 'x-rock-user': USER.director, 'content-type': 'application/json' },
    body: JSON.stringify({ reason: 'try reopen' }),
  });
  assert.equal(resumeAfterEnd.status, 409);
  await assert.rejects(
    () => runAiWorkerAdvanceStageCli(['--tenant-id', TENANT, '--to', '3', '--actor-id', USER.director, '--reason', 'try regress'], { ROCK_DB: DB }),
  );
  assert.ok(dirCtx);
});
