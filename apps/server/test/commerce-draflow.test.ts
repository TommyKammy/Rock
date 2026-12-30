import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { openDb } from '@rock/db';
import { draflowRunSnapshot, stopDraflowHost } from '../src/draflow.ts';

const ledgerDir = mkdtempSync(join(tmpdir(), 'rock-draflow-test-'));
process.env.ROCK_APPROVAL_ENGINE = 'draflow';
process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
process.env.ROCK_DRAFLOW_LEDGER = join(ledgerDir, 'ledger.sqlite');
delete process.env.ROCK_DRAFLOW_DISABLED;

const DB = 'rock_mvp_test_commerce_draflow';
let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  // Set min_unit_price at 85% of list price on seeded demo products so discount-threshold cases exercise threshold_bp=1000 independently.
  await db.write((q) => q('update rock.product set min_unit_price = floor(unit_price * 0.85)'));
  app = createApp(db);
});
after(async () => {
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
const sleep = (ms: number) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    const value = await fn();
    if (value) return value as T;
    last = value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label} (last=${JSON.stringify(last)})`);
    await sleep(20);
  }
}
async function openDeals(user: string): Promise<any[]> {
  return (await ok(user, 'GET', '/deals')).filter((d: any) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
}
async function waitPending(user: string, quoteId: string): Promise<any> {
  return waitFor(async () => {
    const q = await ok(user, 'GET', `/quotes/${quoteId}`);
    const a = q.latest_approval;
    return a && a.status === 'pending' && a.run_id ? q : null;
  }, `approval pending for quote ${quoteId}`);
}
async function waitRun(user: string, quoteId: string, approvalId: string, predicate: (s: any) => boolean, label: string): Promise<{ quote: any; approval: any; snap: any }> {
  return waitFor(async () => {
    const quote = await ok(user, 'GET', `/quotes/${quoteId}`);
    const approval = quote.approvals.find((a: any) => a.id === approvalId);
    if (!approval?.run_id) return null;
    const snap = await draflowRunSnapshot(db, TENANT, approval.run_id);
    return snap && predicate(snap) ? { quote, approval, snap } : null;
  }, label);
}
async function auditAction(action: string, outcome?: string): Promise<any[]> {
  return (await db.read((q) => q(
    `select action, outcome, object_type, object_id, detail from rock.audit_event where tenant_id = $1 and action = $2 ${outcome ? 'and outcome = $3' : ''} order by id desc`,
    outcome ? [TENANT, action, outcome] : [TENANT, action],
  ))).rows;
}
async function outboxTypes(): Promise<string[]> {
  return (await db.read((q) => q('select event_type from rock.outbox_event order by id'))).rows.map((r) => r.event_type);
}
const line = (product: any, quantity: number, extra: Record<string, unknown> = {}) => ({ productId: product.id, quantity, ...extra });
const hashRe = /^[0-9a-f]{64}$/;

test('Draflow: submit -> NodeHost bind/pending -> manager approve resumes Approved branch -> Rock confirm syncs deal', async () => {
  const deals = await openDeals(USER.aoki);
  const deal = deals[0];
  const catalog = await ok(USER.aoki, 'GET', '/products');
  const ins = catalog.find((p: any) => p.code === 'SRV-INS'); const hht = catalog.find((p: any) => p.code === 'HW-HHT');
  assert.ok(deal && ins && hht);
  const quote = await ok(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: 'Draflow承認フロー', notes: 'Draflowテスト用メモ', lines: [line(ins, 1, { discountPercent: 20 })],
  }, 201);
  const submitted = await ok(USER.aoki, 'POST', `/quotes/${quote.id}/submit`, { version: 1 });
  assert.deepEqual([submitted.status, submitted.version, submitted.content_revision], ['pending_approval', 2, 1]);
  assert.equal(submitted.latest_approval.engine, 'draflow');
  const approvalId = submitted.latest_approval.id;
  const pendingQuote = await waitPending(USER.aoki, quote.id);
  const approval = pendingQuote.latest_approval;
  assert.equal(approval.id, approvalId);
  assert.equal(approval.status, 'pending');
  assert.equal('content_hash' in approval, false);
  assert.equal('policy_version' in approval, false);
  const mgrApproval = await ok(USER.east, 'GET', `/approvals/${approvalId}`);
  assert.match(mgrApproval.content_hash, hashRe);
  assert.match(mgrApproval.policy_version, /threshold_bp=1000/);
  assert.match(mgrApproval.policy_version, /discount_total\*10000>subtotal/);

  const waiting = await waitRun(USER.aoki, quote.id, approvalId, (s) => s.receipt.state === 'waiting' && s.binding?.createState === 'confirmed', 'Draflow waiting binding');
  const runId = approval.run_id;
  assert.equal(waiting.snap.binding.requestId, approvalId);
  assert.equal(waiting.snap.binding.operationId, approvalId);
  assert.deepEqual([waiting.snap.binding.approvalStepId, waiting.snap.binding.occurrence, waiting.snap.binding.policyId, waiting.snap.binding.policyRevision], ['discount', 1, 'rock-quote-discount', 1]);
  assert.deepEqual(waiting.snap.transitions, ['waiting:host:approval']);
  assert.equal((await call(USER.aoki, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved' })).status, 403);
  const queue = await ok(USER.east, 'GET', '/approvals');
  assert.ok(queue.some((a: any) => a.id === approvalId && a.engine === 'draflow' && a.status === 'pending' && a.run_id === runId));

  const beforeDeal = await ok(USER.aoki, 'GET', `/deals/${deal.id}`);
  const approved = await ok(USER.east, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: 'Draflow承認' });
  assert.deepEqual([approved.status, approved.engine, approved.decided_by, approved.decision_note], ['approved', 'draflow', USER.east, 'Draflow承認']);
  assert.equal(approved.quote_status, 'approved');
  assert.equal(approved.draflow_delivery.delivered, true);
  assert.deepEqual(approved.draflow_delivery.outcome, { status: 'resumed', runId });
  const finished = await waitRun(USER.east, quote.id, approvalId, (s) => s.receipt.state === 'finished', 'Draflow finished after approval');
  assert.equal(finished.snap.receipt.outcome, 'success');
  assert.equal(finished.snap.branch, 'approved');
  const executed = finished.snap.tasks.filter((t: any) => t.status === 'success').map((t: any) => t.nodeId);
  assert.deepEqual(executed, ['quote-submitted', 'discount-approval', 'approved']);
  assert.equal(finished.snap.tasks.some((t: any) => t.nodeId === 'rejected'), false);
  assert.ok(finished.snap.transitions.includes('approval:approved'));
  const out = finished.snap.approvalOutput;
  assert.deepEqual(
    [out.result, out.requestId, out.operationId, out.approvalStepId, out.recordRef],
    ['approved', approvalId, approvalId, 'discount', `rock-quote-approval:${approvalId}`],
  );
  assert.equal(out.decidedAt, new Date(approved.decided_at).getTime());
  assert.equal(finished.quote.status, 'approved');
  assert.equal(finished.quote.version, 3);

  const confirmed = await ok(USER.aoki, 'POST', `/quotes/${quote.id}/confirm`, { version: 3 });
  assert.deepEqual([confirmed.status, confirmed.version, confirmed.confirmed_by], ['confirmed', 4, USER.aoki]);
  const afterDeal = await ok(USER.aoki, 'GET', `/deals/${deal.id}`);
  assert.equal(afterDeal.amount, confirmed.total);
  assert.equal(afterDeal.version, beforeDeal.version + 1);
  const kinds = afterDeal.events.map((e: any) => e.kind);
  assert.ok(kinds.includes('amount') && kinds.includes('quote'));
  assert.ok((await auditAction('quote.approve')).some((a) => a.object_id === quote.id && a.outcome === 'success'));
  assert.ok((await auditAction('quote.confirm')).some((a) => a.object_id === quote.id && a.outcome === 'success'));
  const types = await outboxTypes();
  for (const t of ['quote.created', 'quote.approval_requested', 'quote.approval_decided', 'quote.confirmed', 'deal.updated']) assert.ok(types.includes(t), t);
});

test('Draflow: reject resumes the Rejected branch; editing a rejected quote returns to draft and needs a new approval', async () => {
  const deals = await openDeals(USER.aoki);
  const deal = deals[1];
  const catalog = await ok(USER.aoki, 'GET', '/products');
  const hht = catalog.find((p: any) => p.code === 'HW-HHT');
  assert.ok(deal && hht);
  const quote = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '却下→再申請', lines: [line(hht, 1, { discountPercent: 30 })] }, 201);
  const s1 = await ok(USER.aoki, 'POST', `/quotes/${quote.id}/submit`, { version: 1 });
  const a1 = s1.latest_approval;
  await waitPending(USER.aoki, quote.id);
  await waitRun(USER.aoki, quote.id, a1.id, (s) => s.binding?.createState === 'confirmed', 'first run waiting');
  const rejected = await ok(USER.east, 'POST', `/approvals/${a1.id}/decide`, { decision: 'rejected', note: '値引き幅が大きすぎます' });
  assert.deepEqual([rejected.status, rejected.quote_status, rejected.draflow_delivery.delivered], ['rejected', 'rejected', true]);
  const rejSnap = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, a1.run_id);
    return s && s.receipt.state === 'finished' ? s : null;
  }, 'rejected run finished');
  assert.equal(rejSnap.receipt.outcome, 'success');
  assert.equal(rejSnap.branch, 'rejected');
  assert.deepEqual(rejSnap.tasks.filter((t: any) => t.status === 'success').map((t: any) => t.nodeId), ['quote-submitted', 'discount-approval', 'rejected']);
  assert.equal(rejSnap.approvalOutput.result, 'rejected');
  assert.equal(rejSnap.approvalOutput.recordRef, `rock-quote-approval:${a1.id}`);
  assert.ok((await auditAction('quote.reject')).some((a) => a.object_id === quote.id && a.outcome === 'success'));
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${quote.id}/confirm`, { version: 3 })).status, 409);

  const edited = await ok(USER.aoki, 'PATCH', `/quotes/${quote.id}`, { version: 3, title: '却下→再申請（改訂）', lines: [line(hht, 1, { discountPercent: 20 })] });
  assert.deepEqual([edited.status, edited.version, edited.content_revision, edited.lines[0].discount_bp], ['draft', 4, 2, 2000]);
  const s2 = await ok(USER.aoki, 'POST', `/quotes/${quote.id}/submit`, { version: 4 });
  assert.notEqual(s2.latest_approval.id, a1.id);
  assert.equal(s2.latest_approval.engine, 'draflow');
  const q2 = await waitPending(USER.aoki, quote.id);
  const a2 = q2.latest_approval;
  await waitRun(USER.aoki, quote.id, a2.id, (s) => s.binding?.createState === 'confirmed', 'second run waiting');
  const approved = await ok(USER.east, 'POST', `/approvals/${a2.id}/decide`, { decision: 'approved' });
  assert.equal(approved.draflow_delivery.delivered, true);
  const appSnap = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, a2.run_id);
    return s && s.receipt.state === 'finished' ? s : null;
  }, 'second run approved');
  assert.equal(appSnap.branch, 'approved');
  assert.equal(appSnap.approvalOutput.recordRef, `rock-quote-approval:${a2.id}`);
  const confirmed = await ok(USER.aoki, 'POST', `/quotes/${quote.id}/confirm`, { version: 6 });
  assert.equal(confirmed.status, 'confirmed');
});

test('Draflow outage: pending_dispatch blocks confirmation while below-threshold still confirms; retry starts/approves; stopped host keeps Rock approval and retry delivers', async () => {
  const deals = await openDeals(USER.aoki);
  const deal = deals[2];
  const catalog = await ok(USER.aoki, 'GET', '/products');
  const hht = catalog.find((p: any) => p.code === 'HW-HHT'); const ins = catalog.find((p: any) => p.code === 'SRV-INS');
  assert.ok(deal && hht && ins);

  // Inject a Draflow startup failure: the approval stays pending_dispatch and cannot be confirmed or decided.
  process.env.ROCK_DRAFLOW_DISABLED = '1';
  try {
    const q = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: 'Draflow停止中の申請', lines: [line(ins, 1, { discountPercent: 20 })] }, 201);
    const submitted = await ok(USER.aoki, 'POST', `/quotes/${q.id}/submit`, { version: 1 });
    assert.deepEqual([submitted.status, submitted.version], ['pending_approval', 2]);
    const pendingDispatch = submitted.latest_approval;
    assert.deepEqual([pendingDispatch.engine, pendingDispatch.status, pendingDispatch.run_id], ['draflow', 'pending_dispatch', null]);
    assert.equal((await call(USER.aoki, 'POST', `/quotes/${q.id}/confirm`, { version: 2 })).status, 409);
    assert.equal((await call(USER.east, 'POST', `/approvals/${pendingDispatch.id}/decide`, { decision: 'approved' })).status, 409);
    assert.equal((await call(USER.east, 'POST', `/quotes/${q.id}/retry-approval`)).status, 503);
    assert.deepEqual([(await ok(USER.aoki, 'GET', `/quotes/${q.id}`)).status, (await ok(USER.aoki, 'GET', `/quotes/${q.id}`)).latest_approval.status], ['pending_approval', 'pending_dispatch']);

    // Below-threshold quotes never depend on Draflow and still confirm normally while it is down.
    const low = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: 'Draflow停止中でも通常確定', lines: [line(hht, 1, { discountPercent: 5 })] }, 201);
    assert.equal(low.requires_approval, false);
    const lowConfirmed = await ok(USER.aoki, 'POST', `/quotes/${low.id}/confirm`, { version: 1 });
    assert.equal(lowConfirmed.status, 'confirmed');
    assert.equal((await ok(USER.aoki, 'GET', `/deals/${deal.id}`)).amount, lowConfirmed.total);

    // Retry after Draflow recovers: manager-only, starts the run, then approval resumes it.
    delete process.env.ROCK_DRAFLOW_DISABLED;
    assert.equal((await call(USER.aoki, 'POST', `/quotes/${q.id}/retry-approval`)).status, 403);
    const retried = await ok(USER.east, 'POST', `/quotes/${q.id}/retry-approval`);
    assert.equal(retried.id, q.id);
    const pendingQuote = await waitPending(USER.aoki, q.id);
    const approval = pendingQuote.latest_approval;
    assert.equal(approval.id, pendingDispatch.id);
    assert.equal(approval.status, 'pending');
    assert.ok(approval.run_id);
    assert.ok((await auditAction('quote.approval_retry', 'denied')).some((a) => a.object_id === q.id && a.detail?.reason === 'NOT_APPROVER'));
    const waiting = await waitRun(USER.aoki, q.id, approval.id, (s) => s.binding?.createState === 'confirmed', 'retried run waiting');
    assert.equal(waiting.snap.binding.requestId, approval.id);
    const approved = await ok(USER.east, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved' });
    assert.equal(approved.draflow_delivery.delivered, true);
    const snap = await waitFor(async () => {
      const s = await draflowRunSnapshot(db, TENANT, approval.run_id);
      return s && s.receipt.state === 'finished' ? s : null;
    }, 'retried run finished');
    assert.equal(snap.branch, 'approved');
    assert.equal((await ok(USER.aoki, 'POST', `/quotes/${q.id}/confirm`, { version: 3 })).status, 'confirmed');
  } finally {
    delete process.env.ROCK_DRAFLOW_DISABLED;
  }

  // Stop the host after a run is waiting: Rock records the approval and can confirm from its own DB; delivery is retried later.
  const q2 = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '配送失敗→再試行', lines: [line(ins, 1, { discountPercent: 20 })] }, 201);
  const s2 = await ok(USER.aoki, 'POST', `/quotes/${q2.id}/submit`, { version: 1 });
  const a2 = s2.latest_approval;
  const pending2 = await waitPending(USER.aoki, q2.id);
  const runId2 = pending2.latest_approval.run_id;
  await waitRun(USER.aoki, q2.id, a2.id, (s) => s.binding?.createState === 'confirmed', 'run waiting before stop');
  await stopDraflowHost();
  process.env.ROCK_DRAFLOW_DISABLED = '1';
  try {
    const approved2 = await ok(USER.east, 'POST', `/approvals/${a2.id}/decide`, { decision: 'approved', note: '停止中の承認確定' });
    assert.deepEqual([approved2.status, approved2.quote_status, approved2.draflow_delivery.delivered], ['approved', 'approved', false]);
    assert.equal(approved2.draflow_delivery.code, 'DRAFLOW_DELIVERY_FAILED');
    assert.equal(approved2.draflow_delivery.error, 'Draflowへの承認結果の配送に失敗しました。');
    assert.match(String(approved2.draflow_delivery.errorId), /^err_[0-9a-f]{16}$/);
    assert.equal(String(approved2.draflow_delivery.error).toLowerCase().includes('disabled'), false);
    const rockQuote = await ok(USER.aoki, 'GET', `/quotes/${q2.id}`);
    assert.deepEqual([rockQuote.status, rockQuote.version, rockQuote.latest_approval.status, rockQuote.latest_approval.run_id], ['approved', 3, 'approved', runId2]);
    // Confirmation is decided by Rock's own approval record and recomputation, not by Draflow availability.
    const confirmed2 = await ok(USER.aoki, 'POST', `/quotes/${q2.id}/confirm`, { version: 3 });
    assert.equal(confirmed2.status, 'confirmed');
  } finally {
    delete process.env.ROCK_DRAFLOW_DISABLED;
  }
  // Retry delivery: the host reopens the same SQLite ledger, resumes the waiting run and reaches the Approved branch.
  const retry = await ok(USER.east, 'POST', `/quotes/${q2.id}/retry-approval`);
  assert.equal(retry.status, 'confirmed');
  const deliveredSnap = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, runId2 as string);
    return s && s.receipt.state === 'finished' ? s : null;
  }, 'delivered after host restart');
  assert.equal(deliveredSnap.branch, 'approved');
  assert.equal(deliveredSnap.approvalOutput.recordRef, `rock-quote-approval:${a2.id}`);
  assert.ok(deliveredSnap.transitions.includes('approval:approved'));
});

test('Draflow: tampered/stale content is rejected at decide/confirm; withdrawal cancels the run; late decisions only audit', async () => {
  const deals = await openDeals(USER.aoki);
  const deal = deals[0];
  const catalog = await ok(USER.aoki, 'GET', '/products');
  const hht = catalog.find((p: any) => p.code === 'HW-HHT'); const ins = catalog.find((p: any) => p.code === 'SRV-INS');
  assert.ok(deal && hht && ins);

  // Tampering with content while pending blocks the decision and keeps quote/approval unchanged.
  const q1 = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '改ざん検出（申請中）', lines: [line(ins, 1, { discountPercent: 20 })] }, 201);
  const s1 = await ok(USER.aoki, 'POST', `/quotes/${q1.id}/submit`, { version: 1 });
  const a1 = s1.latest_approval;
  const p1 = await waitPending(USER.aoki, q1.id);
  const run1 = p1.latest_approval.run_id as string;
  await waitRun(USER.aoki, q1.id, a1.id, (s) => s.binding?.createState === 'confirmed', 'run1 waiting');
  const originalNotes = p1.notes;
  await db.write((q) => q("update rock.quote set notes = '改ざん' where id = $1", [q1.id]));
  const staleDecision = await call(USER.east, 'POST', `/approvals/${a1.id}/decide`, { decision: 'approved' });
  assert.equal(staleDecision.status, 409);
  assert.ok((await auditAction('quote.approve', 'denied')).some((a) => a.object_id === a1.id && a.detail?.reason === 'STALE_CONTENT'));
  const still = await ok(USER.aoki, 'GET', `/quotes/${q1.id}`);
  assert.deepEqual([still.status, still.version, still.latest_approval.status], ['pending_approval', 2, 'pending']);
  await db.write((q) => q('update rock.quote set notes = $2 where id = $1', [q1.id, originalNotes]));

  // Withdraw cancels the waiting Draflow run and supersedes the approval. A delayed decision changes nothing and is audited.
  const withdrawn = await ok(USER.aoki, 'POST', `/quotes/${q1.id}/withdraw`, { version: 2 });
  assert.deepEqual([withdrawn.status, withdrawn.version, withdrawn.latest_approval.status], ['draft', 3, 'superseded']);
  const cancelledSnap = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, run1);
    return s && s.receipt.state === 'finished' ? s : null;
  }, 'withdrawn run canceled');
  assert.equal(cancelledSnap.receipt.outcome, 'canceled');
  assert.equal(cancelledSnap.branch, null);
  assert.equal(cancelledSnap.tasks.some((t: any) => t.nodeId === 'approved' || t.nodeId === 'rejected'), false);
  const late = await call(USER.east, 'POST', `/approvals/${a1.id}/decide`, { decision: 'approved' });
  assert.equal(late.status, 409);
  assert.ok((await auditAction('quote.approve', 'denied')).some((a) => a.object_id === a1.id && a.detail?.reason === 'APPROVAL_NOT_OPEN'));
  const afterLate = await ok(USER.aoki, 'GET', `/quotes/${q1.id}`);
  assert.deepEqual([afterLate.status, afterLate.version, afterLate.latest_approval.status], ['draft', 3, 'superseded']);
  const afterLateDeal = await ok(USER.aoki, 'GET', `/deals/${deal.id}`);
  assert.notEqual(afterLateDeal.amount, 0);

  // Edit changes content_revision; resubmission creates a new approval; only that approval can unlock confirmation.
  const edited = await ok(USER.aoki, 'PATCH', `/quotes/${q1.id}`, { version: 3, lines: [line(ins, 1, { discountPercent: 15 })] });
  assert.deepEqual([edited.content_revision, edited.version, edited.lines[0].discount_bp], [2, 4, 1500]);
  const s1b = await ok(USER.aoki, 'POST', `/quotes/${q1.id}/submit`, { version: 4 });
  assert.notEqual(s1b.latest_approval.id, a1.id);
  assert.ok(['pending_dispatch', 'pending'].includes(s1b.latest_approval.status));
  const p1b = await waitPending(USER.aoki, q1.id);
  const a1b = p1b.latest_approval;
  await waitRun(USER.aoki, q1.id, a1b.id, (s) => s.binding?.createState === 'confirmed', 'new run waiting');
  assert.equal((await call(USER.east, 'POST', `/approvals/${a1.id}/decide`, { decision: 'approved' })).status, 409);
  const approved1b = await ok(USER.east, 'POST', `/approvals/${a1b.id}/decide`, { decision: 'approved' });
  assert.equal(approved1b.draflow_delivery.delivered, true);
  const snap1b = await waitFor(async () => {
    const s = await draflowRunSnapshot(db, TENANT, a1b.run_id as string);
    return s && s.receipt.state === 'finished' ? s : null;
  }, 'new run approved');
  assert.equal(snap1b.branch, 'approved');
  assert.equal(snap1b.approvalOutput.recordRef, `rock-quote-approval:${a1b.id}`);

  // After approval, tampering with the stored quote content_revision or notes makes confirm fail without changing status.
  await db.write((q) => q('update rock.quote set content_revision = content_revision + 1 where id = $1', [q1.id]));
  const revMismatch = await call(USER.aoki, 'POST', `/quotes/${q1.id}/confirm`, { version: 6 });
  assert.equal(revMismatch.status, 409);
  await db.write((q) => q('update rock.quote set content_revision = content_revision - 1 where id = $1', [q1.id]));
  await db.write((q) => q("update rock.quote set notes = '改ざん（承認後）' where id = $1", [q1.id]));
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${q1.id}/confirm`, { version: 6 })).status, 409);
  assert.equal((await ok(USER.aoki, 'GET', `/quotes/${q1.id}`)).status, 'approved');
  await db.write((q) => q('update rock.quote set notes = $2 where id = $1', [q1.id, p1b.notes]));
  // A threshold change alters policy_version and invalidates the approved content until the policy is restored.
  process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1500';
  const policyMismatch = await call(USER.aoki, 'POST', `/quotes/${q1.id}/confirm`, { version: 6 });
  process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
  assert.equal(policyMismatch.status, 409);
  const confirmed = await ok(USER.aoki, 'POST', `/quotes/${q1.id}/confirm`, { version: 6 });
  assert.deepEqual([confirmed.status, confirmed.version], ['confirmed', 7]);
  // Old approvals in history remain historical evidence only.
  assert.ok(confirmed.approvals.some((a: any) => a.id === a1.id && a.status === 'superseded'));
  assert.ok(confirmed.approvals.some((a: any) => a.id === a1b.id && a.status === 'approved'));
});
