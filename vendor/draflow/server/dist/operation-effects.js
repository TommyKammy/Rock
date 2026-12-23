// Operation-scoped recorded effects (ADR 0004 §3). A recorded HTTP node may key an
// effect by a business operation and a workflow step instead of by its run, so every run
// that reaches the same step of the same operation shares one effect: the receiver sees
// one Idempotency-Key, and a later run takes a stored success instead of sending again.
import { createHash } from 'node:crypto';
/**
 * One row per operation-scoped effect, keyed by its derived key. `runId`, `nodeId`,
 * `visit` and `item` name the run that owns it: the one that reserved it or last took it
 * over. `state` is `unsent`, `unknown` or `success`, as for run-scoped effects, and
 * `result` outlives its run so later runs can use it. `retryRun` is the run a
 * `reconcile(retryKeyed)` allowed to send it once more with the same key.
 *
 * Each run that reaches the effect also keeps its own row in `effects`, whose
 * `operationKey` points here. That row is the run's view: it carries the run's review,
 * reconciliation and finish checks exactly as for a run-scoped effect.
 */
export const operationEffectSchema = `
CREATE TABLE IF NOT EXISTS operation_effects(
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  mode TEXT NOT NULL,
  state TEXT NOT NULL,
  result TEXT,
  runId TEXT NOT NULL REFERENCES runs(runId),
  nodeId TEXT NOT NULL,
  visit INTEGER NOT NULL,
  item INTEGER NOT NULL,
  retryRun TEXT REFERENCES runs(runId));
CREATE INDEX IF NOT EXISTS operationEffectRun ON operation_effects(runId);`;
/** Longest operation key a node may give, in UTF-16 code units. */
export const MAX_OPERATION_KEY_LENGTH = 256;
/**
 * The key of an operation-scoped effect. The workflow ID is part of it because the
 * default step, the node ID, can repeat across workflows. The revision is not, so a new
 * revision of the workflow reaches the same effect.
 */
export function operationEffectKey(organization, workflowId, operationKey, step) {
    return createHash('sha256')
        .update(JSON.stringify(['effect', organization, workflowId, operationKey, step]))
        .digest('hex');
}
/** Whether a recorded node keys its sends by an operation: its operation key is set. */
export function hasOperationKey(node) {
    const value = node.parameters.operationKey;
    return value !== undefined && value !== null && value !== '';
}
//# sourceMappingURL=operation-effects.js.map