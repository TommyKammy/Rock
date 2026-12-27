import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  classifyDraflowSendOutcome, draflowRunSnapshot, ensureDraflowHost, executeDraflowDelivery, setDraflowDeliveryHookForTest, startDraflowApproval, stopDraflowHost,
} from '../src/draflow.ts';

const ledgerDir = mkdtempSync(join(tmpdir(), 'rock-draflow-delivery-test-'));
process.env.ROCK_APPROVAL_ENGINE = 'draflow';
process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
process.env.ROCK_DRAFLOW_LEDGER = join(ledgerDir, 'ledger.sqlite');
delete process.env.ROCK_DRAFLOW_DISABLED;

const DB = 'rock_mvp_test_draflow_delivery';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  setDraflowDeliveryHookForTest(undefined);
  await stopDraflowHost();
  await db.close();
  rmSync(ledgerDir, { recursive: true, force: true });
  delete process.env.ROCK_DRAFLOW_DISABLED;
});

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

async function ok(user: string, method: string, path: string, body?: unknown, status = 200): Promise<any> {
  const r = await call(user, method, path, body);
  assert.equal(r.status, status, `${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val) return val as T;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(20);
  }
}

async function createWaitingApproval(dealIndex: number, title: string) {
  const deals = (await ok(USER.aoki, 'GET', '/deals')).filter((d: any) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
  const deal = deals[dealIndex];
  const catalog = await ok(USER.aoki, 'GET', '/products');
  const ins = catalog.find((p: any) => p.code === 'SRV-INS');
  assert.ok(deal && ins);
  const quote = await ok(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title, lines: [{ productId: ins.id, quantity: 1, discountPercent: 20 }],
  }, 201);
  const submitted = await ok(USER.aoki, 'POST', `/quotes/${quote.id}/submit`, { version: 1 });
  const approvalId = submitted.latest_approval.id as string;
  const ready = await waitFor(async () => {
    const q = await ok(USER.aoki, 'GET', `/quotes/${quote.id}`);
    const a = q.latest_approval;
    if (!a || a.status !== 'pending' || !a.run_id) return null;
    const snap = await draflowRunSnapshot(db, TENANT, a.run_id);
    return snap?.binding?.createState === 'confirmed' ? { quote: q, approval: a, snap } : null;
  }, `waiting approval ${title}`);
  return ready;
}

async function deliveryRow(approvalId: string, kind: 'decision' | 'cancel') {
  return (await db.read((q) => q(
    'select id, status, attempt_seq, attempts, delivered_at, last_error_code, last_error_id, run_id, decision from rock.quote_approval_delivery where approval_id = $1 and kind = $2',
    [approvalId, kind],
  ))).rows[0];
}

test('outage persists pending delivery across host stop, lists it, and safe retry delivers idempotently with auth/visibility isolation', async () => {
  const { quote, approval } = await createWaitingApproval(0, '停止→永続pending→再試行');
  await stopDraflowHost();
  process.env.ROCK_DRAFLOW_DISABLED = '1';
  try {
    const decided = await ok(USER.east, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved', note: '停止中承認' });
    assert.equal(decided.draflow_delivery.delivered, false);
    assert.equal(decided.draflow_delivery.status, 'pending');
    const row = await deliveryRow(approval.id, 'decision');
    assert.ok(row);
    assert.equal(row.status, 'pending');
    assert.equal(Number(row.attempts), 1);
    assert.equal(row.delivered_at, null);
    assert.equal(row.last_error_code, 'DRAFLOW_DELIVERY_FAILED');

    // Auth & visibility isolation: rep is 403; west manager cannot see or retry east's delivery.
    assert.equal((await call(USER.aoki, 'GET', '/approvals/deliveries')).status, 403);
    assert.equal((await call(USER.aoki, 'POST', `/approvals/deliveries/${row.id}/retry`)).status, 403);
    const westList = await ok(USER.west, 'GET', '/approvals/deliveries?status=all');
    assert.equal(westList.some((d: any) => d.id === row.id), false);
    assert.equal((await call(USER.west, 'POST', `/approvals/deliveries/${row.id}/retry`)).status, 404);

    // East manager sees it in open list.
    const eastList = await ok(USER.east, 'GET', '/approvals/deliveries');
    assert.ok(eastList.some((d: any) => d.id === row.id && d.status === 'pending' && d.quote_id === quote.id));
  } finally {
    delete process.env.ROCK_DRAFLOW_DISABLED;
  }

  const row = await deliveryRow(approval.id, 'decision');
  const retried = await ok(USER.east, 'POST', `/approvals/deliveries/${row.id}/retry`);
  assert.equal(retried.status, 'delivered');
  assert.equal(retried.draflow_delivery.delivered, true);
  assert.ok(retried.delivered_at);
  assert.equal(Number(retried.attempts), 2);

  // Re-retrying an already delivered row is idempotent and does not bump attempts.
  const retriedAgain = await ok(USER.east, 'POST', `/approvals/deliveries/${row.id}/retry`);
  assert.equal(retriedAgain.status, 'delivered');
  assert.equal(Number(retriedAgain.attempts), 2);

  const snap = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, approval.run_id);
    return s?.receipt?.state === 'finished' ? s : null;
  }, 'finished after retry');
  assert.equal(snap.branch, 'approved');
});

test('ambiguous timeout stays unknown (never demoted to pending), and post-apply disconnect reconciles directly to delivered', async () => {
  // 1. Timeout before apply -> unknown (and non-ambiguous failure afterward must NOT demote unknown -> pending).
  const first = await createWaitingApproval(1, '曖昧タイムアウト→unknown維持');
  try {
    setDraflowDeliveryHookForTest(async () => {
      const err = new Error('connection timeout');
      err.name = 'TimeoutError';
      throw err;
    });
    const decided = await ok(USER.east, 'POST', `/approvals/${first.approval.id}/decide`, { decision: 'approved' });
    assert.equal(decided.draflow_delivery.status, 'unknown');
    assert.equal(decided.draflow_delivery.code, 'DRAFLOW_DELIVERY_UNKNOWN');
    const afterUnknown = await deliveryRow(first.approval.id, 'decision');
    assert.equal(afterUnknown.status, 'unknown');

    // A later definite failure must NEVER demote 'unknown' back to 'pending'.
    setDraflowDeliveryHookForTest(async () => ({ status: 'pending', error: new Error('temp unavailable') }));
    const retryFail = await ok(USER.east, 'POST', `/approvals/deliveries/${afterUnknown.id}/retry`);
    assert.equal(retryFail.status, 'unknown', 'unknown must never be demoted to pending');
  } finally {
    setDraflowDeliveryHookForTest(undefined);
  }

  // Normal retry reconciles (not_delivered) and delivers.
  const afterRow = await deliveryRow(first.approval.id, 'decision');
  const recovered = await ok(USER.east, 'POST', `/approvals/deliveries/${afterRow.id}/retry`);
  assert.equal(recovered.status, 'delivered');

  // 2. Post-apply disconnect -> Draflow applied the decision, caller threw ECONNRESET -> reconciles directly to 'delivered'.
  const second = await createWaitingApproval(2, '適用後切断→delivered照合');
  try {
    setDraflowDeliveryHookForTest(async (_d, _seq, defaults) => {
      await defaults.send();
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    });
    const decided2 = await ok(USER.east, 'POST', `/approvals/${second.approval.id}/decide`, { decision: 'approved' });
    assert.equal(decided2.draflow_delivery.delivered, true);
    assert.equal(decided2.draflow_delivery.status, 'delivered');
    assert.equal((await deliveryRow(second.approval.id, 'decision')).status, 'delivered');
  } finally {
    setDraflowDeliveryHookForTest(undefined);
  }
});

test('stale attempt_seq=1 failing late after attempt_seq=2 delivered or marked unknown never overwrites state', async () => {
  const target = await createWaitingApproval(0, '遅延attempt上書き防止');
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstStartedP = new Promise<void>((r) => { firstStarted = r; });
  const releaseFirstP = new Promise<void>((r) => { releaseFirst = r; });

  try {
    setDraflowDeliveryHookForTest(async (_d, seq, defaults) => {
      if (seq === 1) {
        firstStarted();
        await releaseFirstP;
        return { status: 'pending', error: new Error('stale failure from seq 1') };
      }
      const res = await defaults.send();
      return { status: 'delivered', outcome: res.outcome };
    });
    const firstDecideP = ok(USER.east, 'POST', `/approvals/${target.approval.id}/decide`, { decision: 'approved' });
    await firstStartedP;
    const dRow = await deliveryRow(target.approval.id, 'decision');
    // Second attempt delivers cleanly while first is still paused.
    const secondRes = await executeDraflowDelivery(db, TENANT, dRow.id);
    assert.equal(secondRes.status, 'delivered');
    // Now release the stale first attempt: it MUST NOT overwrite 'delivered' back to 'pending'.
    releaseFirst();
    await firstDecideP;
    assert.equal((await deliveryRow(target.approval.id, 'decision')).status, 'delivered');
  } finally {
    setDraflowDeliveryHookForTest(undefined);
  }

  // Same race when seq 2 finishes as 'unknown' and stale seq 1 tries to write 'pending'.
  const target2 = await createWaitingApproval(1, '遅延attempt→unknown上書き防止');
  let release1!: () => void;
  let started1!: () => void;
  const started1P = new Promise<void>((r) => { started1 = r; });
  const release1P = new Promise<void>((r) => { release1 = r; });
  try {
    setDraflowDeliveryHookForTest(async (_d, seq) => {
      if (seq === 1) {
        started1();
        await release1P;
        return { status: 'pending', error: new Error('stale failure') };
      }
      return { status: 'unknown', error: new Error('ambiguous timeout') };
    });
    const p1 = ok(USER.east, 'POST', `/approvals/${target2.approval.id}/decide`, { decision: 'approved' });
    await started1P;
    const dRow2 = await deliveryRow(target2.approval.id, 'decision');
    const r2 = await executeDraflowDelivery(db, TENANT, dRow2.id);
    assert.equal(r2.status, 'unknown');
    release1();
    await p1;
    assert.equal((await deliveryRow(target2.approval.id, 'decision')).status, 'unknown');
  } finally {
    setDraflowDeliveryHookForTest(undefined);
  }
});

test('withdraw persists cancel delivery state across outage and retry cancels the Draflow run', async () => {
  const { quote, approval } = await createWaitingApproval(2, '取下げcancel永続化');
  await stopDraflowHost();
  process.env.ROCK_DRAFLOW_DISABLED = '1';
  try {
    await ok(USER.aoki, 'POST', `/quotes/${quote.id}/withdraw`, { version: 2 });
    const row = await deliveryRow(approval.id, 'cancel');
    assert.ok(row);
    assert.equal(row.status, 'pending');
    assert.equal(row.decision, null);
  } finally {
    delete process.env.ROCK_DRAFLOW_DISABLED;
  }

  const row = await deliveryRow(approval.id, 'cancel');
  const retried = await ok(USER.east, 'POST', `/approvals/deliveries/${row.id}/retry`);
  assert.equal(retried.status, 'delivered');
  const snap = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, approval.run_id);
    return s?.receipt?.state === 'finished' ? s : null;
  }, 'canceled after retry');
  assert.equal(snap.receipt.outcome, 'canceled');
});

test('P1-01: production outcome classification never marks ignored decision or false cancel as delivered', async () => {
  // 1. Decision returns { status: 'ignored', reason: 'decision_conflict' } -> must stay 'unknown' with DRAFLOW_DECISION_CONFLICT, even on retry.
  const target = await createWaitingApproval(0, 'P1-01 ignored decision');
  try {
    setDraflowDeliveryHookForTest(async () => ({ sendOutcome: { status: 'ignored', reason: 'decision_conflict' } }));
    const decided = await ok(USER.east, 'POST', `/approvals/${target.approval.id}/decide`, { decision: 'approved' });
    assert.equal(decided.draflow_delivery.delivered, false);
    assert.equal(decided.draflow_delivery.status, 'unknown');
    assert.equal(decided.draflow_delivery.code, 'DRAFLOW_DECISION_CONFLICT');
    const row = await deliveryRow(target.approval.id, 'decision');
    assert.equal(row.status, 'unknown');
    assert.equal(row.last_error_code, 'DRAFLOW_DECISION_CONFLICT');
  } finally {
    setDraflowDeliveryHookForTest(undefined);
  }
  // Retry on the normal (no-hook) path must NOT promote DRAFLOW_DECISION_CONFLICT to 'delivered',
  // even when the Draflow ledger already contains an approval:approved transition for the run.
  const conflictRow = await deliveryRow(target.approval.id, 'decision');
  const retriedConflict = await ok(USER.east, 'POST', `/approvals/deliveries/${conflictRow.id}/retry`);
  assert.equal(retriedConflict.status, 'unknown');
  assert.equal(retriedConflict.draflow_delivery.delivered, false);
  assert.equal(retriedConflict.draflow_delivery.code, 'DRAFLOW_DECISION_CONFLICT');
  // Even after the run actually transitions with approval:approved in Draflow, retrying MUST stay held as DRAFLOW_DECISION_CONFLICT.
  await executeDraflowDelivery(db, TENANT, conflictRow.id);
  const stillHeldAfterCheck = await deliveryRow(target.approval.id, 'decision');
  assert.equal(stillHeldAfterCheck.status, 'unknown');
  assert.equal(stillHeldAfterCheck.last_error_code, 'DRAFLOW_DECISION_CONFLICT');
  // Simulate a prior resumed approval transition on Draflow's ledger, verify it exists, then retry: must STILL stay held.
  setDraflowDeliveryHookForTest(async (_d, _seq, defaults) => {
    await defaults.send();
    return { sendOutcome: { status: 'ignored', reason: 'decision_conflict' } };
  });
  try {
    await executeDraflowDelivery(db, TENANT, conflictRow.id);
  } finally {
    setDraflowDeliveryHookForTest(undefined);
  }
  const conflictSnap = await draflowRunSnapshot(db, TENANT, target.approval.run_id);
  assert.ok(conflictSnap?.transitions.includes('approval:approved'), 'expected approval:approved transition on Draflow ledger before retry');
  const retriedWithTransition = await ok(USER.east, 'POST', `/approvals/deliveries/${conflictRow.id}/retry`);
  assert.equal(retriedWithTransition.status, 'unknown');
  assert.equal(retriedWithTransition.draflow_delivery.delivered, false);
  assert.equal(retriedWithTransition.draflow_delivery.code, 'DRAFLOW_DECISION_CONFLICT');

  // 2. Cancel returns { canceled: false } on non-canceled waiting run -> must stay 'pending', never 'delivered'.
  const cancelTarget = await createWaitingApproval(1, 'P1-01 false cancel');
  try {
    setDraflowDeliveryHookForTest(async () => ({ sendOutcome: { canceled: false } }));
    await ok(USER.aoki, 'POST', `/quotes/${cancelTarget.quote.id}/withdraw`, { version: 2 });
    const row = await deliveryRow(cancelTarget.approval.id, 'cancel');
    assert.equal(row.status, 'pending');
    assert.equal(row.last_error_code, 'DRAFLOW_CANCEL_FAILED');
  } finally {
    setDraflowDeliveryHookForTest(undefined);
  }

  // 3. Explicit conflict / false cancel must NEVER become 'delivered' even if reconciliation query returns 'delivered'.
  const conflictRes = await classifyDraflowSendOutcome('decision', { status: 'ignored', reason: 'decision_conflict' }, async () => 'delivered');
  assert.deepEqual(conflictRes, { status: 'unknown', code: 'DRAFLOW_DECISION_CONFLICT' });
  const cancelFalseRes = await classifyDraflowSendOutcome('cancel', { canceled: false }, async () => 'delivered');
  assert.deepEqual(cancelFalseRes, { status: 'pending', code: 'DRAFLOW_CANCEL_FAILED' });
  const resumedRes = await classifyDraflowSendOutcome('decision', { status: 'resumed' }, async () => 'not_delivered');
  assert.deepEqual(resumedRes, { status: 'delivered', code: null });
  const canceledTrueRes = await classifyDraflowSendOutcome('cancel', { canceled: true }, async () => 'not_delivered');
  assert.deepEqual(canceledTrueRes, { status: 'delivered', code: null });
});

test('P2-03: withdrawing a pending_dispatch approval before run_id persists still records cancel intent and cancels late-accepted run', async () => {
  const deals = (await ok(USER.aoki, 'GET', '/deals')).filter((d: any) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
  const deal = deals[0];
  const catalog = await ok(USER.aoki, 'GET', '/products');
  const ins = catalog.find((p: any) => p.code === 'SRV-INS');
  assert.ok(deal && ins);

  // Submit while Draflow is disabled so approval stays pending_dispatch with run_id = null.
  process.env.ROCK_DRAFLOW_DISABLED = '1';
  let quoteId = '';
  let approvalRow: any;
  try {
    const q = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: 'P2-03 競合取消', lines: [{ productId: ins.id, quantity: 1, discountPercent: 20 }] }, 201);
    quoteId = q.id;
    const submitted = await ok(USER.aoki, 'POST', `/quotes/${q.id}/submit`, { version: 1 });
    approvalRow = (await db.read((qr) => qr('select id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, run_id, status, requested_by, requested_at, decided_by, decided_at, decision_note, updated_at from rock.quote_approval where id = $1', [submitted.latest_approval.id]))).rows[0];
    assert.equal(approvalRow.status, 'pending_dispatch');
    assert.equal(approvalRow.run_id, null);

    // Withdraw before startDraflowApproval writes run_id: cancel delivery row MUST still be created with run_id = null.
    await ok(USER.aoki, 'POST', `/quotes/${q.id}/withdraw`, { version: 2 });
    const cancelRow = await deliveryRow(approvalRow.id, 'cancel');
    assert.ok(cancelRow, 'cancel delivery must be persisted even when run_id is null');
    assert.equal(cancelRow.status, 'pending');
    assert.equal(cancelRow.run_id, null);
  } finally {
    delete process.env.ROCK_DRAFLOW_DISABLED;
  }

  // Late startDraflowApproval finishes after withdraw: it must backfill run_id and cancel the run.
  const { runId } = await startDraflowApproval(db, TENANT, approvalRow);
  assert.ok(runId);
  const afterCancel = await deliveryRow(approvalRow.id, 'cancel');
  assert.equal(afterCancel.run_id, runId);
  assert.equal(afterCancel.status, 'delivered');
  const snap = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, runId);
    return s?.receipt?.state === 'finished' ? s : null;
  }, 'late-accepted run canceled');
  assert.equal(snap.receipt.outcome, 'canceled');
  assert.ok(quoteId);
});

test('P2-02: POST /approvals/deliveries/:id/retry audits existing invisible/cross-tenant 404s and skips nonexistent UUID', async () => {
  const { quote, approval } = await createWaitingApproval(2, 'P2-02 delivery 404 audit');
  await stopDraflowHost();
  process.env.ROCK_DRAFLOW_DISABLED = '1';
  let rowId = '';
  try {
    await ok(USER.east, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved' });
    rowId = (await deliveryRow(approval.id, 'decision')).id;
  } finally {
    delete process.env.ROCK_DRAFLOW_DISABLED;
  }
  const missingId = '00000000-0000-4000-8000-00000000d999';
  const rInvisible = await call(USER.west, 'POST', `/approvals/deliveries/${rowId}/retry`);
  const rMissing = await call(USER.west, 'POST', `/approvals/deliveries/${missingId}/retry`);
  assert.equal(rInvisible.status, 404);
  assert.equal(rMissing.status, 404);
  assert.equal(rInvisible.body.error, rMissing.body.error);

  const auditsInvisible = (await db.read((q) => q("select outcome, action, detail from rock.audit_event where object_id = $1 and outcome = 'denied'", [rowId]))).rows;
  const auditsMissing = (await db.read((q) => q("select outcome from rock.audit_event where object_id = $1 and outcome = 'denied'", [missingId]))).rows;
  assert.equal(auditsInvisible.length, 1);
  assert.equal(auditsInvisible[0].action, 'quote.approval_delivery_retry');
  assert.equal(auditsInvisible[0].detail.targetScope, 'same_tenant');
  assert.equal(auditsMissing.length, 0);

  // Cross-tenant (other_tenant) delivery row must return identical 404 and log targetScope='other_tenant'.
  const t2 = '00000000-0000-4000-8000-0000000000c2';
  const t2Role = randomUUID();
  const t2User = randomUUID();
  const t2Account = randomUUID();
  const t2Deal = randomUUID();
  const t2Quote = randomUUID();
  const t2Approval = randomUUID();
  const t2Delivery = randomUUID();
  await db.write(async (q) => {
    await q("insert into rock.tenant (id, name) values ($1, 'T2 Delivery Tenant')", [t2]);
    await q("insert into rock.sales_role (id, tenant_id, name, is_admin, sort) values ($1, $2, 'T2 Admin', true, 0)", [t2Role, t2]);
    await q("insert into rock.app_user (id, tenant_id, name, email, role_id, active, sort) values ($1, $2, 'T2 User', 't2-deliv@example.test', $3, true, 0)", [t2User, t2, t2Role]);
    await q("insert into rock.account (id, tenant_id, owner_id, name) values ($1, $2, $3, 'T2 Acct')", [t2Account, t2, t2User]);
    await q("insert into rock.deal (id, tenant_id, account_id, owner_id, name, stage, amount, close_date) values ($1, $2, $3, $4, 'T2 Deal', 'discovery', 100000, '2027-06-01')", [t2Deal, t2, t2Account, t2User]);
    await q("insert into rock.quote (id, tenant_id, deal_id, quote_number, title, status, created_by) values ($1, $2, $3, 'Q-T2-DELIV', 'T2 Quote', 'approved', $4)", [t2Quote, t2, t2Deal, t2User]);
    await q("insert into rock.quote_approval (id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by) values ($1, $2, $3, 1, repeat('b', 64), 'v1', 'draflow', 'approved', $4)", [t2Approval, t2, t2Quote, t2User]);
    await q("insert into rock.quote_approval_delivery (id, tenant_id, approval_id, quote_id, kind, decision, event_id, status) values ($1, $2, $3, $4, 'decision', 'approved', $5, 'pending')", [t2Delivery, t2, t2Approval, t2Quote, `t2-ev:${t2Approval}`]);
  });
  const rCross = await call(USER.west, 'POST', `/approvals/deliveries/${t2Delivery}/retry`);
  assert.equal(rCross.status, 404);
  assert.equal(rCross.body.error, rMissing.body.error);
  const auditsCross = (await db.read((q) => q("select outcome, action, detail from rock.audit_event where object_id = $1 and outcome = 'denied'", [t2Delivery]))).rows;
  assert.equal(auditsCross.length, 1);
  assert.equal(auditsCross[0].action, 'quote.approval_delivery_retry');
  assert.equal(auditsCross[0].detail.targetScope, 'other_tenant');
  assert.ok(quote.id);
});

test('PR #19 P2: pending cancel delivery reconciles an already-canceled run to delivered, while a non-canceled finished run stays pending', async () => {
  // 1. Simulate crash / TX #2 failure after host.cancel() succeeded: Draflow run is canceled, DB row stays 'pending'.
  const { quote, approval } = await createWaitingApproval(0, 'PR19 pending cancel 照合');
  const cancelDeliveryId = await db.write(async (q) => (await q(
    `insert into rock.quote_approval_delivery (tenant_id, approval_id, quote_id, kind, decision, run_id, event_id, status)
     values ($1, $2, $3, 'cancel', null, $4, $5, 'pending')
     on conflict (approval_id, kind) do update set run_id = excluded.run_id, status = 'pending'
     returning id`,
    [TENANT, approval.id, quote.id, approval.run_id, `rock-quote-approval-cancel:${approval.id}`],
  )).rows[0].id as string);
  const changed = ensureDraflowHost(db, TENANT).host.cancel(approval.run_id);
  assert.equal(changed, true);
  const canceledSnap = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, approval.run_id);
    return s?.receipt?.state === 'finished' && s?.receipt?.outcome === 'canceled' ? s : null;
  }, 'run canceled before retry');
  assert.equal(canceledSnap.receipt.outcome, 'canceled');

  const retried = await ok(USER.east, 'POST', `/approvals/deliveries/${cancelDeliveryId}/retry`);
  assert.equal(retried.status, 'delivered');
  assert.equal(retried.draflow_delivery.delivered, true);
  assert.equal((await deliveryRow(approval.id, 'cancel')).status, 'delivered');

  // 2. A pending cancel delivery for a run that finished with outcome='success' (NOT canceled) must stay 'pending' on retry.
  const approvedTarget = await createWaitingApproval(1, 'PR19 非取消完了 cancel 維持');
  await ok(USER.east, 'POST', `/approvals/${approvedTarget.approval.id}/decide`, { decision: 'approved' });
  await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, approvedTarget.approval.run_id);
    return s?.receipt?.state === 'finished' && s?.receipt?.outcome === 'success' ? s : null;
  }, 'approved run finished successfully');
  const staleCancelId = await db.write(async (q) => (await q(
    `insert into rock.quote_approval_delivery (tenant_id, approval_id, quote_id, kind, decision, run_id, event_id, status)
     values ($1, $2, $3, 'cancel', null, $4, $5, 'pending')
     on conflict (approval_id, kind) do update set run_id = excluded.run_id, status = 'pending'
     returning id`,
    [TENANT, approvedTarget.approval.id, approvedTarget.quote.id, approvedTarget.approval.run_id, `rock-quote-approval-cancel:${approvedTarget.approval.id}`],
  )).rows[0].id as string);
  const retriedNonCanceled = await ok(USER.east, 'POST', `/approvals/deliveries/${staleCancelId}/retry`);
  assert.equal(retriedNonCanceled.status, 'pending');
  assert.equal(retriedNonCanceled.draflow_delivery.delivered, false);
  assert.equal(retriedNonCanceled.draflow_delivery.code, 'DRAFLOW_CANCEL_FAILED');
});
