import type { ApprovalWaitRequest } from '@draflow/human-task';
/**
 * Version 11 (C1-07): the cancels still on their way to the host, which operators count.
 * `queryFailures` is the number of queries that failed since the host last answered one.
 */
export declare const approvalObservationIndex = "CREATE INDEX IF NOT EXISTS approvalCancelRequested ON approval_bindings(runId) WHERE cancelState='requested';";
export declare const approvalQueryIndex = "CREATE INDEX IF NOT EXISTS approvalQueryDue ON approval_bindings(queryAt) WHERE createState='confirmed' AND decision IS NULL AND requestId IS NOT NULL;";
/**
 * One row per approval request, keyed by the operation, step and occurrence. A run
 * attaches to it when it waits. A decision that arrives first is held in a row with
 * no run yet. Organization is not a column: the ledger is bound to one.
 */
export declare const approvalSchema = "\nCREATE TABLE IF NOT EXISTS approval_bindings(\n  operationId TEXT NOT NULL,\n  approvalStepId TEXT NOT NULL,\n  occurrence INTEGER NOT NULL,\n  runId TEXT REFERENCES runs(runId),\n  idempotencyKey TEXT NOT NULL UNIQUE,\n  policyId TEXT,\n  policyRevision INTEGER,\n  requestId TEXT,\n  createState TEXT NOT NULL DEFAULT 'unsent',\n  decision TEXT,\n  cancelState TEXT,\n  queryAt INTEGER,\n  queryFailures INTEGER NOT NULL DEFAULT 0,\n  PRIMARY KEY(operationId, approvalStepId, occurrence));\nCREATE INDEX IF NOT EXISTS approvalBindingRun ON approval_bindings(runId);\nCREATE INDEX IF NOT EXISTS approvalCancelRequested ON approval_bindings(runId) WHERE cancelState='requested';\nCREATE INDEX IF NOT EXISTS approvalQueryDue ON approval_bindings(queryAt) WHERE createState='confirmed' AND decision IS NULL AND requestId IS NOT NULL;";
/** Most due approval queries one sweep reads and sends. */
export declare const APPROVAL_QUERY_BATCH = 100;
/**
 * The idempotency key of an approval request. It is fixed by the organization and the
 * request's identity, never by a retry attempt or run ID, so every attempt to create
 * the same request sends the same key.
 */
export declare function approvalKey(organization: string, request: Pick<ApprovalWaitRequest, 'operationId' | 'approvalStepId' | 'occurrence'>): string;
/**
 * What happened to a host decision event (ADR 0003 §6).
 * - `resumed`: the waiting run resumes into the decision's branch.
 * - `held`: no run waits on the request (`no_wait_yet`, `wait_finished`); the decision is
 *   kept, and a run that later waits on the same request resumes with it at once.
 * - `duplicate`: the binding already holds this decision.
 * - `ignored`: not used (`organization_mismatch`, `request_mismatch`, `decision_conflict`,
 *   `event_id_reused`).
 * `duplicate: true` marks a redelivered event, answered from its first record.
 */
export interface ApprovalDecisionOutcome {
    status: 'resumed' | 'held' | 'duplicate' | 'ignored';
    reason?: string;
    runId?: string;
    duplicate?: true;
}
//# sourceMappingURL=approval.d.ts.map