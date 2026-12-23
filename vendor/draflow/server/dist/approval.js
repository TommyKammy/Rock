// Approval bindings (ADR 0003). The host owns approval records; the ledger keeps only
// the link between a waiting run and the host's approval request.
import { createHash } from 'node:crypto';
/**
 * Version 11 (C1-07): the cancels still on their way to the host, which operators count.
 * `queryFailures` is the number of queries that failed since the host last answered one.
 */
export const approvalObservationIndex = "CREATE INDEX IF NOT EXISTS approvalCancelRequested ON approval_bindings(runId) WHERE cancelState='requested';";
// The scheduler reads the earliest confirmed requests that still lack a decision.
export const approvalQueryIndex = "CREATE INDEX IF NOT EXISTS approvalQueryDue ON approval_bindings(queryAt) WHERE createState='confirmed' AND decision IS NULL AND requestId IS NOT NULL;";
/**
 * One row per approval request, keyed by the operation, step and occurrence. A run
 * attaches to it when it waits. A decision that arrives first is held in a row with
 * no run yet. Organization is not a column: the ledger is bound to one.
 */
export const approvalSchema = `
CREATE TABLE IF NOT EXISTS approval_bindings(
  operationId TEXT NOT NULL,
  approvalStepId TEXT NOT NULL,
  occurrence INTEGER NOT NULL,
  runId TEXT REFERENCES runs(runId),
  idempotencyKey TEXT NOT NULL UNIQUE,
  policyId TEXT,
  policyRevision INTEGER,
  requestId TEXT,
  createState TEXT NOT NULL DEFAULT 'unsent',
  decision TEXT,
  cancelState TEXT,
  queryAt INTEGER,
  queryFailures INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(operationId, approvalStepId, occurrence));
CREATE INDEX IF NOT EXISTS approvalBindingRun ON approval_bindings(runId);
${approvalObservationIndex}
${approvalQueryIndex}`;
/** Most due approval queries one sweep reads and sends. */
export const APPROVAL_QUERY_BATCH = 100;
/**
 * The idempotency key of an approval request. It is fixed by the organization and the
 * request's identity, never by a retry attempt or run ID, so every attempt to create
 * the same request sends the same key.
 */
export function approvalKey(organization, request) {
    return createHash('sha256')
        .update(JSON.stringify([organization, request.operationId, request.approvalStepId, request.occurrence]))
        .digest('hex');
}
//# sourceMappingURL=approval.js.map