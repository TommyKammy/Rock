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
  await db.write((q) => q(
    "update rock.quote_approval set run_id = coalesce(run_id, $2), updated_at = now() where id = $1 and tenant_id = $3 and status in ('pending_dispatch','pending')",
    [approval.id, runId, tenantId],
  ));
  return { runId };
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
