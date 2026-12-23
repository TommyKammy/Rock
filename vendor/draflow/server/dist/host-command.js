// Host business commands (ADR 0004 §2). The host owns business records and stores each
// command's outcome under its command ID; the ledger keeps the command a run asked for,
// its evaluated input, and the outcome once the host gives a final one.
import { createHash } from 'node:crypto';
/**
 * One row per command, keyed by its type and ID. A run attaches to it when it waits; a
 * later run of the same operation and step reaches the same row. `input` is the evaluated
 * input, so sending, looking up and resending never re-evaluate the node or read the
 * run's checkpoint. `state` is `unsent`, `sent`, `settled` or `abandoned` (a run cancel
 * stopped it before it was sent). Organization is not a column: the ledger is bound to one.
 */
export const hostCommandSchema = `
CREATE TABLE IF NOT EXISTS host_commands(
  commandType TEXT NOT NULL,
  commandId TEXT NOT NULL UNIQUE,
  operationId TEXT NOT NULL,
  step TEXT NOT NULL,
  input TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  runId TEXT REFERENCES runs(runId),
  state TEXT NOT NULL DEFAULT 'unsent',
  outcome TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  nextAt INTEGER,
  PRIMARY KEY(commandType, commandId));
CREATE INDEX IF NOT EXISTS hostCommandRun ON host_commands(runId);
CREATE INDEX IF NOT EXISTS hostCommandDue ON host_commands(nextAt) WHERE state IN ('unsent','sent');`;
/** Most due commands one sweep reads and sends. */
export const HOST_COMMAND_BATCH = 100;
/**
 * The ID of a command. It is fixed by the organization, the operation, the command type
 * and the workflow step, never by a run, a revision or the input, so every run that
 * reaches the same step of the same operation sends the same command (ADR 0004 §2).
 */
export function hostCommandId(organization, request) {
    return createHash('sha256')
        .update(JSON.stringify(['command', organization, request.operationId, request.type, request.step]))
        .digest('hex');
}
/** Fingerprint of an evaluated input, to tell a resend from a different command. */
export function hostCommandFingerprint(input) {
    return createHash('sha256').update(input).digest('hex');
}
//# sourceMappingURL=host-command.js.map