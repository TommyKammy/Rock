import type { HostCommandWaitRequest } from '@draflow/host-command';
/**
 * One row per command, keyed by its type and ID. A run attaches to it when it waits; a
 * later run of the same operation and step reaches the same row. `input` is the evaluated
 * input, so sending, looking up and resending never re-evaluate the node or read the
 * run's checkpoint. `state` is `unsent`, `sent`, `settled` or `abandoned` (a run cancel
 * stopped it before it was sent). Organization is not a column: the ledger is bound to one.
 */
export declare const hostCommandSchema = "\nCREATE TABLE IF NOT EXISTS host_commands(\n  commandType TEXT NOT NULL,\n  commandId TEXT NOT NULL UNIQUE,\n  operationId TEXT NOT NULL,\n  step TEXT NOT NULL,\n  input TEXT NOT NULL,\n  fingerprint TEXT NOT NULL,\n  runId TEXT REFERENCES runs(runId),\n  state TEXT NOT NULL DEFAULT 'unsent',\n  outcome TEXT,\n  attempts INTEGER NOT NULL DEFAULT 0,\n  nextAt INTEGER,\n  PRIMARY KEY(commandType, commandId));\nCREATE INDEX IF NOT EXISTS hostCommandRun ON host_commands(runId);\nCREATE INDEX IF NOT EXISTS hostCommandDue ON host_commands(nextAt) WHERE state IN ('unsent','sent');";
/** Most due commands one sweep reads and sends. */
export declare const HOST_COMMAND_BATCH = 100;
/**
 * The ID of a command. It is fixed by the organization, the operation, the command type
 * and the workflow step, never by a run, a revision or the input, so every run that
 * reaches the same step of the same operation sends the same command (ADR 0004 §2).
 */
export declare function hostCommandId(organization: string, request: Pick<HostCommandWaitRequest, 'operationId' | 'type' | 'step'>): string;
/** Fingerprint of an evaluated input, to tell a resend from a different command. */
export declare function hostCommandFingerprint(input: string): string;
//# sourceMappingURL=host-command.d.ts.map