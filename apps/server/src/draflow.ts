// Draflow v0.1.0 integration for Rock quote discounts (vendored under vendor/draflow).
// Rock owns the approval record and all business decisions; Draflow only coordinates the wait/resume.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { NodeHost } from '../../../vendor/draflow/server/dist/host.js';
import { NodeRegistry } from '@draflow/core';
import { standardNodes } from '@draflow/nodes';
import { approvalNode, type ApprovalCreateRequest, type ApprovalDecision, type ApprovalPort } from '@draflow/human-task';
import type { Db, Q } from '@rock/db';
import { logServerError, newErrorId } from './error-response.ts';

export const DRAFLOW_WORKFLOW_ID = 'quote-discount-approval';
export const DRAFLOW_TRIGGER_NODE_ID = 'quote-submitted';
export const DRAFLOW_APPROVAL_STEP_ID = 'discount';
export const DRAFLOW_POLICY_ID = 'rock-quote-discount';
export const DRAFLOW_POLICY_REVISION = 1;
export type ApprovalEngine = 'draflow' | 'host';

export type ApprovalRow = {
  id: string; tenant_id: string; quote_id: string; content_revision: number; content_hash: string;
  policy_version: string; engine: ApprovalEngine; run_id: string | null; status: string;
  requested_by: string; requested_at: Date | string; decided_by: string | null;
  decided_at: Date | string | null; decision_note: string; updated_at: Date | string;
};

export const approvalRecordRef = (approvalId: string) => `rock-quote-approval:${approvalId}`;

/** Selected approval engine for new submissions. Both engines are supported; draflow is the default. */
export function approvalEngine(): ApprovalEngine {
  return (process.env.ROCK_APPROVAL_ENGINE ?? '').trim().toLowerCase() === 'host' ? 'host' : 'draflow';
}

function draflowDisabled(): boolean {
  const v = (process.env.ROCK_DRAFLOW_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

export function draflowLedgerPath(): string {
  return process.env.ROCK_DRAFLOW_LEDGER?.trim() || '.local/draflow/ledger.sqlite';
}

function loadWorkflow(): any {
  return JSON.parse(readFileSync(new URL('../draflow/quote-discount-approval.json', import.meta.url), 'utf8'));
}

const toMs = (value: Date | string | number): number => value instanceof Date ? value.getTime() : typeof value === 'number' ? value : Date.parse(value);

function decisionFor(row: ApprovalRow): ApprovalDecision {
  const result = row.status === 'approved' ? 'approved' : row.status === 'rejected' ? 'rejected' : 'canceled';
  return {
    requestId: row.id, operationId: row.id, approvalStepId: DRAFLOW_APPROVAL_STEP_ID, occurrence: 1,
    result, decidedAt: toMs(row.decided_at ?? row.updated_at), recordRef: approvalRecordRef(row.id),
  };
}

function buildApprovalPort(getDb: () => Db): ApprovalPort {
  return {
    async create(request: ApprovalCreateRequest, key: string, _signal: AbortSignal) {
      if (typeof key !== 'string' || key.length === 0) return { status: 'rejected', reason: 'missing idempotency key' };
      if (request.policyId !== DRAFLOW_POLICY_ID || request.policyRevision !== DRAFLOW_POLICY_REVISION
        || request.approvalStepId !== DRAFLOW_APPROVAL_STEP_ID || request.occurrence !== 1) {
        return { status: 'rejected', reason: 'unknown approval policy or step' };
      }
      return getDb().write(async (q: Q) => {
        const found = await q('select * from rock.quote_approval where id = $1 and tenant_id = $2 for update', [request.operationId, request.tenantId]);
        const row = found.rows[0] as ApprovalRow | undefined;
        if (!row) return { status: 'rejected', reason: 'approval request not found' };
        if (row.engine !== 'draflow') return { status: 'rejected', reason: 'approval is not assigned to draflow' };
        if (row.status === 'pending_dispatch') {
          await q("update rock.quote_approval set status = 'pending', run_id = $2, updated_at = now() where id = $1", [row.id, request.runId]);
          return { status: 'created', requestId: row.id };
        }
        if (row.status === 'pending') {
          if (!row.run_id) await q('update rock.quote_approval set run_id = $2, updated_at = now() where id = $1', [row.id, request.runId]);
          return { status: 'existing', requestId: row.id };
        }
        if (row.status === 'approved' || row.status === 'rejected') return { status: 'existing', requestId: row.id };
        if (row.status === 'superseded' && !row.run_id) {
          await q('update rock.quote_approval set run_id = $2, updated_at = now() where id = $1', [row.id, request.runId]);
        }
        return { status: 'rejected', reason: `approval is ${row.status}` };
      });
    },
    async query(requestId: string, _signal: AbortSignal) {
      const r = await getDb().read((q: Q) => q('select * from rock.quote_approval where id = $1', [requestId]));
      const row = r.rows[0] as ApprovalRow | undefined;
      if (!row) return { status: 'unknown' as const };
      if (row.status === 'pending_dispatch' || row.status === 'pending') return { status: 'pending' as const };
      if (row.status === 'approved' || row.status === 'rejected' || row.status === 'superseded') {
        return { status: 'terminal' as const, decision: decisionFor(row) };
      }
      return { status: 'unknown' as const };
    },
    async cancel(requestId: string, _key: string, _signal: AbortSignal) {
      return getDb().write(async (q: Q) => {
        const r = await q('select * from rock.quote_approval where id = $1 for update', [requestId]);
        const row = r.rows[0] as ApprovalRow | undefined;
        if (!row) return { status: 'canceled' as const };
        if (row.status === 'pending_dispatch' || row.status === 'pending') {
          await q("update rock.quote_approval set status = 'superseded', updated_at = now() where id = $1", [row.id]);
          return { status: 'canceled' as const };
        }
        if (row.status === 'approved' || row.status === 'rejected') return { status: 'alreadyTerminal' as const, decision: decisionFor(row) };
        return { status: 'canceled' as const };
      });
    },
  };
}

type DraflowService = { host: NodeHost; organization: string; ledgerPath: string };
let service: DraflowService | undefined;
let serviceDb: Db | undefined;

/** The in-process singleton NodeHost (one per Rock process; SQLite ledger by default). */
export function ensureDraflowHost(db: Db, organization: string): DraflowService {
  if (draflowDisabled()) throw new Error('Draflow host is disabled (ROCK_DRAFLOW_DISABLED)');
  if (service) {
    if (service.organization !== organization) throw new Error('Draflow host is already bound to another organization in this process');
    serviceDb = db;
    return service;
  }
  const ledgerPath = draflowLedgerPath();
  if (ledgerPath !== ':memory:' && !ledgerPath.startsWith('file:')) mkdirSync(dirname(resolve(ledgerPath)), { recursive: true });
  const registry = new NodeRegistry().registerAll([...standardNodes, approvalNode]);
  const port = buildApprovalPort(() => { if (!serviceDb) throw new Error('Rock database is not attached'); return serviceDb; });
  serviceDb = db;
  const queryMs = Number(process.env.ROCK_DRAFLOW_APPROVAL_QUERY_MS ?? 86_400_000);
  const approvalQueryMs = Number.isSafeInteger(queryMs) && queryMs >= 1 ? queryMs : 86_400_000;
  const host = new NodeHost(ledgerPath, { organization, registry, approvals: port, approvalQueryMs });
  try {
    const workflow = loadWorkflow();
    const revision = host.publish(workflow);
    host.activate(workflow.id, revision);
  } catch (e) {
    void host.close().catch(() => {});
    serviceDb = undefined;
    throw e;
  }
  service = { host, organization, ledgerPath };
  return service;
}

/** Closes the singleton host. Tests call this on teardown or to inject a Draflow outage. */
export async function stopDraflowHost(): Promise<void> {
  const current = service;
  service = undefined;
  serviceDb = undefined;
  if (current) await current.host.close();
}

/** Starts (or idempotently re-attaches to) the Draflow run for a pending_dispatch approval. */
export async function startDraflowApproval(db: Db, tenantId: string, approval: ApprovalRow): Promise<{ runId: string }> {
  const svc = ensureDraflowHost(db, tenantId);
  const runId = svc.host.accept(
    DRAFLOW_WORKFLOW_ID, DRAFLOW_TRIGGER_NODE_ID,
    { key: `rock-quote-approval:${approval.id}`, items: [{ json: { operationId: approval.id, quoteId: approval.quote_id } }] },
    { keepKey: true },
  );
  const lateCancelDeliveryId = await db.write(async (q) => {
    const upd = (await q(
      `update rock.quote_approval
          set run_id = coalesce(run_id, $2), updated_at = now()
        where id = $1 and tenant_id = $3 and status in ('pending_dispatch', 'pending', 'superseded')
        returning status, quote_id, run_id`,
      [approval.id, runId, tenantId],
    )).rows[0] as { status: string; quote_id: string; run_id: string | null } | undefined;
    if (upd?.status === 'superseded') {
      const deliv = (await q(
        `insert into rock.quote_approval_delivery (tenant_id, approval_id, quote_id, kind, decision, run_id, event_id, status)
         values ($1, $2, $3, 'cancel', null, $4, $5, 'pending')
         on conflict (approval_id, kind) do update
           set run_id = coalesce(rock.quote_approval_delivery.run_id, excluded.run_id),
               updated_at = now()
         returning id`,
        [tenantId, approval.id, upd.quote_id, upd.run_id ?? runId, `rock-quote-approval-cancel:${approval.id}`],
      )).rows[0];
      return deliv ? String(deliv.id) : null;
    }
    return null;
  });
  if (lateCancelDeliveryId) {
    await executeDraflowDelivery(db, tenantId, lateCancelDeliveryId);
  }
  return { runId };
}

export type ApprovalDeliveryRow = {
  id: string;
  tenant_id: string;
  approval_id: string;
  quote_id: string;
  kind: 'decision' | 'cancel';
  decision: 'approved' | 'rejected' | null;
  run_id: string | null;
  event_id: string;
  status: 'pending' | 'delivered' | 'unknown';
  attempt_seq: number;
  attempts: number;
  last_attempt_at: Date | string | null;
  delivered_at: Date | string | null;
  last_error_code: string | null;
  last_error_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export type DraflowDeliveryResult = {
  id?: string;
  status?: 'pending' | 'delivered' | 'unknown';
  attempts?: number;
  delivered: boolean;
  outcome?: unknown;
  error?: string;
  code?: string;
  errorId?: string;
};

export type DraflowDeliveryHook = (
  delivery: ApprovalDeliveryRow,
  attemptSeq: number,
  defaults: {
    send: () => Promise<{ outcome: unknown }>;
    query: () => Promise<'delivered' | 'not_delivered' | 'unknown'>;
  },
) => Promise<{ status?: 'delivered' | 'pending' | 'unknown'; sendOutcome?: unknown; outcome?: unknown; error?: unknown }>;

let deliveryHookForTest: DraflowDeliveryHook | undefined;

/** Test seam only: intercept Draflow send/reconciliation to simulate timeouts, post-apply disconnects, and races. */
export function setDraflowDeliveryHookForTest(hook: DraflowDeliveryHook | undefined): void {
  deliveryHookForTest = hook;
}

/**
 * Classifies the resolved return value of Draflow's acceptApprovalDecision() or cancel().
 * Explicit 'ignored' (e.g. decision_conflict / request_mismatch) holds as 'unknown' with
 * code 'DRAFLOW_DECISION_CONFLICT' without querying transitions; explicit canceled === false
 * holds as 'pending' with code 'DRAFLOW_CANCEL_FAILED' without querying transitions.
 */
export async function classifyDraflowSendOutcome(
  kind: 'decision' | 'cancel',
  outcome: unknown,
  query: () => Promise<'delivered' | 'not_delivered' | 'unknown'>,
): Promise<{ status: 'delivered' | 'pending' | 'unknown'; code: string | null }> {
  const rec = (outcome && typeof outcome === 'object') ? outcome as Record<string, unknown> : null;
  if (kind === 'decision') {
    const st = rec?.status;
    if (st === 'resumed' || st === 'duplicate' || st === 'held') {
      return { status: 'delivered', code: null };
    }
    // An explicit 'ignored' (e.g. decision_conflict / request_mismatch) must NEVER be converted to 'delivered'
    // by a transition-only ledger query: persist DRAFLOW_DECISION_CONFLICT for operator investigation.
    if (st === 'ignored') {
      return { status: 'unknown', code: 'DRAFLOW_DECISION_CONFLICT' };
    }
    const reconciled = await query();
    if (reconciled === 'delivered') return { status: 'delivered', code: null };
    if (reconciled === 'unknown') return { status: 'unknown', code: 'DRAFLOW_DELIVERY_UNKNOWN' };
    return { status: 'pending', code: 'DRAFLOW_DELIVERY_FAILED' };
  }
  // cancel: only explicit canceled === true confirms delivery; explicit false stays 'pending' (never 'delivered').
  if (rec?.canceled === true) {
    return { status: 'delivered', code: null };
  }
  if (rec?.canceled === false) {
    return { status: 'pending', code: 'DRAFLOW_CANCEL_FAILED' };
  }
  const reconciled = await query();
  if (reconciled === 'delivered') return { status: 'delivered', code: null };
  if (reconciled === 'unknown') return { status: 'unknown', code: 'DRAFLOW_DELIVERY_UNKNOWN' };
  return { status: 'pending', code: 'DRAFLOW_CANCEL_FAILED' };
}

const DELIVERY_SELECT_COLS = `id, tenant_id, approval_id, quote_id, kind, decision, run_id, event_id,
  status, attempt_seq, attempts, last_attempt_at, delivered_at, last_error_code, last_error_id,
  created_at, updated_at`;

/** True when a delivery failure may have happened after Draflow already applied the change. */
export function isAmbiguousDeliveryError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; message?: string };
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  if (typeof e.code === 'string' && ['ETIMEDOUT', 'ECONNRESET', 'EPIPE', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE'].includes(e.code)) return true;
  const msg = typeof e.message === 'string' ? e.message : '';
  return /\b(timeout|timed out|socket hang up|econnreset|disconnected?|ambiguous|unknown outcome)\b/i.test(msg);
}

/** Queries Draflow's local ledger to reconcile whether a decision or cancel was already applied. */
export async function queryDraflowDeliveryStatus(
  db: Db,
  tenantId: string,
  delivery: Pick<ApprovalDeliveryRow, 'kind' | 'decision' | 'run_id'>,
): Promise<'delivered' | 'not_delivered' | 'unknown'> {
  if (!delivery.run_id) return 'not_delivered';
  try {
    const svc = ensureDraflowHost(db, tenantId);
    const receipt = svc.host.receipt(delivery.run_id);
    if (!receipt) return 'not_delivered';
    if (delivery.kind === 'cancel') {
      if (receipt.state === 'finished' && receipt.outcome === 'canceled') return 'delivered';
      const binding = svc.host.approvalBinding(delivery.run_id) as { cancelState?: string | null } | undefined;
      if (binding?.cancelState === 'requested' || binding?.cancelState === 'confirmed') return 'delivered';
      return 'not_delivered';
    }
    const transitions = svc.host.transitions(delivery.run_id).map((t: any) => String(t.reason));
    if (delivery.decision && transitions.includes(`approval:${delivery.decision}`)) return 'delivered';
    if (receipt.state === 'waiting') return 'not_delivered';
    if (receipt.state === 'finished' && receipt.outcome === 'success') return 'unknown';
    return 'not_delivered';
  } catch (e) {
    logServerError(newErrorId(), 'draflow.query_delivery', e, { runId: delivery.run_id, kind: delivery.kind });
    return 'unknown';
  }
}

/**
 * Executes one persisted Draflow delivery attempt using a three-phase pattern:
 * 1) Short TX #1 claims the row and bumps attempt_seq/attempts (committed immediately).
 * 2) Draflow call / reconciliation runs OUTSIDE any Rock DB transaction.
 * 3) Short TX #2 CAS-updates status only if still not 'delivered' AND attempt_seq matches,
 *    never demoting 'unknown' back to 'pending'.
 */
export async function executeDraflowDelivery(db: Db, tenantId: string, deliveryId: string): Promise<DraflowDeliveryResult> {
  type Claim = {
    row: ApprovalDeliveryRow;
    attemptSeq: number;
    decidedAt: Date | string;
    approvalStatus: string;
    approvalEngine: string;
  };
  const claimed = await db.write(async (q): Promise<{ alreadyDelivered: true; row: ApprovalDeliveryRow } | { missing: true } | Claim> => {
    const cur = (await q(
      `select ${DELIVERY_SELECT_COLS} from rock.quote_approval_delivery where id = $1 and tenant_id = $2 for update`,
      [deliveryId, tenantId],
    )).rows[0] as ApprovalDeliveryRow | undefined;
    if (!cur) return { missing: true };
    if (cur.status === 'delivered') return { alreadyDelivered: true, row: cur };
    const approval = (await q(
      'select status, engine, run_id, decided_at, updated_at from rock.quote_approval where id = $1 and tenant_id = $2',
      [cur.approval_id, tenantId],
    )).rows[0] as { status: string; engine: string; run_id: string | null; decided_at: Date | string | null; updated_at: Date | string } | undefined;
    const runId = cur.run_id ?? approval?.run_id ?? null;
    const bumped = (await q(
      `update rock.quote_approval_delivery
          set attempt_seq = attempt_seq + 1,
              attempts = attempts + 1,
              run_id = coalesce(run_id, $3),
              last_attempt_at = now(),
              updated_at = now()
        where id = $1 and tenant_id = $2
        returning ${DELIVERY_SELECT_COLS}`,
      [deliveryId, tenantId, runId],
    )).rows[0] as ApprovalDeliveryRow;
    return {
      row: bumped,
      attemptSeq: Number(bumped.attempt_seq),
      decidedAt: approval?.decided_at ?? approval?.updated_at ?? bumped.created_at,
      approvalStatus: approval?.status ?? '',
      approvalEngine: approval?.engine ?? '',
    };
  });

  if ('missing' in claimed) {
    return { delivered: false, code: 'DRAFLOW_INVALID_APPROVAL', error: 'Draflowへの配送記録が見つかりません。' };
  }
  if ('alreadyDelivered' in claimed) {
    return {
      id: claimed.row.id,
      status: 'delivered',
      attempts: Number(claimed.row.attempts),
      delivered: true,
      outcome: { status: 'already_delivered' },
    };
  }

  const { row, attemptSeq, decidedAt, approvalEngine } = claimed;
  if (row.kind === 'decision' && approvalEngine !== 'draflow') {
    return { id: row.id, status: row.status, attempts: Number(row.attempts), delivered: false, code: 'DRAFLOW_INVALID_APPROVAL', error: 'Draflowへの配送対象として無効な承認状態です。' };
  }

  const doSend = async (): Promise<{ outcome: unknown }> => {
    const svc = ensureDraflowHost(db, tenantId);
    if (row.kind === 'cancel') {
      if (!row.run_id) return { outcome: { status: 'no_run' } };
      const changed = svc.host.cancel(row.run_id);
      return { outcome: { canceled: Boolean(changed) } };
    }
    const outcome = svc.host.acceptApprovalDecision({
      organization: tenantId,
      eventId: row.event_id,
      decision: {
        requestId: row.approval_id,
        operationId: row.approval_id,
        approvalStepId: DRAFLOW_APPROVAL_STEP_ID,
        occurrence: 1,
        result: row.decision as 'approved' | 'rejected',
        decidedAt: toMs(decidedAt),
        recordRef: approvalRecordRef(row.approval_id),
      },
    });
    return { outcome };
  };
  const doQuery = () => queryDraflowDeliveryStatus(db, tenantId, row);

  let nextStatus: 'pending' | 'delivered' | 'unknown' = 'pending';
  let outcome: unknown;
  let errorCode: string | null = null;
  let errorId: string | null = null;
  let publicError: string | undefined;

  if (deliveryHookForTest) {
    try {
      const hookResult = await deliveryHookForTest(row, attemptSeq, { send: doSend, query: doQuery });
      if (hookResult.status === undefined) {
        const classified = await classifyDraflowSendOutcome(row.kind, hookResult.sendOutcome, doQuery);
        nextStatus = classified.status;
        outcome = hookResult.sendOutcome;
        if (nextStatus !== 'delivered') {
          errorId = newErrorId();
          errorCode = classified.code ?? (nextStatus === 'unknown' ? 'DRAFLOW_DELIVERY_UNKNOWN' : (row.kind === 'cancel' ? 'DRAFLOW_CANCEL_FAILED' : 'DRAFLOW_DELIVERY_FAILED'));
          publicError = errorCode === 'DRAFLOW_DECISION_CONFLICT'
            ? 'Draflow側の決定内容と一致しないため自動配送を停止しました。状態を確認してください。'
            : nextStatus === 'unknown'
              ? 'Draflowへの配送結果を確認できませんでした。状態確認後に再試行してください。'
              : (row.kind === 'cancel' ? 'Draflowの承認実行の取消に失敗しました。' : 'Draflowへの承認結果の配送に失敗しました。');
          logServerError(errorId, row.kind === 'cancel' ? 'draflow.cancel_run' : 'draflow.deliver_decision', hookResult.error ?? errorCode, { deliveryId: row.id, approvalId: row.approval_id, status: nextStatus });
        }
      } else {
        nextStatus = hookResult.status;
        outcome = hookResult.outcome;
        if (nextStatus !== 'delivered') {
          errorId = newErrorId();
          errorCode = nextStatus === 'unknown'
            ? 'DRAFLOW_DELIVERY_UNKNOWN'
            : (row.kind === 'cancel' ? 'DRAFLOW_CANCEL_FAILED' : 'DRAFLOW_DELIVERY_FAILED');
          publicError = nextStatus === 'unknown'
            ? 'Draflowへの配送結果を確認できませんでした。状態確認後に再試行してください。'
            : (row.kind === 'cancel' ? 'Draflowの承認実行の取消に失敗しました。' : 'Draflowへの承認結果の配送に失敗しました。');
          logServerError(errorId, row.kind === 'cancel' ? 'draflow.cancel_run' : 'draflow.deliver_decision', hookResult.error ?? errorCode, { deliveryId: row.id, approvalId: row.approval_id, status: nextStatus });
        }
      }
    } catch (e) {
      const ambiguous = isAmbiguousDeliveryError(e);
      if (ambiguous) {
        const reconciled = await doQuery();
        if (reconciled === 'delivered') {
          nextStatus = 'delivered';
          outcome = { status: 'reconciled' };
        } else {
          nextStatus = 'unknown';
          errorId = newErrorId();
          errorCode = 'DRAFLOW_DELIVERY_UNKNOWN';
          publicError = 'Draflowへの配送結果を確認できませんでした。状態確認後に再試行してください。';
          logServerError(errorId, 'draflow.deliver_decision', e, { deliveryId: row.id, approvalId: row.approval_id, ambiguous: true });
        }
      } else {
        nextStatus = 'pending';
        errorId = newErrorId();
        errorCode = row.kind === 'cancel' ? 'DRAFLOW_CANCEL_FAILED' : 'DRAFLOW_DELIVERY_FAILED';
        publicError = row.kind === 'cancel' ? 'Draflowの承認実行の取消に失敗しました。' : 'Draflowへの承認結果の配送に失敗しました。';
        logServerError(errorId, row.kind === 'cancel' ? 'draflow.cancel_run' : 'draflow.deliver_decision', e, { deliveryId: row.id, approvalId: row.approval_id });
      }
    }
  } else {
    // Explicit decision conflicts persisted as DRAFLOW_DECISION_CONFLICT must NEVER be auto-promoted to
    // 'delivered' on retry via a transition-only ledger query; hold for operator investigation.
    if (row.status === 'unknown' && row.last_error_code === 'DRAFLOW_DECISION_CONFLICT') {
      nextStatus = 'unknown';
      errorId = row.last_error_id ?? newErrorId();
      errorCode = 'DRAFLOW_DECISION_CONFLICT';
      publicError = 'Draflow側の決定内容と一致しないため自動配送を停止しました。状態を確認してください。';
    } else if (row.status === 'unknown') {
      // Normal path: if previously unknown due to an ambiguous error, reconcile first before resending.
      const reconciled = await doQuery();
      if (reconciled === 'delivered') {
        nextStatus = 'delivered';
        outcome = { status: 'reconciled' };
      } else if (reconciled === 'unknown') {
        nextStatus = 'unknown';
        errorId = newErrorId();
        errorCode = 'DRAFLOW_DELIVERY_UNKNOWN';
        publicError = 'Draflowへの配送結果を確認できませんでした。状態確認後に再試行してください。';
      }
    } else if (row.status === 'pending' && row.kind === 'cancel' && row.run_id) {
      // If a previous cancel succeeded in Draflow before Rock persisted 'delivered', cancel() now
      // returns false; reconcile pending cancel rows against the ledger before resending.
      const reconciled = await doQuery();
      if (reconciled === 'delivered') {
        nextStatus = 'delivered';
        outcome = { status: 'reconciled' };
      }
    }
    if (nextStatus !== 'delivered' && !(row.status === 'unknown' && (errorCode === 'DRAFLOW_DELIVERY_UNKNOWN' || errorCode === 'DRAFLOW_DECISION_CONFLICT'))) {
      try {
        const sent = await doSend();
        const classified = await classifyDraflowSendOutcome(row.kind, sent.outcome, doQuery);
        nextStatus = classified.status;
        outcome = sent.outcome;
        if (nextStatus !== 'delivered') {
          errorId = newErrorId();
          errorCode = classified.code ?? (nextStatus === 'unknown' ? 'DRAFLOW_DELIVERY_UNKNOWN' : (row.kind === 'cancel' ? 'DRAFLOW_CANCEL_FAILED' : 'DRAFLOW_DELIVERY_FAILED'));
          publicError = errorCode === 'DRAFLOW_DECISION_CONFLICT'
            ? 'Draflow側の決定内容と一致しないため自動配送を停止しました。状態を確認してください。'
            : nextStatus === 'unknown'
              ? 'Draflowへの配送結果を確認できませんでした。状態確認後に再試行してください。'
              : (row.kind === 'cancel' ? 'Draflowの承認実行の取消に失敗しました。' : 'Draflowへの承認結果の配送に失敗しました。');
          logServerError(errorId, row.kind === 'cancel' ? 'draflow.cancel_run' : 'draflow.deliver_decision', errorCode, { deliveryId: row.id, approvalId: row.approval_id, status: nextStatus, outcome: sent.outcome });
        }
      } catch (e) {
        const ambiguous = isAmbiguousDeliveryError(e);
        if (ambiguous) {
          const reconciled = await doQuery();
          if (reconciled === 'delivered') {
            nextStatus = 'delivered';
            outcome = { status: 'reconciled' };
          } else {
            nextStatus = 'unknown';
            errorId = newErrorId();
            errorCode = 'DRAFLOW_DELIVERY_UNKNOWN';
            publicError = 'Draflowへの配送結果を確認できませんでした。状態確認後に再試行してください。';
            logServerError(errorId, row.kind === 'cancel' ? 'draflow.cancel_run' : 'draflow.deliver_decision', e, { deliveryId: row.id, approvalId: row.approval_id, ambiguous: true });
          }
        } else {
          nextStatus = 'pending';
          errorId = newErrorId();
          errorCode = row.kind === 'cancel' ? 'DRAFLOW_CANCEL_FAILED' : 'DRAFLOW_DELIVERY_FAILED';
          publicError = row.kind === 'cancel' ? 'Draflowの承認実行の取消に失敗しました。' : 'Draflowへの承認結果の配送に失敗しました。';
          logServerError(errorId, row.kind === 'cancel' ? 'draflow.cancel_run' : 'draflow.deliver_decision', e, { deliveryId: row.id, approvalId: row.approval_id });
        }
      }
    }
  }

  // Short TX #2: CAS update that never overwrites 'delivered', never demotes 'unknown' to 'pending', and rejects stale attempt_seq.
  const persisted = await db.write(async (q) => {
    const upd = await q(
      `update rock.quote_approval_delivery
          set status = case
                when $2 = 'delivered' then 'delivered'
                when $2 = 'unknown' then 'unknown'
                when status = 'unknown' then 'unknown'
                else 'pending'
              end,
              delivered_at = case when $2 = 'delivered' then now() else delivered_at end,
              last_error_code = case when $2 = 'delivered' then null else $4 end,
              last_error_id = case when $2 = 'delivered' then null else $5 end,
              updated_at = now()
        where id = $1 and tenant_id = $6 and status <> 'delivered' and attempt_seq = $3
        returning id, status, attempts, delivered_at, last_error_code, last_error_id`,
      [row.id, nextStatus, attemptSeq, errorCode, errorId, tenantId],
    );
    if (upd.rows[0]) return upd.rows[0] as { id: string; status: 'pending' | 'delivered' | 'unknown'; attempts: number; last_error_code: string | null; last_error_id: string | null };
    return (await q(
      'select id, status, attempts, last_error_code, last_error_id from rock.quote_approval_delivery where id = $1 and tenant_id = $2',
      [row.id, tenantId],
    )).rows[0] as { id: string; status: 'pending' | 'delivered' | 'unknown'; attempts: number; last_error_code: string | null; last_error_id: string | null };
  });

  if (persisted.status === 'delivered') {
    return { id: persisted.id, status: 'delivered', attempts: Number(persisted.attempts), delivered: true, outcome };
  }
  return {
    id: persisted.id,
    status: persisted.status,
    attempts: Number(persisted.attempts),
    delivered: false,
    code: persisted.last_error_code ?? errorCode ?? (persisted.status === 'unknown' ? 'DRAFLOW_DELIVERY_UNKNOWN' : 'DRAFLOW_DELIVERY_FAILED'),
    error: publicError ?? (persisted.last_error_code === 'DRAFLOW_DECISION_CONFLICT'
      ? 'Draflow側の決定内容と一致しないため自動配送を停止しました。状態を確認してください。'
      : persisted.status === 'unknown'
      ? 'Draflowへの配送結果を確認できませんでした。状態確認後に再試行してください。'
      : (row.kind === 'cancel' ? 'Draflowの承認実行の取消に失敗しました。' : 'Draflowへの承認結果の配送に失敗しました。')),
    errorId: persisted.last_error_id ?? errorId ?? undefined,
  };
}

/** Delivers Rock's committed approval decision to Draflow's trusted host API. Never used as business authority. */
export async function deliverDraflowDecision(db: Db, tenantId: string, approval: ApprovalRow): Promise<{ delivered: boolean; outcome?: unknown; error?: string; code?: string; errorId?: string }> {
  if (approval.engine !== 'draflow' || (approval.status !== 'approved' && approval.status !== 'rejected')) {
    return { delivered: false, code: 'DRAFLOW_INVALID_APPROVAL', error: 'Draflowへの配送対象として無効な承認状態です。' };
  }
  try {
    const svc = ensureDraflowHost(db, tenantId);
    const eventId = `rock-quote-approval-decision:${approval.id}:${approval.status}`;
    const outcome = svc.host.acceptApprovalDecision({
      organization: tenantId,
      eventId,
      decision: {
        requestId: approval.id, operationId: approval.id, approvalStepId: DRAFLOW_APPROVAL_STEP_ID, occurrence: 1,
        result: approval.status, decidedAt: toMs(approval.decided_at ?? approval.updated_at), recordRef: approvalRecordRef(approval.id),
      },
    });
    return { delivered: true, outcome };
  } catch (e) {
    const errorId = newErrorId();
    logServerError(errorId, 'draflow.deliver_decision', e, { approvalId: approval.id });
    return { delivered: false, code: 'DRAFLOW_DELIVERY_FAILED', error: 'Draflowへの承認結果の配送に失敗しました。', errorId };
  }
}

/** Asks Draflow to cancel a run (used by withdraw/cancel). Failures never roll back Rock state. */
export async function cancelDraflowRun(db: Db, tenantId: string, runId: string | null | undefined): Promise<{ canceled: boolean; error?: string; code?: string; errorId?: string }> {
  if (!runId) return { canceled: false };
  try {
    const svc = ensureDraflowHost(db, tenantId);
    const changed = svc.host.cancel(runId);
    return { canceled: Boolean(changed) };
  } catch (e) {
    const errorId = newErrorId();
    logServerError(errorId, 'draflow.cancel_run', e, { runId });
    return { canceled: false, code: 'DRAFLOW_CANCEL_FAILED', error: 'Draflowの承認実行の取消に失敗しました。', errorId };
  }
}

/** Read-only view for tests/operators: Rock decides confirmation; this just shows what Draflow did. */
export async function draflowRunSnapshot(db: Db, tenantId: string, runId: string): Promise<any> {
  const svc = ensureDraflowHost(db, tenantId);
  const receipt = svc.host.receipt(runId);
  if (!receipt) return null;
  const binding = svc.host.approvalBinding(runId) ?? null;
  const transitions = svc.host.transitions(runId).map((t: any) => t.reason);
  const history = receipt.state === 'finished' ? await svc.host.history.get(DRAFLOW_WORKFLOW_ID, runId) : null;
  const tasks = history ? history.tasks.map((t: any) => ({ nodeId: t.nodeId, runIndex: t.runIndex, status: t.task?.status })) : [];
  const branch = ['approved', 'rejected', 'expired', 'canceled'].find((id) => history?.tasks.some((t: any) => t.nodeId === id && t.task?.status === 'success'));
  const approvalOutput = branch ? history?.tasks.find((t: any) => t.nodeId === branch)?.task?.input?.main?.[0]?.[0]?.json?.approval ?? null : null;
  return { receipt, binding, transitions, tasks, branch: branch ?? null, approvalOutput };
}
