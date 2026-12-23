import type { WorkflowNode } from '@draflow/core';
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
export declare const operationEffectSchema = "\nCREATE TABLE IF NOT EXISTS operation_effects(\n  key TEXT PRIMARY KEY,\n  fingerprint TEXT NOT NULL,\n  mode TEXT NOT NULL,\n  state TEXT NOT NULL,\n  result TEXT,\n  runId TEXT NOT NULL REFERENCES runs(runId),\n  nodeId TEXT NOT NULL,\n  visit INTEGER NOT NULL,\n  item INTEGER NOT NULL,\n  retryRun TEXT REFERENCES runs(runId));\nCREATE INDEX IF NOT EXISTS operationEffectRun ON operation_effects(runId);";
/** Longest operation key a node may give, in UTF-16 code units. */
export declare const MAX_OPERATION_KEY_LENGTH = 256;
/**
 * The key of an operation-scoped effect. The workflow ID is part of it because the
 * default step, the node ID, can repeat across workflows. The revision is not, so a new
 * revision of the workflow reaches the same effect.
 */
export declare function operationEffectKey(organization: string, workflowId: string, operationKey: string, step: string): string;
/** Whether a recorded node keys its sends by an operation: its operation key is set. */
export declare function hasOperationKey(node: WorkflowNode): boolean;
//# sourceMappingURL=operation-effects.d.ts.map