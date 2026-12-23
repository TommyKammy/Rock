import { businessAttemptsSchema, businessSchema, describeDelivery, } from './business.js';
import { APPROVAL_QUERY_BATCH, approvalKey, approvalSchema } from './approval.js';
import { APPROVAL_WAIT_KIND, parseApprovalWaitRequest, } from '@draflow/human-task';
import { HOST_COMMAND_WAIT_KIND, parseHostCommandWaitRequest, } from '@draflow/host-command';
import { HOST_COMMAND_BATCH, hostCommandFingerprint, hostCommandId, hostCommandSchema } from './host-command.js';
import { hasOperationKey, operationEffectKey, operationEffectSchema } from './operation-effects.js';
import { operatorSchema, sqliteReviewClock, seedReviewClock } from './operator-schema.js';
import { OperatorStore } from './operator-store.js';
import { deliverySchema, historyIndexes, inactiveRegistrationTable, ledgerTables, rememberRegistration, sqliteTriggers } from './ledger-schema.js';
import { PostgresDatabase, validateOrganization } from './postgres.js';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buildGraph, hasPath } from '@draflow/core';
import { recordedTransport, UnsentCredentialError } from './http-auth.js';
import { compensationSpec, validateCompensations } from './compensation.js';
import { retryTime, pageConfig } from './pages.js';
function historyLimit(workflowId, limit = 100) {
    if (typeof workflowId !== 'string' || !workflowId.trim())
        throw Error('Expected a workflow ID');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
        throw Error('Invalid history limit');
    return limit;
}
export class QueueFull extends Error {
    constructor() {
        super('Queue full');
    }
}
// Scheduled instants stay reserved for the lifetime of the receipt, including after reactivation.
const noExpiry = -1;
const fields = 'runId, workflowId, revision, triggerNodeId, eventKey, mode, state, acceptedAt, startedAt, stoppedAt, outcome';
export function executionTasks(runData) {
    return Object.values(runData)
        .flat()
        .sort((a, b) => a.executionIndex - b.executionIndex)
        .map((task) => ({ nodeId: task.nodeId, runIndex: task.runIndex, reused: false, task }));
}
/**
 * The ledger schema version (ADR 0004 §5). PostgreSQL keeps it in `ledger_version`;
 * SQLite keeps it in `PRAGMA user_version` from version 8 on. A ledger newer than this
 * binary is refused.
 */
export const LEDGER_VERSION = 13;
export class EventConflict extends Error {
    reason;
    constructor(reason) {
        super(reason);
        this.reason = reason;
    }
}
/** Hash the persisted JSON, ignoring object insertion order but preserving item and array order.
 * Never rewrite the payload the workflow receives. */
function eventFingerprint(payload) {
    const canonical = JSON.stringify(JSON.parse(payload), (_, value) => value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
        : value);
    return createHash('sha256').update(canonical).digest('hex');
}
/** Run states that have not ended: a run in one may still send its effects. */
const unfinishedRunStates = ['queued', 'running', 'waiting', 'review'];
/** Run states a run ends in: `interrupted` is how recovery ends a run it cannot resume. */
const endedRunStates = ['finished', 'interrupted'];
function encodeCheckpoint(state, decisionRef) {
    // Optional evidence must never push a valid production checkpoint over its limit.
    if (decisionRef) {
        const withRef = JSON.stringify({ ...state, decisionRef });
        if (Buffer.byteLength(withRef) <= 8 * 1024 * 1024)
            return withRef;
    }
    const json = JSON.stringify(state);
    if (Buffer.byteLength(json) > 8 * 1024 * 1024)
        throw new Error('Checkpoint exceeds 8 MiB');
    return json;
}
export class ExecutionLedger {
    maxDetailBytes;
    maxCallDepth;
    #db;
    shared;
    operators;
    #businessEnabled;
    #organization;
    /** How long after an approval wait starts the host queries it. Undefined: no approvals. */
    #approvalQueryMs;
    /** Whether host command nodes may wait on this ledger (ADR 0004 §2). */
    #hostCommands;
    #inTransaction = false;
    history;
    #now() {
        return this.shared?.now() ?? Date.now();
    }
    /**
     * Adds one to a running total the operator metrics read (C1-07), in the caller's
     * transaction. A ledger without an organization has no operator tables, and no total.
     */
    #count(name) {
        if (this.#organization === undefined)
            return;
        this.#prepare('INSERT INTO ledger_counters VALUES(?,1) ON CONFLICT(name) DO UPDATE SET value=ledger_counters.value+1').run(name);
    }
    constructor(path, maxDetailBytes, maxCallDepth = 8, shared, organization, approvalQueryMs, hostCommands = false) {
        this.maxDetailBytes = maxDetailBytes;
        this.maxCallDepth = maxCallDepth;
        this.#businessEnabled = Boolean(organization || shared);
        this.#organization = shared?.organization ?? organization;
        if (approvalQueryMs !== undefined && this.#organization === undefined)
            throw Error('Approval waits require an organization');
        if (hostCommands && this.#organization === undefined)
            throw Error('Host commands require an organization');
        this.#approvalQueryMs = approvalQueryMs;
        this.#hostCommands = hostCommands;
        if (organization !== undefined)
            validateOrganization(organization);
        this.#db = shared ? (this.shared = new PostgresDatabase(shared)) : new DatabaseSync(path);
        if (!shared) {
            try {
                // Keep the writer lock until close. Only the owner may recover running jobs.
                this.#db.exec(`PRAGMA locking_mode=EXCLUSIVE;
        PRAGMA foreign_keys=ON;
        PRAGMA synchronous=FULL;
        BEGIN EXCLUSIVE;`);
                const version = Number(this.#prepare('PRAGMA user_version').get()?.user_version ?? 0);
                if (version > LEDGER_VERSION)
                    throw Error('Unsupported SQLite ledger version ' + version);
                this.#db.exec(`
        ${ledgerTables}
        ${historyIndexes}
        ${sqliteTriggers}`);
                // Version 9 (ADR 0004 §3): a run's effect row may point at an operation-scoped effect.
                if (!this.#prepare("SELECT 1 FROM pragma_table_info('effects') WHERE name='operationKey'").get())
                    this.#db.exec('ALTER TABLE effects ADD COLUMN operationKey TEXT');
                // Version 10 (ADR 0004 §7): the mark markRestored leaves on runs restored from a backup.
                if (!this.#prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='restoredAt'").get())
                    this.#db.exec('ALTER TABLE runs ADD COLUMN restoredAt INTEGER');
                if (!this.#prepare("SELECT 1 FROM pragma_table_info('runs') WHERE name='decisionRef'").get())
                    this.#db.exec('ALTER TABLE runs ADD COLUMN decisionRef TEXT');
                this.#db.exec(operationEffectSchema);
                if (organization) {
                    this.#db.exec(businessSchema + businessAttemptsSchema + operatorSchema + sqliteReviewClock + seedReviewClock);
                    this.#db.exec(approvalSchema + hostCommandSchema);
                    // Version 11 (C1-07): failed approval queries, for operators.
                    if (!this.#prepare("SELECT 1 FROM pragma_table_info('approval_bindings') WHERE name='queryFailures'").get())
                        this.#db.exec('ALTER TABLE approval_bindings ADD COLUMN queryFailures INTEGER NOT NULL DEFAULT 0');
                }
                if (!this.#prepare("SELECT 1 FROM pragma_table_info('active') WHERE name='registration'").get()) {
                    this.#db.exec("ALTER TABLE active ADD COLUMN registration TEXT NOT NULL DEFAULT ''; UPDATE active SET registration=lower(hex(randomblob(16)))");
                }
                this.#db.exec(inactiveRegistrationTable + `CREATE TRIGGER IF NOT EXISTS remember_deactivation
          AFTER DELETE ON active BEGIN ${rememberRegistration} END;`);
                if (!this.#prepare("SELECT 1 FROM pragma_table_info('pageRuns') WHERE name='skipped'").get()) {
                    this.#db.exec('ALTER TABLE pageRuns ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0');
                }
                if (!this.#prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name='source'").get()) {
                    // Earlier ledgers reserved scheduled instants with noExpiry and used run mode for other deliveries.
                    this.#db.exec(`ALTER TABLE deliveries RENAME TO legacy_deliveries;
          ${deliverySchema}
          INSERT INTO deliveries(workflowId,triggerNodeId,eventKey,source,expiresAt,runId)
          SELECT d.workflowId,d.triggerNodeId,d.eventKey,
            CASE WHEN d.expiresAt=${noExpiry} THEN 'schedule' ELSE r.mode END,d.expiresAt,d.runId
          FROM legacy_deliveries d JOIN runs r USING(runId);
          DROP TABLE legacy_deliveries;`);
                }
                if (!this.#prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name='fingerprint'").get())
                    this.#db.exec('ALTER TABLE deliveries ADD COLUMN fingerprint TEXT');
                if (!this.#prepare("SELECT 1 FROM pragma_table_info('deliveries') WHERE name='operationEvent'").get())
                    this.#db.exec('ALTER TABLE deliveries ADD COLUMN operationEvent TEXT');
                this.#db.exec('CREATE UNIQUE INDEX IF NOT EXISTS operationDelivery ON deliveries(operationEvent) WHERE operationEvent IS NOT NULL');
                this.#db.exec('CREATE TABLE IF NOT EXISTS ledgerOrganization(singleton INTEGER PRIMARY KEY CHECK(singleton=1), organization TEXT NOT NULL)');
                if (organization)
                    this.#prepare('INSERT OR IGNORE INTO ledgerOrganization VALUES(1,?)').run(organization);
                const bound = this.#prepare('SELECT organization FROM ledgerOrganization').get();
                if (bound && bound.organization !== organization)
                    throw Error('SQLite ledger organization mismatch');
                this.#db.exec(`PRAGMA user_version=${LEDGER_VERSION}; COMMIT`);
            }
            catch (error) {
                this.#db.close();
                throw error;
            }
        }
        this.operators = new OperatorStore((sql) => this.#prepare(sql), (fn) => this.#transaction(fn), () => this.#now(), Boolean(this.shared));
        if (this.#organization !== undefined)
            this.#backfillApprovalTokens();
        this.history = {
            append: async (summary, detail) => this.#append(summary, detail),
            list: async (id, status) => this.#snapshot(`SELECT summary, detail IS NOT NULL AS hasDetail
        FROM history WHERE workflowId=? AND (? IS NULL OR status=?) ORDER BY startedAt DESC, rowid DESC`)
                .all(id, status ?? null, status ?? null)
                .map((row) => ({
                ...JSON.parse(String(row.summary)),
                hasDetail: Boolean(row.hasDetail),
            })),
            get: async (id, run) => {
                const row = this.#prepare('SELECT detail FROM history WHERE workflowId=? AND id=?').get(id, run);
                if (!row?.detail)
                    return null;
                const detail = JSON.parse(String(row.detail));
                const info = this.inspect(run);
                if (info.pages.length || info.calls.length)
                    detail.orchestration = info;
                return detail;
            },
            delete: async (id, run) => {
                this.#prepare('DELETE FROM history WHERE workflowId=? AND id=?').run(id, run);
            },
        };
    }
    historyPage({ workflowId, limit, status, before }) {
        const size = historyLimit(workflowId, limit);
        const values = [workflowId];
        let where = 'workflowId=?';
        if (status !== undefined) {
            if (!['success', 'error', 'canceled', 'waiting'].includes(status))
                throw Error('Invalid history status');
            where += ' AND status=?';
            values.push(status);
        }
        if (before !== undefined) {
            if (!before || !Number.isSafeInteger(before.startedAt) || typeof before.id !== 'string' || !before.id)
                throw Error('Invalid history cursor');
            where += ' AND (startedAt,id)<(?,?)';
            values.push(before.startedAt, before.id);
        }
        const rows = this.#snapshot(`SELECT summary, detail IS NOT NULL AS hasDetail FROM history WHERE ${where}
      ORDER BY startedAt DESC,id DESC LIMIT ?`).all(...values, size + 1);
        const items = rows.slice(0, size).map(row => ({
            ...JSON.parse(String(row.summary)),
            hasDetail: Boolean(row.hasDetail),
        }));
        const last = items.at(-1);
        return { items, next: rows.length > size && last ? { startedAt: last.startedAt, id: last.id } : null };
    }
    // Only browsing data expires. A worker's receipt, including the ledger completion time,
    // remains authoritative even when the engine has a different clock.
    pruneHistory({ workflowId, retentionMs, limit, apply = false }) {
        const size = historyLimit(workflowId, limit);
        if (!Number.isSafeInteger(retentionMs) || retentionMs < 1 || typeof apply !== 'boolean')
            throw Error('Invalid history retention policy');
        return this.#transaction(() => {
            const cutoff = this.#now() - retentionMs;
            const rows = this.#prepare(`SELECT r.runId FROM runs r JOIN history h ON h.workflowId=r.workflowId AND h.id=r.runId
        WHERE r.workflowId=? AND r.state='finished' AND r.stoppedAt<=?
        ORDER BY r.stoppedAt,r.runId LIMIT ?`).all(workflowId, cutoff, size + 1);
            const ids = rows.slice(0, size).map(row => String(row.runId));
            let deleted = 0;
            if (apply && ids.length) {
                const placeholders = ids.map(() => '?').join(',');
                deleted = Number(this.#prepare(`DELETE FROM history WHERE workflowId=? AND id IN (${placeholders})`).run(workflowId, ...ids).changes);
            }
            return { cutoff, ids, deleted, hasMore: rows.length > size };
        });
    }
    // Only use this for a standalone read. Decisions followed by a write stay in #transaction.
    #snapshot(sql) {
        return this.shared ? this.shared.snapshot(sql) : this.#prepare(sql);
    }
    // Node 22 types leave SELECT results unknown. Every projection here uses SQLite column names.
    #prepare(sql) {
        return this.#db.prepare(sql);
    }
    #transaction(operation) {
        if (this.shared)
            return this.shared.atomic(operation);
        if (this.#inTransaction)
            return operation();
        this.#db.exec('BEGIN IMMEDIATE');
        this.#inTransaction = true;
        try {
            const result = operation();
            this.#db.exec('COMMIT');
            return result;
        }
        catch (error) {
            // SQLite may already have rolled back a failed write or COMMIT.
            try {
                this.#db.exec('ROLLBACK');
            }
            catch {
                /* no active transaction */
            }
            throw error;
        }
        finally {
            this.#inTransaction = false;
        }
    }
    publish(workflow) {
        return this.#transaction(() => {
            this.validateTargets(workflow);
            const revision = Number(this.#prepare('SELECT COALESCE(MAX(revision),0)+1 AS next FROM publications WHERE workflowId=?').get(workflow.id).next);
            this.#prepare('INSERT INTO publications VALUES(?,?,?)').run(workflow.id, revision, JSON.stringify(workflow));
            return revision;
        });
    }
    reviewBaseline(id) {
        const row = this.#prepare(`SELECT a.revision, COALESCE(a.registration,i.registration) AS registration
      FROM (SELECT ? AS workflowId) w LEFT JOIN active a USING(workflowId)
      LEFT JOIN inactive_registrations i USING(workflowId)`).get(id);
        return { revision: row.revision === null ? null : Number(row.revision), registration: row.registration };
    }
    publication(id, revision) {
        const row = this.#prepare('SELECT document FROM publications WHERE workflowId=? AND revision=?').get(id, revision);
        if (!row)
            throw new Error(`Unknown publication ${id}@${revision}`);
        const workflow = JSON.parse(String(row.document));
        // Older publications could omit settings. Apply the same default on read
        // so pause and completion can both record history without rewriting the row.
        if (workflow.settings === undefined)
            workflow.settings = {};
        return { revision, workflow };
    }
    validateTargets(root) {
        if (root.settings?.determinism === 'strict' && root.nodes.some(n => !n.disabled && compensationSpec(n)))
            throw Error('External compensation results require a separate event in strict workflows');
        validateCompensations(root, (id, rev) => this.publication(id, rev).workflow);
        const visit = (workflow, ancestors) => {
            for (const node of workflow.nodes) {
                if (node.type === 'draflow.httpRequest' &&
                    node.parameters.allowRedrive === true &&
                    (node.typeVersion !== 2 ||
                        !['manual', 'keyed'].includes(String(node.parameters.delivery)) ||
                        !Number.isSafeInteger(node.parameters.redriveRetentionMs ?? 604800000) ||
                        Number(node.parameters.redriveRetentionMs ?? 604800000) < 1))
                    throw new Error('Redrive requires recorded HTTP v2 and positive retention');
                if (node.disabled || !['draflow.call', 'draflow.pages'].includes(node.type))
                    continue;
                if (node.type === 'draflow.pages')
                    pageConfig(node);
                const { workflowId, revision } = node.parameters;
                if (typeof workflowId !== 'string' ||
                    typeof revision !== 'number' ||
                    !Number.isSafeInteger(revision) ||
                    revision < 1)
                    throw new Error('Expected a child workflow ID and exact revision');
                if (ancestors.includes(workflowId) || ancestors.length > this.maxCallDepth)
                    throw new Error('Recursive or too deep subworkflow');
                const child = this.publication(workflowId, revision).workflow;
                if (child.nodes.some((n) => !n.disabled &&
                    (compensationSpec(n) ||
                        (n.type === 'draflow.httpRequest' && n.parameters.allowRedrive === true) ||
                        (n.type === 'draflow.pages' && pageConfig(n).recoverable))))
                    throw new Error('Recoverable steps must belong to a root workflow');
                const entries = child.nodes.filter((n) => !n.disabled && n.type === 'draflow.childInput');
                const returns = child.nodes.filter((n) => !n.disabled && n.type === 'draflow.return');
                const callers = entries[0]?.parameters.callers;
                if (entries.length !== 1 ||
                    returns.length !== 1 ||
                    !Array.isArray(callers) ||
                    !callers.includes(workflow.id))
                    throw new Error('Child requires one callable entry, caller permission and one return');
                if (child.connections.some((c) => c.from.node === returns[0].id))
                    throw new Error('Return must be terminal');
                if (!hasPath(buildGraph(child), entries[0].id, returns[0].id))
                    throw new Error('Return must be reachable from the callable entry');
                if (node.type === 'draflow.pages' && pageConfig(node).recoverable) {
                    const write = child.nodes.find((n) => n.type === 'draflow.httpRequest' && n.typeVersion === 2);
                    if (node.parameters.syncScope &&
                        write?.parameters.delivery === 'keyed' &&
                        node.parameters.keyLifetimeMs === undefined)
                        throw new Error('Configure the receiver key lifetime for incremental keyed delivery');
                    const connected = (a, b) => child.connections.some((e) => e.from.node === a &&
                        e.to.node === b &&
                        e.from.port === 'main' &&
                        e.to.port === 'main' &&
                        e.from.index === 0 &&
                        e.to.index === 0);
                    if (!write ||
                        write.disabled ||
                        !['manual', 'keyed'].includes(String(write.parameters.delivery)) ||
                        Object.keys(child.pinData ?? {}).length > 0 ||
                        child.nodes.length !== 3 ||
                        child.connections.length !== 2 ||
                        !connected(entries[0].id, write.id) ||
                        !connected(write.id, returns[0].id) ||
                        child.nodes.some((n) => n.settings?.onError && n.settings.onError !== 'stop') ||
                        (node.settings?.onError && node.settings.onError !== 'stop') ||
                        workflow.connections.some((e) => e.from.node === node.id) ||
                        workflow.nodes.filter((n) => n.type === 'draflow.pages').length !== 1)
                        throw new Error('Recoverable pages require a terminal pages node and a direct recorded HTTP child');
                }
                visit(child, [...ancestors, workflowId]);
            }
        };
        visit(root, [root.id]);
    }
    relations(id) {
        return this.#prepare(`SELECT c.*,p.revision AS parentRevision,k.revision AS childRevision,k.state AS childState
      FROM calls c JOIN runs p ON p.runId=c.parent JOIN runs k ON k.runId=c.child
      WHERE c.parent=? OR c.child=? ORDER BY c.rowid`).all(id, id);
    }
    /**
     * Admits a child run for `parent`. The child inherits the parent's restore mark (ADR
     * 0004 §7): a restored parent may already have run a child after the backup, whose
     * effects the restored ledger no longer knows.
     */
    #admitChild(id, revision, payload, parent) {
        const entry = this.publication(id, revision).workflow.nodes.find((n) => !n.disabled && n.type === 'draflow.childInput');
        const child = randomUUID();
        this.#prepare(`INSERT INTO runs(runId,workflowId,revision,triggerNodeId,mode,payload,state,acceptedAt,restoredAt)
      VALUES(?,?,?,?,'subworkflow',?,'queued',?,(SELECT restoredAt FROM runs WHERE runId=?))`).run(child, id, revision, entry.id, payload, this.#now(), parent);
        return child;
    }
    #spawn(parent, node, visit, batch, items) {
        const id = String(node.parameters.workflowId);
        const revision = Number(node.parameters.revision);
        const child = this.#admitChild(id, revision, JSON.stringify(items), parent.runId);
        if (node.type === 'draflow.pages' && pageConfig(node).scope) {
            const scope = this.syncScope(parent.runId);
            const insert = this.#prepare('INSERT INTO syncWork VALUES(?,?,?,?,?,?,NULL)');
            items.forEach(({ json }, i) => insert.run(child, i, String(scope.scope), String(json.id), Number(json.version), pageConfig(node).keyLifetimeMs));
        }
        this.#prepare('INSERT INTO calls VALUES(?,?,?,?,?)').run(child, parent.runId, node.id, visit, batch);
        this.#prepare("UPDATE runs SET state='waiting' WHERE runId=?").run(parent.runId);
        this.#recordPause(parent.runId);
        return child;
    }
    pendingMode(id) {
        return this.#prepare('SELECT mode FROM continuations WHERE runId=? AND response IS NULL').get(id)?.mode;
    }
    dispatchChild(parent, node) {
        const entry = this.continuation(parent.runId).checkpoint.stack[0];
        this.#transaction(() => {
            if (this.shared && this.canceled(parent.runId))
                return this.#yieldPage(parent.runId);
            this.#spawn(parent, node, entry.runIndex, 0, entry.input.main?.[0] ?? []);
        });
    }
    #yieldPage(id) {
        this.#prepare("UPDATE runs SET state='queued' WHERE runId=?").run(id);
        this.#prepare('INSERT OR REPLACE INTO readyAfter SELECT ?,MAX(rowid) FROM runs').run(id);
    }
    canceled(id) {
        return !!this.#prepare('SELECT 1 FROM canceledRuns WHERE runId=?').get(id);
    }
    cancelTree(id) {
        return this.#transaction(() => {
            const receipt = this.get(id);
            if (!receipt || ['finished', 'interrupted'].includes(receipt.state) || this.canceled(id))
                return [];
            const rows = this.#prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL
        SELECT c.child FROM calls c JOIN tree ON c.parent=tree.id)
        SELECT runId,state FROM runs JOIN tree ON runs.runId=tree.id WHERE state NOT IN ('finished','interrupted')`).all(id);
            for (const row of rows) {
                const run = String(row.runId);
                this.#prepare('INSERT OR IGNORE INTO canceledRuns VALUES(?)').run(run);
                // A run waiting on an approval keeps the cancel intent with its binding, so the
                // host's request is canceled too, even after a stop (ADR 0003 §7).
                // A run past a decision may still be on its way to the command that closes the
                // operation, and that command is abandoned below; the cancel lets the host close the
                // operation for the decision instead (ADR 0004 §4). The host keeps the decision.
                if (this.#organization !== undefined)
                    this.#prepare(`UPDATE approval_bindings SET cancelState='requested' WHERE runId=? AND cancelState IS NULL
            AND (decision IS NOT NULL OR idempotencyKey IN
              (SELECT token FROM continuations WHERE runId=? AND mode='host' AND response IS NULL))`).run(run, run);
                // A command the run waits on that has not gone out is never sent. One already sent
                // cannot be recalled: the sweep keeps settling it (ADR 0004 §4).
                // Whether this process runs commands does not matter: an intake host without a
                // commands port cancels for the workers that have one.
                if (this.#organization !== undefined)
                    this.#prepare(`UPDATE host_commands SET state='abandoned',nextAt=NULL WHERE runId=? AND state='unsent'
            AND commandId IN (SELECT token FROM continuations WHERE runId=? AND mode='host' AND response IS NULL)`).run(run, run);
                this.#prepare('DELETE FROM syncQueue WHERE runId=?').run(run);
                this.#prepare('UPDATE pageRuns SET retryAt=NULL WHERE runId=?').run(run);
                this.#prepare("INSERT INTO transitions VALUES(?, '', ?, 'cancelRequested')").run(run, this.#now());
                if (row.state === 'waiting' || (row.state === 'review' && this.businessStarted(run)))
                    this.#prepare("UPDATE runs SET state='queued' WHERE runId=?").run(run);
            }
            return rows.map((row) => String(row.runId));
        });
    }
    finishCanceled(r) {
        // A queued keyed retry still owns an unknown effect. Cancellation suppresses the resend.
        if (this.endJournal(r.runId) === 'review')
            return;
        const { workflow } = this.publication(r.workflowId, r.revision);
        const saved = this.continuation(r.runId)?.checkpoint;
        const tasks = saved ? executionTasks(saved.runData) : [];
        this.finish(r, {
            id: r.runId,
            workflowId: r.workflowId,
            workflowName: workflow.name,
            mode: r.mode,
            startedAt: r.startedAt,
            stoppedAt: this.#now(),
            status: 'canceled',
            executed: tasks.length,
            reused: 0,
        }, { workflow, tasks });
    }
    throttle(id, node, visit, status, header, now) {
        const state = this.pageState(id, node.id, visit);
        const config = pageConfig(node);
        const attempt = Number(state.attempts) + 1;
        const due = retryTime(header, now, attempt);
        if (attempt >= config.maxAttempts || due >= Number(state.created) + config.deadlineMs)
            return this.pageFailure(id, node.id, visit, 'HTTP ' + status + ' retry budget exhausted');
        this.waitForPage(id, node.id, visit, attempt, due);
    }
    waitForPage(id, nodeId, visit, attempt, due) {
        this.#transaction(() => {
            if (this.shared && this.canceled(id))
                return this.#yieldPage(id);
            this.#prepare('UPDATE pageRuns SET attempts=?,retryAt=? WHERE runId=? AND node=? AND visit=?').run(attempt, due, id, nodeId, visit);
            this.#prepare("UPDATE runs SET state='waiting' WHERE runId=?").run(id);
            this.#recordPause(id);
        });
    }
    wakeRetries(now) {
        if (this.shared)
            return this.shared.atomic(() => this.#wakeRetries(now));
        return this.#wakeRetries(now);
    }
    #wakeRetries(now) {
        const due = this.#prepare('SELECT runId FROM pageRuns WHERE retryAt<=?').all(now);
        if (due.length)
            this.#transaction(() => {
                for (const row of due) {
                    const id = String(row.runId);
                    this.#prepare('UPDATE pageRuns SET retryAt=NULL WHERE runId=?').run(id);
                    this.#yieldPage(id);
                }
            });
        return due.length;
    }
    syncScope(owner) {
        return this.#prepare('SELECT scope,token FROM syncScopes WHERE owner=?').get(owner);
    }
    #nextSync(key) {
        const next = this.#prepare('SELECT runId FROM syncQueue WHERE scope=? ORDER BY rowid LIMIT 1').get(key);
        if (!next)
            return;
        this.#prepare('DELETE FROM syncQueue WHERE runId=?').run(String(next.runId));
        this.#prepare('UPDATE syncScopes SET owner=? WHERE scope=?').run(String(next.runId), key);
        this.#yieldPage(String(next.runId));
    }
    resetSync(workflow, node, name) {
        const key = JSON.stringify([workflow, node, name]);
        return this.#transaction(() => {
            const row = this.#prepare('SELECT owner FROM syncScopes WHERE scope=?').get(key);
            if (!row)
                throw new Error('Unknown sync scope');
            if (row.owner) {
                const state = this.get(String(row.owner))?.state;
                if ((state !== 'finished' && state !== 'interrupted') ||
                    this.inspect(String(row.owner)).uncertain.length)
                    throw new Error('Sync is active or requires reconciliation');
                if (this.#prepare(`SELECT 1 FROM calls JOIN runs ON child=runId
          WHERE parent=? AND state NOT IN ('finished','interrupted')`).get(row.owner))
                    throw new Error('Child is still active');
            }
            if (row.owner) {
                this.#prepare('DELETE FROM syncWork WHERE child IN (SELECT child FROM calls WHERE parent=?)').run(row.owner);
                this.#prepare('UPDATE recoveryPoints SET data=NULL WHERE runId=?').run(row.owner);
            }
            this.#prepare('UPDATE syncScopes SET owner=NULL,candidate=NULL,token=NULL WHERE scope=?').run(key);
            this.#nextSync(key);
            return true;
        });
    }
    pageState(id, node, visit) {
        return this.#prepare('SELECT * FROM pageRuns WHERE runId=? AND node=? AND visit=?').get(id, node, visit);
    }
    #canRetryUnsent(id, nodeId) {
        const receipt = this.get(id);
        if (receipt.mode === 'subworkflow')
            return Boolean(this.#recoverableParent(id) || this.#prepare('SELECT 1 FROM compensationSteps WHERE child=?').get(id));
        return this.publication(receipt.workflowId, receipt.revision).workflow.nodes.some((n) => n.id === nodeId && (n.parameters.allowRedrive === true || Boolean(n.parameters.compensation)));
    }
    #recoverableParent(child) {
        const link = this.#prepare('SELECT parent,node,visit FROM calls WHERE child=?').get(child);
        if (!link)
            return;
        const parent = this.get(String(link.parent));
        const node = this.publication(parent.workflowId, parent.revision).workflow.nodes.find((n) => n.id === link.node);
        if (node.type === 'draflow.pages' && pageConfig(node).recoverable)
            return { parent, node, visit: Number(link.visit) };
    }
    // Called inside the failure transaction, before either receipt releases its recovery data.
    #archivePage(parent, node, visit, reason, child) {
        if (parent.mode === 'subworkflow' || this.canceled(parent.runId) || !pageConfig(node).recoverable)
            return;
        const id = parent.runId;
        const config = pageConfig(node);
        this.#purgeRecovery();
        const snapshot = {
            point: this.#prepare('SELECT checkpoint FROM continuations WHERE runId=?').get(id)?.checkpoint,
            page: this.pageState(id, node.id, visit),
            cursors: this.#prepare('SELECT digest FROM seenCursors WHERE runId=? AND node=? AND visit=?').all(id, node.id, visit),
            wave: this.#prepare('SELECT * FROM parallelWork WHERE parent=? ORDER BY start').all(id),
            payload: child && this.#prepare('SELECT payload FROM runs WHERE runId=?').get(child.runId)?.payload,
            effects: child &&
                this.#prepare("SELECT key,result FROM effects WHERE runId=? AND state='success'").all(child.runId),
        };
        this.#prepare('INSERT INTO recoveryPoints VALUES(?,?,?,?,?,?,?,?,NULL,NULL,NULL)').run(randomUUID(), id, node.id, visit, child?.runId ?? null, reason, this.#now() + config.retention, JSON.stringify(snapshot));
    }
    #archiveHttp(receipt, detail) {
        if (receipt.mode === 'subworkflow' || this.canceled(receipt.runId))
            return;
        const failed = detail.tasks.at(-1);
        if (failed?.task?.status !== 'error')
            return;
        const node = detail.workflow.nodes.find((n) => n.id === failed.nodeId);
        if (node?.type !== 'draflow.httpRequest' || node.parameters.allowRedrive !== true)
            return;
        const point = this.#prepare("SELECT checkpoint FROM continuations WHERE runId=? AND mode='effect'").get(receipt.runId);
        if (!point)
            return;
        const entry = JSON.parse(String(point.checkpoint)).stack[0];
        if (entry.nodeId !== node.id || entry.runIndex !== failed.task.runIndex)
            return;
        this.#purgeRecovery();
        const effects = this.#prepare("SELECT key,result FROM effects WHERE runId=? AND nodeId=? AND visit=? AND state='success'").all(receipt.runId, node.id, entry.runIndex);
        this.#prepare('INSERT INTO recoveryPoints VALUES(?,?,?,?,NULL,?,?,?,NULL,NULL,NULL)').run(randomUUID(), receipt.runId, node.id, entry.runIndex, detail.error?.message ?? 'Recorded HTTP failed', this.#now() + Number(node.parameters.redriveRetentionMs ?? 604800000), JSON.stringify({ point: point.checkpoint, effects }));
    }
    recoveryInfo(id) {
        this.#purgeRecovery();
        return this.#prepare(`SELECT runId,failure,node,visit,child,reason,expires,attempt,accepted,outcome,
      data IS NOT NULL AS retained FROM recoveryPoints WHERE runId=? OR attempt=? ORDER BY rowid`).all(id, id);
    }
    #purgeRecovery() {
        const cutoff = this.#now();
        this.#prepare('UPDATE recoveryPoints SET data=NULL WHERE data IS NOT NULL AND expires<=?').run(cutoff);
    }
    redrive(id, failure, now) {
        this.#purgeRecovery();
        return this.#transaction(() => {
            const point = this.#prepare('SELECT * FROM recoveryPoints WHERE runId=? AND failure=?').get(id, failure);
            if (!point) {
                if (this.canceled(id))
                    throw new Error('Canceled run cannot be redriven');
                if (this.inspect(id).uncertain.length)
                    throw new Error('Reconcile uncertain sends before redrive');
                throw new Error('No safe redrive point for this failure');
            }
            if (point.attempt)
                return String(point.attempt);
            const r = this.get(id);
            if (this.#prepare('SELECT 1 FROM compensations WHERE root=?').get(id))
                throw new Error('Compensation has started');
            if (!point.data)
                throw new Error('Redrive data expired or invalidated');
            if (r.state !== 'finished' || r.outcome !== 'error' || this.canceled(id))
                throw new Error('Only an uncanceled, failed run can be redriven');
            const node = this.publication(r.workflowId, r.revision).workflow.nodes.find((n) => n.id === point.node);
            if (node.type === 'draflow.pages' && pageConfig(node).scope && !this.syncScope(id))
                throw new Error('Sync scope was reset');
            const saved = JSON.parse(String(point.data));
            const child = point.child;
            if (node.type === 'draflow.pages') {
                this.#prepare(`UPDATE pageRuns SET error=NULL,attempts=0,created=?,retryAt=NULL,cursor=?,next=?,rows=?
        WHERE runId=? AND node=? AND visit=?`).run(now, saved.page.cursor, saved.page.next, saved.page.rows, id, node.id, Number(point.visit));
                const seen = this.#prepare('INSERT OR IGNORE INTO seenCursors VALUES(?,?,?,?)');
                for (const row of saved.cursors)
                    seen.run(id, node.id, Number(point.visit), row.digest);
            }
            const mode = node.type === 'draflow.pages' ? 'pages' : 'effect';
            this.#prepare("INSERT INTO continuations VALUES(?,?,'',?,0,NULL)").run(id, saved.point, mode);
            const reopen = this.#prepare('UPDATE runs SET state=?,payload=?,startedAt=NULL,stoppedAt=NULL,outcome=NULL WHERE runId=?');
            const wave = saved.wave ?? [];
            reopen.run(child || wave.length ? 'waiting' : 'queued', '[]', id);
            for (const part of wave) {
                const failed = part.status === 'failed';
                this.#prepare('INSERT INTO parallelWork VALUES(?,?,?,?,?,?,NULL,NULL)').run(part.child, id, part.start, part.length, part.baseTotal, failed ? 'pending' : 'success');
                if (failed) {
                    const retry = JSON.parse(part.retryData);
                    for (const e of retry.effects)
                        this.#prepare('UPDATE effects SET result=? WHERE key=?').run(e.result, e.key);
                    reopen.run('queued', retry.payload, part.child);
                }
            }
            for (const effect of saved.effects ?? [])
                this.#prepare('UPDATE effects SET result=? WHERE key=?').run(effect.result, effect.key);
            if (child) {
                // Re-enter only the validated input -> recorded HTTP -> return child. Keep its operation keys.
                reopen.run('queued', saved.payload, child);
            }
            const attempt = randomUUID();
            this.#prepare('UPDATE recoveryPoints SET data=NULL,attempt=?,accepted=? WHERE failure=?').run(attempt, this.#now(), failure);
            this.#prepare("INSERT INTO transitions VALUES(?,?,?,'redrive')").run(id, node.id, this.#now());
            return attempt;
        });
    }
    pageFailure(id, node, visit, error) {
        this.#transaction(() => {
            const parent = this.get(id);
            const target = this.publication(parent.workflowId, parent.revision).workflow.nodes.find((n) => n.id === node);
            if (pageConfig(target).scope && error === 'HTTP 410')
                error = 'HTTP 410: sync token expired; resetSync required';
            else
                this.#archivePage(parent, target, visit, error);
            this.#prepare('UPDATE pageRuns SET error=?,cursor=NULL,next=NULL,rows=NULL,retryAt=NULL WHERE runId=? AND node=? AND visit=?').run(error, id, node, visit);
            this.#resume(id, { reason: 'result', data: {}, failure: error });
        });
    }
    savePage(parent, node, visit, page) {
        const id = parent.runId, config = pageConfig(node);
        const state = this.pageState(id, node.id, visit);
        if (Number(state.items) + Number(state.skipped) + page.rows.length > config.maxItems ||
            Number(state.bytes) + page.bytes > config.maxBytes)
            return this.pageFailure(id, node.id, visit, 'Page item or byte limit exceeded');
        if (page.next !== null &&
            this.#prepare('SELECT 1 FROM seenCursors WHERE runId=? AND node=? AND visit=? AND digest=?').get(id, node.id, visit, createHash('sha256').update(page.next).digest('hex')))
            return this.pageFailure(id, node.id, visit, 'Repeated page cursor');
        const scope = config.scope ? this.syncScope(id) : undefined;
        let rows = page.rows;
        if (scope) {
            const versions = new Map();
            const last = this.#prepare('SELECT version FROM syncVersions WHERE scope=? AND entity=?');
            rows = rows.filter((row) => {
                const entity = String(row.id);
                const previous = versions.get(entity) ?? Number(last.get(String(scope.scope), entity)?.version ?? -1);
                if (Number(row.version) <= previous)
                    return false;
                versions.set(entity, Number(row.version));
                return true;
            });
        }
        if (config.sumField &&
            !Number.isFinite(rows.reduce((sum, row) => sum + Number(row[config.sumField]), Number(state.total))))
            return this.pageFailure(id, node.id, visit, 'Page total exceeds numeric range');
        this.#transaction(() => {
            if (scope)
                this.#prepare('UPDATE syncScopes SET candidate=? WHERE owner=?').run(page.token, id);
            if (page.next !== null) {
                const digest = createHash('sha256').update(page.next).digest('hex');
                this.#prepare('INSERT INTO seenCursors VALUES(?,?,?,?)').run(id, node.id, visit, digest);
            }
            this.#prepare('UPDATE pageRuns SET rows=?,next=?,offset=0,bytes=bytes+?,skipped=skipped+?,attempts=0,retryAt=NULL WHERE runId=? AND node=? AND visit=?').run(JSON.stringify(rows), page.next, page.bytes, page.rows.length - rows.length, id, node.id, visit);
        });
    }
    batch(parent, node, visit) {
        const state = this.pageState(parent.runId, node.id, visit);
        const rows = JSON.parse(String(state.rows));
        const offset = Number(state.offset);
        this.#transaction(() => {
            if (this.shared && this.canceled(parent.runId))
                return this.#yieldPage(parent.runId);
            if (offset === rows.length)
                this.#advancePage(parent.runId, node, visit);
            else if (pageConfig(node).concurrency > 1) {
                const { concurrency, batchSize, orderKey } = pageConfig(node);
                const keys = new Set();
                for (let i = 0; i < concurrency && offset + i * batchSize < rows.length; i++) {
                    const start = offset + i * batchSize;
                    const slice = rows.slice(start, start + batchSize);
                    if (orderKey && slice.some((row) => keys.has(row[orderKey])))
                        break;
                    if (orderKey)
                        for (const row of slice)
                            keys.add(row[orderKey]);
                    const child = this.#spawn(parent, node, visit, Number(state.batches) + i, slice.map((json) => ({ json })));
                    this.#prepare("INSERT INTO parallelWork VALUES(?,?,?,?,?,'pending',NULL,NULL)").run(child, parent.runId, start, slice.length, Number(state.total));
                }
            }
            else
                this.#spawn(parent, node, visit, Number(state.batches), rows.slice(offset, offset + pageConfig(node).batchSize).map((json) => ({ json })));
        });
    }
    #advancePage(id, node, visit) {
        this.#prepare(`UPDATE pageRuns SET pages=pages+1,cursor=next,next=NULL,rows=NULL,offset=0
      WHERE runId=? AND node=? AND visit=?`).run(id, node.id, visit);
        const s = this.pageState(id, node.id, visit);
        if (this.canceled(id))
            return;
        if (s.cursor === null && node.parameters.syncScope) {
            const scope = this.syncScope(id);
            this.#prepare('UPDATE syncScopes SET token=candidate,candidate=NULL,owner=NULL WHERE owner=?').run(id);
            this.#nextSync(String(scope.scope));
        }
        if (s.cursor === null)
            this.#resume(id, {
                reason: 'result',
                data: {},
                items: [
                    {
                        json: {
                            pages: Number(s.pages),
                            batches: Number(s.batches),
                            items: Number(s.items),
                            total: Number(s.total),
                        },
                    },
                ],
            });
        else
            this.#yieldPage(id);
    }
    #batchDone(id, node, visit, response) {
        if (response.failure) {
            this.#prepare('UPDATE pageRuns SET error=?,rows=NULL,next=NULL,cursor=NULL WHERE runId=? AND node=? AND visit=?').run(response.failure, id, node.id, visit);
            this.#resume(id, response);
            return;
        }
        const state = this.pageState(id, node.id, visit);
        const rows = JSON.parse(String(state.rows));
        const { batchSize, sumField } = pageConfig(node);
        const offset = Number(state.offset);
        const batch = rows.slice(offset, offset + batchSize);
        const prior = Number(state.total);
        const total = sumField ? batch.reduce((sum, row) => sum + Number(row[sumField]), prior) : prior;
        this.#prepare('UPDATE pageRuns SET offset=offset+?,items=items+?,batches=batches+1,total=? WHERE runId=? AND node=? AND visit=?').run(batch.length, batch.length, total, id, node.id, visit);
        if (offset + batch.length === rows.length)
            this.#advancePage(id, node, visit);
        else if (!this.canceled(id))
            this.#yieldPage(id);
    }
    inspect(id) {
        const uncertain = this.#prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT c.child
      FROM calls c JOIN tree t ON c.parent=t.id) SELECT e.runId,e.nodeId,e.visit,e.item,e.key
      FROM effects e JOIN tree t ON e.runId=t.id WHERE e.state='unknown'`).all(id);
        const waiting = this.#prepare('SELECT s.owner FROM syncQueue q JOIN syncScopes s ON s.scope=q.scope WHERE q.runId=?').get(id);
        return {
            pages: this.progress(id),
            calls: this.relations(id),
            uncertain,
            canceled: this.canceled(id),
            ...(waiting && { waitingForSyncRun: waiting.owner }),
        };
    }
    progress(id) {
        return this.#prepare(`SELECT node,visit,pages,batches,items,total,bytes,offset,error,retryAt,attempts
      FROM pageRuns WHERE runId=? ORDER BY rowid`).all(id);
    }
    #resume(id, response) {
        this.#prepare("UPDATE continuations SET mode='dispatch',response=? WHERE runId=?").run(JSON.stringify(response), id);
        this.#prepare("UPDATE runs SET state='queued' WHERE runId=?").run(id);
    }
    #eligibleRun(lane, live) {
        if (!this.#businessEnabled)
            return '';
        const kind = lane === 'all'
            ? ''
            : `AND ${lane === 'ordinary' ? 'NOT ' : ''}EXISTS(SELECT 1 FROM business_receipts b WHERE b.run=r.runId)`;
        return live || lane === 'ordinary'
            ? kind
            : kind + ' AND NOT EXISTS(SELECT 1 FROM business_attempts a WHERE a.run=r.runId)';
    }
    requiredPublications(lane, live) {
        return this.#prepare(`${lane === 'business' ? '' : 'SELECT workflowId, revision FROM active UNION'}
       SELECT DISTINCT r.workflowId, r.revision FROM runs r
       WHERE r.state IN ('queued','waiting','review') ${this.#eligibleRun(lane, live)}`).all();
    }
    activate(id, revision, routes, schedules, prepareTimer) {
        return this.#transaction(() => {
            if (this.#prepare('SELECT 1 FROM webhookTestDocuments WHERE workflowId=?').get(id))
                throw new Error('Cannot activate a test snapshot');
            if (this.#prepare('SELECT revision FROM active WHERE workflowId=?').get(id)?.revision === revision)
                return false;
            this.#prepare('DELETE FROM webhookRoutes WHERE workflowId=?').run(id);
            this.#prepare('INSERT INTO active(workflowId,revision,registration) VALUES(?,?,?) ON CONFLICT(workflowId) DO UPDATE SET revision=excluded.revision,registration=excluded.registration').run(id, revision, randomUUID());
            this.#prepare('DELETE FROM schedules WHERE workflowId=?').run(id);
            for (const schedule of schedules) {
                this.#prepare('INSERT INTO schedules VALUES(?,?,?,?)').run(id, schedule.triggerNodeId, JSON.stringify(schedule.spec), schedule.nextAt);
            }
            for (const route of routes) {
                if (this.#prepare('SELECT 1 FROM webhookRoutes WHERE path=?').get(route.path)) {
                    throw new Error('Webhook route already registered: ' + route.path);
                }
                this.#prepare('INSERT INTO webhookRoutes VALUES(?,?,?)').run(route.path, id, route.triggerNodeId);
            }
            prepareTimer();
            return true;
        });
    }
    nextScheduleTime() {
        const value = this.#prepare(`SELECT MIN(t) AS time FROM (
      SELECT MIN(nextAt) t FROM schedules UNION ALL
      SELECT MIN(retryAt) FROM pageRuns UNION ALL
      SELECT MIN(dueAt) FROM continuations WHERE mode IN ('event','time') AND response IS NULL) AS times`).get().time;
        return value === null ? undefined : Number(value);
    }
    dueSchedules(now) {
        return this.#prepare('SELECT * FROM schedules WHERE nextAt<=? ORDER BY nextAt,workflowId,triggerNodeId')
            .all(now)
            .map((row) => ({
            workflowId: String(row.workflowId),
            triggerNodeId: String(row.triggerNodeId),
            spec: JSON.parse(String(row.spec)),
            nextAt: Number(row.nextAt),
        }));
    }
    acceptSchedule(id, trigger, scheduledAt, nextAt, capacity, expected) {
        if (this.shared && expected !== undefined)
            return this.shared.atomic(() => {
                if (this.#prepare('SELECT 1 FROM schedules WHERE workflowId=? AND triggerNodeId=? AND nextAt=? AND spec=?').get(id, trigger, expected.nextAt, JSON.stringify(expected.spec)) === undefined)
                    return;
                return this.acceptSchedule(id, trigger, scheduledAt, nextAt, capacity);
            });
        const stamp = new Date(scheduledAt).toISOString();
        return this.accept(id, trigger, { key: stamp, items: [{ json: { scheduledAt: stamp } }] }, capacity, null, () => {
            // Moving the cursor and admitting its work either both commit or both roll back.
            this.#prepare('UPDATE schedules SET nextAt=? WHERE workflowId=? AND triggerNodeId=?').run(nextAt, id, trigger);
        });
    }
    registerTestWebhook(path, workflow, triggerNodeId, expiresAt) {
        this.#transaction(() => {
            this.validateTargets(workflow);
            this.#prepare('DELETE FROM testWebhooks WHERE expiresAt<=?').run(this.#now());
            this.#prepare('INSERT INTO testWebhooks VALUES(?,?,1,?,?,?)').run(path, workflow.id, triggerNodeId, expiresAt, JSON.stringify(workflow));
        });
    }
    webhook(path) {
        const row = this.#prepare(`SELECT workflowId,revision,triggerNodeId,registration FROM webhookRoutes JOIN active USING(workflowId) WHERE path=?
      UNION ALL SELECT workflowId,revision,triggerNodeId,workflowId FROM testWebhooks WHERE path=? AND expiresAt>?`).get(path, path, this.#now());
        return (row && {
            registration: String(row.registration),
            workflowId: String(row.workflowId),
            revision: Number(row.revision),
            triggerNodeId: String(row.triggerNodeId),
        });
    }
    deactivate(id, prepareTimer) {
        return this.#transaction(() => {
            const deleted = this.#prepare('DELETE FROM active WHERE workflowId=?').run(id);
            if (!deleted.changes)
                return false;
            prepareTimer();
            return true;
        });
    }
    businessStarted(run) {
        return (this.#businessEnabled &&
            !!this.#prepare(`SELECT 1 FROM business_attempts a WHERE a.run=? AND (a.attempts>0 OR EXISTS(
          SELECT 1 FROM transitions t WHERE t.runId=a.run AND t.reason IN ('reconciled:notApplied','reconciled:retryKeyed')))`).get(run));
    }
    nextBusinessAttempt(run) {
        return this.#transaction(() => {
            this.#prepare('INSERT INTO business_attempts VALUES(?,1) ON CONFLICT(run) DO UPDATE SET attempts=business_attempts.attempts+1').run(run);
            return Number(this.#prepare('SELECT attempts FROM business_attempts WHERE run=?').get(run).attempts);
        });
    }
    pauseBusiness(run) {
        this.#transaction(() => {
            this.#prepare("UPDATE runs SET state='review' WHERE runId=?").run(run);
            this.#recordPause(run);
        });
    }
    isBusinessRun(id) {
        return !!this.#prepare('SELECT 1 FROM business_receipts WHERE run=?').get(id);
    }
    acceptBusiness(d, capacity, publish) {
        const descriptor = describeDelivery(d);
        return this.#transaction(() => {
            const prior = this.#prepare('SELECT fingerprint,run FROM business_receipts WHERE delivery=?').get(descriptor.key);
            if (prior) {
                if (prior.fingerprint !== descriptor.fingerprint)
                    throw Error('Business delivery conflict');
                this.#count('duplicate:businessDelivery');
                return String(prior.run);
            }
            const stored = this.#prepare('SELECT revision FROM business_publications WHERE workflow=?').get(descriptor.workflow);
            const revision = stored ? Number(stored.revision) : publish(descriptor.document);
            if (!stored)
                this.#prepare('INSERT INTO business_publications VALUES(?,?)').run(descriptor.workflow, revision);
            const apply = d.proposal.definition?.apply === true;
            const run = this.accept(descriptor.workflow, 'event', {
                items: [
                    {
                        json: {
                            apply,
                            organization: d.organization,
                            event: d.event,
                            rule: d.rule,
                            project: d.project,
                            revision: d.revision,
                        },
                    },
                ],
            }, capacity, 0, () => { }, revision);
            if (apply)
                this.#prepare('INSERT INTO business_attempts VALUES(?,0)').run(run);
            this.#prepare('INSERT INTO business_receipts VALUES(?,?,?)').run(descriptor.key, descriptor.fingerprint, run);
            return run;
        });
    }
    accept(id, trigger, event, capacity, 
    /**
     * How long the event key finds its run after it finishes, in milliseconds. `null` is a
     * scheduled instant and `'forever'` a key that never expires; both are kept for good.
     */
    ttl, validate, pinnedRevision, operation = false) {
        const result = this.#transaction(() => {
            const conflict = (reason) => {
                this.#count('conflict:delivery');
                return new EventConflict(reason);
            };
            // An operation event belongs to this organization even if the route changes.
            // Check inside the same admission lock as the queue insert and its receipt.
            // Materialize JSON once, only for a new run or a content comparison.
            let encoded;
            const payload = () => encoded ??= JSON.stringify(event.items);
            if (operation) {
                if (ttl !== 'forever' || !event.key)
                    throw Error('Expected a permanent operation event key');
                const prior = this.#prepare('SELECT runId,fingerprint FROM deliveries WHERE operationEvent=?').get(event.key);
                if (prior) {
                    if (prior.fingerprint !== eventFingerprint(payload()))
                        return conflict('event_id_reused');
                    this.#count('duplicate:delivery');
                    return String(prior.runId);
                }
            }
            const selected = pinnedRevision ?? this.#prepare('SELECT revision FROM active WHERE workflowId=?').get(id)?.revision;
            if (selected == null)
                throw new Error(`Inactive workflow: ${id}`);
            const revision = Number(selected);
            const verify = validate(revision) === true || operation;
            const source = ttl === null ? 'schedule' : event.mode === 'webhook' ? 'webhook' : 'trigger';
            // Use one ledger timestamp for expiry and admission. A duplicate succeeds
            // even at capacity and need not scan the queue. A null key never matches.
            const admission = this.#prepare(`WITH tick AS MATERIALIZED (SELECT ${this.shared?.clockSql ?? '?'} AS stamp),
         candidate AS MATERIALIZED (
           SELECT stamp, matching.runId AS existing, matching.fingerprint FROM tick
           LEFT JOIN (SELECT d.runId,d.fingerprint,d.expiresAt,runs.state FROM deliveries d JOIN runs USING(runId)
             WHERE d.workflowId=? AND d.triggerNodeId=? AND d.eventKey=? AND d.source=?) matching
           ON matching.expiresAt=? OR matching.expiresAt>tick.stamp
              OR matching.state IN ('queued','running','waiting','review','interrupted')
         )
         SELECT stamp,existing,fingerprint,CASE WHEN existing IS NULL THEN
           (SELECT COUNT(*) FROM runs WHERE state='queued') END AS queued FROM candidate`).get(...(this.shared ? [] : [Date.now()]), id, trigger, event.key ?? null, source, noExpiry);
            if (admission.existing != null) {
                // Never infer the original content from a retry after the payload was erased.
                if (operation || (verify && admission.fingerprint == null))
                    return conflict('event_content_unverified');
                if (admission.fingerprint != null && admission.fingerprint !== eventFingerprint(payload()))
                    return conflict('event_id_reused');
                this.#count('duplicate:delivery');
                return String(admission.existing);
            }
            if (Number(admission.queued) >= capacity)
                throw new QueueFull();
            const now = Number(admission.stamp);
            const runId = randomUUID();
            // The queued ledger row is the work item. Neither record can exist alone.
            this.#prepare(`INSERT INTO runs(runId,workflowId,revision,triggerNodeId,eventKey,mode,payload,state,acceptedAt)
        VALUES(?,?,?,?,?,?,?,'queued',?)`).run(runId, id, revision, trigger, event.key ?? null, event.mode ?? 'trigger', payload(), now);
            if (event.key !== undefined) {
                this.#prepare('INSERT OR REPLACE INTO deliveries(workflowId,triggerNodeId,eventKey,source,expiresAt,runId,fingerprint,operationEvent) VALUES(?,?,?,?,?,?,?,?)').run(id, trigger, event.key, source, typeof ttl === 'number' ? now + ttl : noExpiry, runId, verify ? eventFingerprint(payload()) : null, operation ? event.key : null);
            }
            return runId;
        });
        // Commit the conflict counter without changing the original receipt.
        if (result instanceof EventConflict)
            throw result;
        return result;
    }
    get(run) {
        return this.#snapshot(`SELECT ${fields} FROM runs WHERE runId=?`).get(run);
    }
    byEvent(workflowId, triggerNodeId, eventKey, source) {
        return this.#snapshot(`SELECT ${fields} FROM runs WHERE runId=(
        SELECT runId FROM deliveries WHERE workflowId=? AND triggerNodeId=? AND eventKey=?
        AND (? IS NULL OR source=?) ORDER BY rowid DESC LIMIT 1)`).get(workflowId, triggerNodeId, eventKey, source ?? null, source ?? null);
    }
    /** Called inside the admission transaction, so rejected test requests leave no durable draft. */
    retainTestSnapshot(path, id) {
        if (this.#prepare('SELECT 1 FROM webhookTestDocuments WHERE workflowId=?').get(id))
            return;
        this.#prepare(`INSERT INTO publications(workflowId,revision,document)
      SELECT workflowId,revision,document FROM testWebhooks WHERE path=? AND workflowId=?`).run(path, id);
        this.#prepare('INSERT INTO webhookTestDocuments VALUES(?)').run(id);
    }
    parallelChild(id) {
        return !!this.#prepare('SELECT 1 FROM parallelWork WHERE child=?').get(id);
    }
    latestCooldown() {
        return Number(this.#prepare('SELECT MAX(untilMs) AS latest FROM rateLimits').get()?.latest ?? 0);
    }
    rateLimit(target) {
        return Number(this.#prepare('SELECT untilMs FROM rateLimits WHERE target=?').get(target)?.untilMs ?? 0);
    }
    holdRate(target, until) {
        this.#prepare('INSERT INTO rateLimits VALUES(?,?) ON CONFLICT(target) DO UPDATE SET untilMs=max(untilMs,excluded.untilMs)').run(target, until);
    }
    claim(allowParallel = true, batchLimit = 4, lane = 'all', live = true) {
        return this.#transaction(() => {
            if (this.shared) {
                const active = this.#prepare("SELECT count(*) AS n FROM runs WHERE state='running'").get();
                if (Number(active.n) >= (this.shared.options.maxActiveRuns ?? 32))
                    return;
                const batches = this.#prepare(`SELECT count(*) AS n FROM calls c JOIN runs r ON r.runId=c.child
          JOIN pageRuns p ON p.runId=c.parent AND p.node=c.node AND p.visit=c.visit WHERE r.state='running'`).get();
                allowParallel = allowParallel && Number(batches.n) < batchLimit;
            }
            const next = this.#prepare(`SELECT r.runId,r.payload FROM runs r LEFT JOIN readyAfter y ON r.runId=y.runId
         WHERE r.state='queued' ${this.#eligibleRun(lane, live)} AND (? OR NOT EXISTS(
           SELECT 1 FROM calls c JOIN pageRuns p ON p.runId=c.parent AND p.node=c.node AND p.visit=c.visit
           WHERE c.child=r.runId))
         AND NOT EXISTS(SELECT 1 FROM parallelWork w JOIN runs k ON k.runId=w.child
           WHERE w.parent=r.runId AND w.status='pending' AND k.state IN ('running','queued'))
         ORDER BY COALESCE(y.cutoff,r.rowid),y.cutoff IS NOT NULL,r.rowid LIMIT 1`).get(Number(allowParallel));
            if (!next)
                return;
            const id = String(next.runId);
            this.#prepare('DELETE FROM readyAfter WHERE runId=?').run(id);
            this.#prepare("UPDATE runs SET state='running',startedAt=COALESCE(startedAt,?) WHERE runId=?").run(this.#now(), id);
            // Mark only new claims. Older running rows with a consumed wait could already
            // have entered an untracked node under the previous execution contract.
            this.#prepare("UPDATE continuations SET mode='dispatch' WHERE runId=? AND mode IN ('event','time') AND response IS NOT NULL").run(id);
            return {
                generation: this.shared?.acquire(id),
                receipt: this.get(id),
                items: JSON.parse(String(next.payload)),
            };
        });
    }
    continuation(id) {
        const row = this.#prepare('SELECT checkpoint,response FROM continuations WHERE runId=?').get(id);
        if (!row)
            return;
        return {
            checkpoint: JSON.parse(String(row.checkpoint)),
            ...(row.response && { resume: JSON.parse(String(row.response)) }),
        };
    }
    /**
     * Reserves the recorded items of the node at the top of `state` and returns the
     * function that sends each one. `operationScoped` says whether the node sets an
     * operation key (ADR 0004 §3); when given, an item's scope must match it, so a key
     * that evaluates empty fails instead of falling back to a run-scoped send. `binding`
     * names the node's authentication and credential binding, which the request does not
     * carry: an operation-scoped effect is shared only by requests to the same account.
     *
     * A run restored from a backup (ADR 0004 §7) may have sent effects after the backup that
     * the ledger no longer has rows for. It reserves new run-scoped rows as `unknown`, so they
     * go to review instead of being sent. Operation-scoped rows are reserved as usual: a
     * keyed send goes out, because its key comes from the operation and the receiver drops a
     * send it already took, and a manual one is held when its item is sent and its key known.
     */
    beginJournal(state, mode, spec, operationScoped, binding = '', decisionRef) {
        const json = encodeCheckpoint(state, decisionRef);
        const { runId } = state;
        const { nodeId, runIndex, input } = state.stack[0];
        const restored = this.#prepare('SELECT restoredAt FROM runs WHERE runId=?').get(runId)?.restoredAt != null;
        this.#transaction(() => {
            this.#prepare("INSERT OR REPLACE INTO continuations VALUES(?,?, '', 'effect',0,NULL)").run(runId, json);
            const reserve = this.#prepare("INSERT OR IGNORE INTO effects(runId,nodeId,visit,item,key,fingerprint,mode,state) VALUES(?,?,?,?,?,'',?,?)");
            const reserved = restored && operationScoped !== true ? 'unknown' : 'unsent';
            const count = input.main?.[0]?.length ?? 0;
            for (let index = 0; index < count; index++) {
                reserve.run(runId, nodeId, runIndex, index, randomUUID(), mode, reserved);
                const item = input.main[0][index].json;
                if (spec && (!spec.when || item[spec.when.field] === spec.when.equals)) {
                    this.#prepare(`INSERT OR IGNORE INTO compensationSteps(source,root,priority,workflow,revision,auto,input)
            SELECT key,runId,?,?,?,?,? FROM effects WHERE runId=? AND nodeId=? AND visit=? AND item=?`).run(spec.order, spec.workflowId, spec.revision, Number(spec.onFailure === true), JSON.stringify(item), runId, nodeId, runIndex, index);
                }
            }
        });
        return async (index, request, send, scope) => {
            const operation = this.#prepare('SELECT * FROM effects WHERE runId=? AND nodeId=? AND visit=? AND item=?').get(runId, nodeId, runIndex, index);
            if (!operation)
                throw new Error('Unknown recorded item');
            if (operationScoped === true && !scope)
                throw new Error('Operation key must be a string of 1 to 256 characters');
            if (operationScoped === false && scope)
                throw new Error('Unexpected operation key');
            if (scope) {
                // An unbound ledger may later be bound to an organization, which would change every key.
                if (this.#organization === undefined)
                    throw new Error('Operation-scoped recorded sends require an organization');
                // An import's receiver key lifetime belongs to its own scope, so a shared effect could
                // be retried after another import's key expired.
                if (this.#prepare('SELECT 1 FROM syncWork WHERE child=?').get(runId))
                    throw new Error('An incremental import cannot use an operation-scoped recorded send');
            }
            const fingerprint = createHash('sha256')
                .update(scope ? JSON.stringify([request, binding]) : request)
                .digest('hex');
            const operationKey = scope &&
                operationEffectKey(this.#organization, this.get(runId).workflowId, scope.operationKey, scope.step ?? nodeId);
            if ((operation.operationKey ?? undefined) !== undefined && operation.operationKey !== operationKey)
                throw new Error('The recorded item is for another operation');
            if (operation.state === 'success')
                return JSON.parse(String(operation.result));
            const viewKey = String(operation.key);
            if (operationKey !== undefined) {
                // A restored run's manual send it has never claimed: the effect may have been sent with
                // this operation's key after the backup, although the ledger has no row for it.
                const unclaimed = restored && mode === 'manual' && operation.operationKey == null;
                const claimed = this.#claimOperationEffect(operationKey, viewKey, fingerprint, mode, runId, nodeId, runIndex, index, unclaimed);
                if ('result' in claimed)
                    return claimed.result;
                const mark = (state) => this.#transaction(() => {
                    this.#prepare('UPDATE operation_effects SET state=? WHERE key=? AND runId=?').run(state, operationKey, runId);
                    this.#prepare('UPDATE effects SET state=? WHERE key=?').run(state, viewKey);
                });
                const result = await this.#sendRecorded(runId, nodeId, index, claimed.from, mark, () => send(operationKey));
                const json = JSON.stringify(result);
                this.#transaction(() => {
                    this.#prepare("UPDATE operation_effects SET state='success',result=?,retryRun=NULL WHERE key=? AND state='unknown'").run(json, operationKey);
                    this.#prepare("UPDATE effects SET state='success',result=? WHERE key=? AND state='unknown'").run(json, viewKey);
                });
                return result;
            }
            if (operation.state === 'unknown' && (operation.fingerprint !== fingerprint || mode === 'manual'))
                throw new Error('External result requires reconciliation');
            this.#prepare("UPDATE effects SET state='unknown', fingerprint=? WHERE key=?").run(fingerprint, viewKey);
            const result = await this.#sendRecorded(runId, nodeId, index, operation.state === 'unsent' ? 'unsent' : 'unknown', (state) => this.#prepare('UPDATE effects SET state=? WHERE key=?').run(state, viewKey), () => send(viewKey));
            this.#prepare("UPDATE effects SET state='success',result=? WHERE key=? AND state='unknown'").run(JSON.stringify(result), viewKey);
            return result;
        };
    }
    /**
     * Decides what a run does with an operation-scoped effect (ADR 0004 §3) and, when it
     * may send, makes the run its owner and marks it `unknown`, all in one transaction.
     * Conditional updates keep two workers from both taking the same effect.
     *
     * `unclaimed` is a manual send of a restored run that it has never claimed (ADR 0004
     * §7). It takes only a stored success. Otherwise the effect, created or held as `unknown`
     * if it has no row or an unsent one, goes to review with the run's row, so an operator
     * settles it for every run.
     */
    #claimOperationEffect(key, viewKey, fingerprint, mode, runId, nodeId, visit, item, unclaimed = false) {
        const outcome = this.#transaction(() => {
            this.#prepare('UPDATE effects SET operationKey=?,fingerprint=? WHERE key=?').run(key, fingerprint, viewKey);
            this.#prepare(`INSERT INTO operation_effects(key,fingerprint,mode,state,runId,nodeId,visit,item)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING`).run(key, fingerprint, mode, unclaimed ? 'unknown' : 'unsent', runId, nodeId, visit, item);
            const row = this.#prepare('SELECT * FROM operation_effects WHERE key=?').get(key);
            if (row.state === 'success') {
                if (row.fingerprint !== fingerprint)
                    return { error: 'idempotency_conflict' };
                this.#prepare("UPDATE effects SET state='success',result=? WHERE key=?").run(String(row.result), viewKey);
                return { result: JSON.parse(String(row.result)) };
            }
            if (unclaimed) {
                // An unsent effect another run reserved after the restore is held too, as a takeover
                // would take it: otherwise a later run could send it before this one is settled. An
                // owner that has not ended may still be sending it (a cooldown defers the send), so it
                // stays fenced, as for a takeover.
                this.#prepare(`UPDATE operation_effects SET state='unknown',fingerprint=?,mode=?,runId=?,nodeId=?,visit=?,item=?,retryRun=NULL
          WHERE key=? AND state='unsent' AND (runId=? OR NOT EXISTS(SELECT 1 FROM runs r
            WHERE r.runId=operation_effects.runId AND r.state IN (${unfinishedRunStates.map(() => '?').join(',')})))`).run(fingerprint, mode, runId, nodeId, visit, item, key, runId, ...unfinishedRunStates);
                this.#prepare("UPDATE effects SET state='unknown' WHERE key=?").run(viewKey);
                return { error: 'review' };
            }
            const take = (from, condition, ...values) => {
                const taken = this.#prepare(`UPDATE operation_effects SET state='unknown',fingerprint=?,mode=?,runId=?,nodeId=?,visit=?,item=?,retryRun=NULL
          WHERE key=? AND ${condition}`).run(fingerprint, mode, runId, nodeId, visit, item, key, ...values).changes;
                if (!taken)
                    return { error: 'effect_in_progress' };
                this.#prepare("UPDATE effects SET state='unknown' WHERE key=?").run(viewKey);
                return { from };
            };
            if (row.state === 'unknown') {
                // A reconcile(retryKeyed) allows the run it resumed one more send with the same key.
                if (row.retryRun === runId && mode === 'keyed' && row.mode === 'keyed' && row.fingerprint === fingerprint)
                    return take('unknown', "state='unknown' AND retryRun=?", runId);
                this.#prepare("UPDATE effects SET state='unknown' WHERE key=?").run(viewKey);
                return { error: 'review' };
            }
            // Unsent: this run's own reservation, or one left by a run that has ended.
            if (row.runId !== runId) {
                const owner = this.#prepare('SELECT state FROM runs WHERE runId=?').get(String(row.runId));
                if (owner && unfinishedRunStates.includes(String(owner.state)))
                    return { error: 'effect_in_progress' };
            }
            return take('unsent', "state='unsent' AND runId=?", String(row.runId));
        });
        if ('error' in outcome) {
            if (outcome.error === 'review')
                throw new Error('External result requires reconciliation');
            if (outcome.error === 'idempotency_conflict')
                throw new Error('idempotency_conflict: this operation step already succeeded with a different request');
            throw new Error('effect_in_progress: another run is sending this operation step');
        }
        return outcome;
    }
    /**
     * Sends one recorded effect through the recorded transport. `mark` moves the effect
     * between `unsent` (the request has not left the host) and `unknown` (it may have).
     */
    async #sendRecorded(runId, nodeId, index, from, mark, send) {
        const change = this.#prepare('SELECT firstSend,lifetime FROM syncWork WHERE child=? AND item=?').get(runId, index);
        try {
            let deferred = false;
            let dispatched = false;
            return await recordedTransport.run({
                defer: () => {
                    // A previous uncertain attempt must remain available for reconciliation.
                    if (from !== 'unsent' || deferred || dispatched)
                        return;
                    mark('unsent');
                    deferred = true;
                },
                dispatch: () => {
                    const recordDispatch = () => {
                        if (change) {
                            const now = this.#now();
                            if (change.firstSend != null && now >= Number(change.firstSend) + Number(change.lifetime))
                                throw new Error('Receiver key expired; reconcile before retry');
                            if (change.firstSend == null)
                                this.#prepare('UPDATE syncWork SET firstSend=? WHERE child=? AND item=?').run(now, runId, index);
                        }
                        if (deferred)
                            mark('unknown');
                    };
                    if (deferred && change)
                        this.#transaction(recordDispatch);
                    else
                        recordDispatch();
                    dispatched = true;
                },
            }, send);
        }
        catch (error) {
            // An earlier attempt may have reached the receiver even if this attempt never left the host.
            if (from === 'unsent' && error instanceof UnsentCredentialError && this.#canRetryUnsent(runId, nodeId))
                mark('unsent');
            throw error;
        }
    }
    endJournal(id) {
        if (this.#prepare("SELECT 1 FROM effects WHERE runId=? AND state='unknown'").get(id)) {
            this.#transaction(() => {
                this.#prepare("UPDATE runs SET state='review' WHERE runId=?").run(id);
                this.#recordPause(id);
            });
            return 'review';
        }
        return 'complete';
    }
    leaveCheckpoint(id) {
        this.#prepare('DELETE FROM continuations WHERE runId=?').run(id);
    }
    effects(id) {
        if (this.#businessEnabled && this.get(id)?.state === 'review' && this.isBusinessRun(id))
            return [{ nodeId: 'event', visit: 0, item: 0, key: id, mode: 'keyed', state: 'unknown' }];
        return this.#prepare('SELECT nodeId,visit,item,key,mode,state FROM effects WHERE runId=? ORDER BY rowid').all(id);
    }
    withinKeyedRetryWindow(id, item) {
        const change = this.#prepare('SELECT firstSend,lifetime FROM syncWork WHERE child=? AND item=?').get(id, item);
        return change?.firstSend == null || this.#now() < Number(change.firstSend) + Number(change.lifetime);
    }
    /**
     * Whether `reconcile(retryKeyed)` may resend this unknown effect with the same key. Its key
     * must be one the lost send used: a row with no recorded request (ADR 0004 §7: reserved by
     * a restored run, or marked by markRestored before it was sent) may not have been.
     */
    canRetryKeyed(id, key) {
        // A business run's effect is the run itself; reconcile handles it apart.
        if (this.#businessEnabled && id === key && this.isBusinessRun(id))
            return this.get(id)?.state === 'review' && !this.canceled(id);
        const op = this.#prepare("SELECT mode,item,fingerprint,operationKey FROM effects WHERE runId=? AND key=? AND state='unknown'").get(id, key);
        if (!op || op.mode !== 'keyed' || op.fingerprint === '' || this.canceled(id))
            return false;
        if (!this.withinKeyedRetryWindow(id, Number(op.item)))
            return false;
        if (op.operationKey == null)
            return true;
        const shared = this.#prepare('SELECT state,mode,fingerprint FROM operation_effects WHERE key=?').get(String(op.operationKey));
        return shared?.state === 'unknown' && shared.mode === 'keyed' && shared.fingerprint === op.fingerprint;
    }
    reconcile(id, key, decision, result) {
        if (!['applied', 'notApplied', 'retryKeyed'].includes(decision))
            throw new Error('Invalid reconciliation');
        const json = JSON.stringify(result);
        if (Buffer.byteLength(json) > 1024 * 1024)
            throw new Error('Reconciliation data exceeds 1 MiB');
        return this.#transaction(() => {
            // An ended run's effect (finished or interrupted) is unknown only after markRestored (ADR
            // 0004 §7), or when the run ended past a restored shared effect it owned. Settling it
            // records what the receiver did without reopening the run, so compensation can start.
            const finished = endedRunStates.includes(String(this.get(id)?.state));
            if (this.get(id)?.state !== 'review' && !finished)
                return false;
            if (finished && decision === 'retryKeyed')
                return false;
            if (this.#businessEnabled && id === key && this.isBusinessRun(id)) {
                if (finished)
                    return false;
                if (this.canceled(id) && decision === 'retryKeyed')
                    return false;
                // An applied decision is verified at the receiver; it cannot manufacture a successful receipt.
                const lookupOnly = decision === 'applied' || this.canceled(id);
                this.#prepare('UPDATE business_attempts SET attempts=? WHERE run=?').run(lookupOnly ? 3 : 0, id);
                this.#prepare("INSERT INTO transitions VALUES(?,'event',?,?)").run(id, this.#now(), 'reconciled:' + decision);
                this.#prepare("UPDATE runs SET state='queued' WHERE runId=?").run(id);
                return true;
            }
            const op = this.#prepare("SELECT mode,nodeId,visit,item,fingerprint,operationKey FROM effects WHERE runId=? AND key=? AND state='unknown'").get(id, key);
            if (!op)
                return false;
            if (decision === 'retryKeyed' && !this.canRetryKeyed(id, key))
                return false;
            if (op.operationKey != null && !this.#reconcileOperationEffect(id, key, op, decision, json))
                return false;
            if (decision === 'notApplied')
                this.#prepare('UPDATE syncWork SET firstSend=NULL WHERE child=? AND item=?').run(id, Number(op.item));
            // A keyed retry keeps the unknown state, original fingerprint and key.
            if (decision !== 'retryKeyed' && op.operationKey == null) {
                this.#prepare('UPDATE effects SET state=?,result=? WHERE key=?').run(decision === 'applied' ? 'success' : 'unsent', decision === 'applied' ? json : null, key);
            }
            this.#prepare('INSERT INTO transitions SELECT runId,nodeId,?,? FROM effects WHERE key=?').run(this.#now(), 'reconciled:' + decision, key);
            if (!finished)
                this.#prepare("UPDATE runs SET state='queued' WHERE runId=?").run(id);
            return true;
        });
    }
    /**
     * Applies an operator's decision to the operation-scoped effect a run's row points at
     * (ADR 0004 §3), and moves the run's own row to match. Other runs reviewing the same
     * effect keep their rows: when they resume, they read the effect's new state.
     */
    #reconcileOperationEffect(id, viewKey, view, decision, json) {
        const key = String(view.operationKey);
        const shared = this.#prepare('SELECT state,mode,result,fingerprint,runId FROM operation_effects WHERE key=?').get(key);
        if (!shared)
            return false;
        // A decision that lets this run send must not overtake an owner whose request may still
        // be in flight: a running owner is fenced until it ends or reaches review itself.
        if (shared.state === 'unknown' &&
            decision !== 'applied' &&
            shared.runId !== id &&
            this.get(String(shared.runId))?.state === 'running')
            return false;
        if (shared.fingerprint !== view.fingerprint) {
            // This run asked for a different request (or account) than the one the effect holds, so
            // no decision about it settles the effect. Once the effect is settled, the run resumes
            // and meets it again: a success is reported as idempotency_conflict.
            if (shared.state === 'unknown' || decision === 'retryKeyed')
                return false;
            this.#prepare("UPDATE effects SET state='unsent',result=NULL WHERE key=?").run(viewKey);
            return true;
        }
        if (decision === 'retryKeyed') {
            // Only an effect still unknown can be resent; a settled one is reconciled as applied.
            if (shared.state !== 'unknown' || shared.mode !== 'keyed')
                return false;
            this.#prepare('UPDATE operation_effects SET retryRun=? WHERE key=?').run(id, key);
            return true;
        }
        if (decision === 'applied') {
            if (shared.state !== 'success')
                this.#prepare("UPDATE operation_effects SET state='success',result=?,retryRun=NULL WHERE key=?").run(json, key);
            const result = shared.state === 'success' ? String(shared.result) : json;
            this.#prepare("UPDATE effects SET state='success',result=? WHERE key=?").run(result, viewKey);
            return true;
        }
        // Not applied: the run that reconciled it owns the reservation and sends it when it resumes.
        if (shared.state === 'unknown')
            this.#prepare("UPDATE operation_effects SET state='unsent',runId=?,nodeId=?,visit=?,item=?,retryRun=NULL WHERE key=?").run(id, String(view.nodeId), Number(view.visit), Number(view.item), key);
        this.#prepare("UPDATE effects SET state='unsent',result=NULL WHERE key=?").run(viewKey);
        return true;
    }
    /**
     * Prepares a ledger restored from a backup (ADR 0004 §7). Run it with every host on the
     * ledger stopped, before any starts. Approvals and host commands need nothing: their
     * keys are derived, so the host returns what it stored. Effects are another matter,
     * because the restored ledger does not know what was sent after the backup:
     *
     * - every effect not known to have succeeded becomes `unknown`, in `operation_effects`
     *   and for each run that can still send it (one inside a recorded node or in review, or a
     *   finished one that can be reopened), and a run sending one goes to review. A shared
     *   effect is held with its owner's row, so a decision can reach it. A finished run's unknown effect is
     *   settled by `reconcile` without reopening the run. A run's row for an
     *   operation-scoped effect it has not claimed stays `unsent`: its operation key is not
     *   known until the node evaluates it, so the run resumes and the journal holds the shared
     *   effect for review before any decision can settle the row alone;
     * - every run that has not finished gets `restoredAt`, so the effects it reserves from
     *   now on go to review too (see `beginJournal`). So does every finished run that can be
     *   reopened: a root with confirmed compensation steps not yet compensated (each step's run
     *   inherits the root's mark), a run that redrive can reopen, with the children it
     *   reopens, and the child of a failed compensation step, which retryCompensation reopens. Their redrive may already have run after the backup. The mark stays.
     *
     * One transaction does it all. Running it again only moves the mark's time.
     */
    markRestored() {
        return this.#transaction(() => {
            const now = this.#now();
            let runs = Number(this.#prepare(`UPDATE runs SET restoredAt=? WHERE state NOT IN ('finished','interrupted')
          OR runId IN (SELECT root FROM compensations WHERE state<>'compensated')
          OR (runId IN (SELECT root FROM compensationSteps)
            AND runId NOT IN (SELECT root FROM compensations WHERE state='compensated'))`).run(now).changes);
            const reopenable = new Set();
            for (const point of this.#prepare('SELECT runId,child,data FROM recoveryPoints WHERE data IS NOT NULL').all()) {
                reopenable.add(String(point.runId));
                if (point.child != null)
                    reopenable.add(String(point.child));
                const saved = JSON.parse(String(point.data));
                for (const part of saved.wave ?? [])
                    reopenable.add(part.child);
            }
            // retryCompensation requeues a failed step's own child instead of admitting a new one, and
            // a parallel wave still running keeps its failed children for the redrive point it will
            // leave once every sibling settles.
            for (const row of this.#prepare(`SELECT child FROM compensationSteps WHERE status='failed' AND child IS NOT NULL
        UNION SELECT child FROM parallelWork WHERE status='failed'`).all())
                reopenable.add(String(row.child));
            const markFinished = this.#prepare("UPDATE runs SET restoredAt=? WHERE runId=? AND state='finished' AND (restoredAt IS NULL OR restoredAt<>?)");
            for (const id of reopenable)
                runs += Number(markFinished.run(now, id, now).changes);
            // Only a run that can still send an effect needs it held: one inside a recorded node, which
            // goes to review below, one already in review, or a finished one redrive can reopen. A run
            // past the node never sends that row again, and a finished run's row is settled by
            // reconcile; marking a row no decision can reach would stop the run when it finishes.
            const inside = new Set(this.#prepare(`SELECT runId FROM runs WHERE state='review' OR (state IN ('queued','running')
          AND runId IN (SELECT runId FROM continuations WHERE mode='effect'))`)
                .all()
                .map((row) => String(row.runId)));
            const scoped = new Map();
            const unclaimedScoped = (row) => {
                if (row.operationKey != null)
                    return false;
                const id = JSON.stringify([row.workflowId, row.revision, row.nodeId]);
                if (!scoped.has(id)) {
                    const node = this.publication(String(row.workflowId), Number(row.revision)).workflow.nodes.find((n) => n.id === String(row.nodeId));
                    scoped.set(id, node !== undefined && hasOperationKey(node));
                }
                return scoped.get(id);
            };
            const held = this.#prepare(`SELECT e.key,e.runId,e.nodeId,e.operationKey,r.state,r.workflowId,r.revision
        FROM effects e JOIN runs r ON r.runId=e.runId WHERE e.state<>'success'`)
                .all()
                .filter((row) => (inside.has(String(row.runId)) ||
                (endedRunStates.includes(String(row.state)) && reopenable.has(String(row.runId)))) &&
                !unclaimedScoped(row));
            const keys = new Set(held.map((row) => String(row.key)));
            // A shared effect is settled through its owner's row. A finished owner's row is held too,
            // and reconcile settles it without reopening the run. An owner past the node keeps its
            // row unsent until it finishes (see finish), so it can end; meanwhile a run reaching the
            // same request settles the effect through its own row.
            let operationEffects = 0;
            const holdShared = this.#prepare("UPDATE operation_effects SET state='unknown',retryRun=NULL WHERE key=?");
            const ownerRows = this.#prepare("SELECT key FROM effects WHERE runId=? AND operationKey=? AND state<>'success'");
            for (const shared of this.#prepare(`SELECT o.key,o.runId,r.state FROM operation_effects o JOIN runs r ON r.runId=o.runId
        WHERE o.state<>'success'`).all()) {
                const owner = String(shared.runId);
                holdShared.run(String(shared.key));
                operationEffects += 1;
                if (endedRunStates.includes(String(shared.state)))
                    for (const view of ownerRows.all(owner, String(shared.key)))
                        keys.add(String(view.key));
            }
            const hold = this.#prepare("UPDATE effects SET state='unknown' WHERE key=?");
            for (const key of keys)
                hold.run(key);
            const effects = keys.size;
            // A run inside a recorded node would resume into the send. A run past it (an effect
            // an earlier node left unsent) reaches review again only if that node runs again.
            const review = this.#prepare(`SELECT runId,startedAt FROM runs WHERE state IN ('queued','running')
        AND runId IN (SELECT runId FROM effects WHERE state='unknown')
        AND runId IN (SELECT runId FROM continuations WHERE mode='effect')`).all();
            for (const run of review) {
                this.#prepare("UPDATE runs SET state='review' WHERE runId=?").run(String(run.runId));
                if (run.startedAt != null)
                    this.#recordPause(String(run.runId));
            }
            return { runs, effects, operationEffects: Number(operationEffects), review: review.length };
        });
    }
    waitInfo(id) {
        return this.#prepare("SELECT token,mode,dueAt FROM continuations WHERE runId=? AND mode IN ('event','time') AND response IS NULL").get(id);
    }
    transitions(id) {
        return this.#prepare('SELECT nodeId,at,reason FROM transitions WHERE runId=? ORDER BY rowid')
            .all(id)
            .map((row) => ({ nodeId: String(row.nodeId), at: Number(row.at), reason: String(row.reason) }));
    }
    #recordPause(id) {
        const r = this.get(id);
        const { workflow } = this.publication(r.workflowId, r.revision);
        if (workflow.settings.saveExecutionData && workflow.settings.saveExecutionData !== 'all')
            return;
        const wait = this.waitInfo(id);
        const tasks = executionTasks(this.continuation(id)?.checkpoint.runData ?? {});
        const summary = {
            id,
            workflowId: r.workflowId,
            workflowName: workflow.name,
            mode: r.mode,
            startNodeId: r.triggerNodeId,
            startedAt: r.startedAt,
            stoppedAt: this.#now(),
            status: 'waiting',
            reused: 0,
            executed: tasks.length,
            waitingFor: wait ? String(wait.mode) : String(this.pendingMode(id) ?? 'reconciliation'),
            ...(wait && { dueAt: Number(wait.dueAt) }),
        };
        this.#append(summary, { workflow, tasks, transitions: this.transitions(id) });
    }
    suspend(state, request, now, decisionRef) {
        const json = encodeCheckpoint(state, decisionRef);
        if (request.mode === 'host')
            return this.#suspendHost(state, json, request, now);
        if (request.mode === 'child' || request.mode === 'return' || request.mode === 'pages') {
            this.#transaction(() => {
                if (this.canceled(state.runId))
                    return this.#yieldPage(state.runId);
                this.#prepare('INSERT OR REPLACE INTO continuations VALUES(?,?,?, ?,0,NULL)').run(state.runId, json, '', request.mode);
                if (request.mode === 'pages') {
                    const entry = state.stack[0];
                    const r = this.get(state.runId);
                    const node = this.publication(r.workflowId, r.revision).workflow.nodes.find((n) => n.id === entry.nodeId);
                    const { scope, url } = pageConfig(node);
                    this.#prepare('INSERT INTO pageRuns(runId,node,visit,created) VALUES(?,?,?,?)').run(state.runId, entry.nodeId, entry.runIndex, now);
                    if (scope) {
                        const key = JSON.stringify([r.workflowId, node.id, scope]);
                        const contract = JSON.stringify([
                            url.href,
                            node.credentials ?? {},
                            node.parameters.workflowId,
                            node.parameters.revision,
                        ]);
                        this.#prepare('INSERT OR IGNORE INTO syncScopes(scope,contract) VALUES(?,?)').run(key, contract);
                        if (!this.#prepare('UPDATE syncScopes SET owner=?,candidate=NULL WHERE scope=? AND contract=? AND owner IS NULL').run(r.runId, key, contract).changes) {
                            const existing = this.#prepare('SELECT contract FROM syncScopes WHERE scope=?').get(key);
                            if (existing?.contract !== contract) {
                                this.#resume(r.runId, {
                                    reason: 'result',
                                    data: {},
                                    failure: 'Sync definition changed; provision a new scope',
                                });
                            }
                            else {
                                this.#prepare('INSERT INTO syncQueue VALUES(?,?)').run(r.runId, key);
                                this.#prepare("UPDATE runs SET state='waiting' WHERE runId=?").run(r.runId);
                                this.#recordPause(r.runId);
                            }
                            return;
                        }
                    }
                }
                if (request.mode === 'return')
                    this.#resume(state.runId, { reason: 'result', data: {}, returnPairing: request.pairing });
                else
                    this.#prepare("UPDATE runs SET state='queued' WHERE runId=?").run(state.runId);
            });
            return;
        }
        if (!('dueAt' in request) ||
            !Number.isSafeInteger(request.dueAt) ||
            !['event', 'time'].includes(request.mode))
            throw new Error('Invalid wait');
        this.#transaction(() => {
            if (this.canceled(state.runId))
                return this.#yieldPage(state.runId);
            if (!this.#prepare("UPDATE runs SET state='waiting' WHERE runId=? AND state='running'").run(state.runId)
                .changes)
                throw new Error('Run no longer owned');
            this.#prepare('INSERT OR REPLACE INTO continuations VALUES(?,?,?,?,?,NULL)').run(state.runId, json, randomUUID(), request.mode, request.dueAt);
            this.#prepare('INSERT INTO transitions VALUES(?,?,?,?)').run(state.runId, state.stack[0].nodeId, now, 'waiting:' + request.mode);
            this.#recordPause(state.runId);
        });
    }
    /**
     * Saves a host-handled wait and, for an approval, its binding in one transaction
     * (ADR 0003). Token resumes, timers and the operator never see a host wait: waitInfo,
     * resolveWait and dueWaits cover only event and time waits.
     */
    #suspendHost(state, json, request, now) {
        const handled = (request.kind === APPROVAL_WAIT_KIND && this.#approvalQueryMs !== undefined) ||
            (request.kind === HOST_COMMAND_WAIT_KIND && this.#hostCommands);
        if (!handled)
            throw new Error(`This host does not handle "${request.kind}" waits`);
        // A test webhook run is real, but it is a test: it never creates a host approval
        // request or runs a business command (ADR 0004 §1).
        // `listenTest` records each test snapshot it publishes; a workflow ID alone proves nothing.
        if (this.#prepare('SELECT 1 FROM runs r JOIN webhookTestDocuments t ON t.workflowId=r.workflowId WHERE r.runId=?').get(state.runId))
            throw new Error(`A test webhook run cannot wait on a host ${request.kind}`);
        if (request.kind === HOST_COMMAND_WAIT_KIND)
            return this.#suspendCommand(state, json, request, now);
        const parsed = parseApprovalWaitRequest(request.request);
        if (!parsed.ok)
            throw new Error(parsed.reason);
        const binding = parsed.request;
        const key = approvalKey(this.#organization, binding);
        // The host's setting decides when it queries the request, not the workflow (ADR 0003).
        const queryAt = now + this.#approvalQueryMs;
        this.#transaction(() => {
            if (this.canceled(state.runId))
                return this.#yieldPage(state.runId);
            if (!this.#prepare("UPDATE runs SET state='waiting' WHERE runId=? AND state='running'").run(state.runId)
                .changes)
                throw new Error('Run no longer owned');
            const existing = this.#prepare(`SELECT b.runId,b.policyId,b.policyRevision,b.decision,r.state FROM approval_bindings b
        LEFT JOIN runs r ON r.runId=b.runId WHERE b.operationId=? AND b.approvalStepId=? AND b.occurrence=?`).get(binding.operationId, binding.approvalStepId, binding.occurrence);
            if (existing) {
                if (existing.policyId !== null &&
                    (existing.policyId !== binding.policyId || Number(existing.policyRevision) !== binding.policyRevision))
                    throw new Error('Approval binding conflict: the request is pinned to another policy');
                if (existing.runId !== null &&
                    existing.runId !== state.runId &&
                    !['finished', 'interrupted'].includes(String(existing.state)))
                    throw new Error('Approval binding conflict: another run is waiting on this request');
                // The same request again, for example after a redrive: keep its host state. A create
                // the host refused is sent again with the same key, so the host decides again. The
                // earlier run's cancel no longer holds this wait back: a confirmed one is done (the
                // host's request is terminal, and a query finds out how), and one for a request the
                // host never had has nothing left to cancel. A cancel still on its way is kept.
                this.#prepare(`UPDATE approval_bindings SET runId=?,policyId=?,policyRevision=?,queryAt=?,queryFailures=0,
          createState=CASE WHEN createState IN ('rejected','conflict') THEN 'unsent' ELSE createState END,
          cancelState=CASE WHEN cancelState='confirmed' THEN NULL
            WHEN cancelState='requested' AND createState IN ('unsent','rejected','conflict') THEN NULL
            ELSE cancelState END
          WHERE operationId=? AND approvalStepId=? AND occurrence=?`).run(state.runId, binding.policyId, binding.policyRevision, queryAt, binding.operationId, binding.approvalStepId, binding.occurrence);
            }
            else {
                this.#prepare(`INSERT INTO approval_bindings(operationId,approvalStepId,occurrence,runId,idempotencyKey,policyId,
          policyRevision,createState,queryAt) VALUES(?,?,?,?,?,?,?,'unsent',?)`).run(binding.operationId, binding.approvalStepId, binding.occurrence, state.runId, key, binding.policyId, binding.policyRevision, queryAt);
            }
            // The token names the binding this wait is for. A run can attach to several bindings
            // in turn (an error output may lead to another approval); only this one may resume it.
            this.#prepare('INSERT OR REPLACE INTO continuations VALUES(?,?,?,?,?,NULL)').run(state.runId, json, key, 'host', queryAt);
            this.#prepare('INSERT INTO transitions VALUES(?,?,?,?)').run(state.runId, state.stack[0].nodeId, now, 'waiting:host:' + request.kind);
            // A decision the host sent before this wait was saved resumes it at once (H-A13).
            if (existing?.decision != null)
                this.#resumeApproval(state.runId, String(existing.decision), now);
            else
                this.#recordPause(state.runId);
        });
    }
    /**
     * Saves a host command wait and its command row in one transaction (ADR 0004 §2). The
     * row keeps the evaluated input. A run reaching a command that another run of the same
     * operation and step already settled resumes at once with its outcome; one that is
     * still unsettled is taken over only when the run that waits on it has ended.
     */
    #suspendCommand(state, json, request, now) {
        const parsed = parseHostCommandWaitRequest(request.request);
        if (!parsed.ok)
            throw new Error(parsed.reason);
        const command = parsed.request;
        const commandId = hostCommandId(this.#organization, command);
        const input = JSON.stringify(command.input);
        const fingerprint = hostCommandFingerprint(input);
        this.#transaction(() => {
            if (this.canceled(state.runId))
                return this.#yieldPage(state.runId);
            if (!this.#prepare("UPDATE runs SET state='waiting' WHERE runId=? AND state='running'").run(state.runId)
                .changes)
                throw new Error('Run no longer owned');
            const existing = this.#prepare(`SELECT h.commandType,h.operationId,h.step,h.fingerprint,h.runId,h.state,h.outcome,r.state AS runState
        FROM host_commands h LEFT JOIN runs r ON r.runId=h.runId WHERE h.commandId=?`).get(commandId);
            if (existing) {
                if (existing.commandType !== command.type ||
                    existing.operationId !== command.operationId ||
                    existing.step !== command.step ||
                    existing.fingerprint !== fingerprint)
                    throw new Error('Host command conflict: the input differs from the saved command');
                if (existing.state !== 'settled' &&
                    existing.runId !== null &&
                    existing.runId !== state.runId &&
                    !['finished', 'interrupted'].includes(String(existing.runState)))
                    throw new Error('Host command conflict: another run is waiting on this command');
                // A settled command needs no waiter: this run resumes with its outcome below. An
                // unsettled one is taken over; one a canceled run abandoned is sent again.
                if (existing.state !== 'settled')
                    this.#prepare(`UPDATE host_commands SET runId=?,nextAt=?,
            state=CASE WHEN state='abandoned' THEN 'unsent' ELSE state END WHERE commandId=?`).run(state.runId, now, commandId);
            }
            else {
                this.#prepare(`INSERT INTO host_commands(commandType,commandId,operationId,step,input,fingerprint,runId,state,nextAt)
          VALUES(?,?,?,?,?,?,?,'unsent',?)`).run(command.type, commandId, command.operationId, command.step, input, fingerprint, state.runId, now);
            }
            // The token names the command this wait is for; only its outcome may resume it.
            this.#prepare('INSERT OR REPLACE INTO continuations VALUES(?,?,?,?,?,NULL)').run(state.runId, json, commandId, 'host', now);
            this.#prepare('INSERT INTO transitions VALUES(?,?,?,?)').run(state.runId, state.stack[0].nodeId, now, 'waiting:host:' + request.kind);
            if (existing?.state === 'settled')
                this.#resumeCommand(state.runId, commandId, command, JSON.parse(String(existing.outcome)), now);
            else
                this.#recordPause(state.runId);
        });
    }
    /** Resumes a run waiting on a command with its settled outcome, in the caller's transaction. */
    #resumeCommand(runId, commandId, command, outcome, now) {
        const nodeId = this.continuation(runId).checkpoint.stack[0].nodeId;
        this.#resume(runId, {
            reason: 'result',
            data: { commandId, type: command.type, step: command.step, operationId: command.operationId, outcome: { ...outcome } },
        });
        this.#prepare('INSERT INTO transitions VALUES(?,?,?,?)').run(runId, nodeId, now, 'command:' + outcome.status);
    }
    /** The command rows a sweep should act on now: unsent ones a run waits on, and every sent one. */
    #commandDue = `FROM host_commands h WHERE (h.state='sent' OR (h.state='unsent' AND EXISTS(
      SELECT 1 FROM continuations c JOIN runs r ON r.runId=c.runId
      WHERE c.runId=h.runId AND c.token=h.commandId AND c.mode='host' AND c.response IS NULL AND r.state='waiting')))`;
    /** Commands due to be sent or looked up, with what to send (ADR 0004 §2). */
    dueHostCommands(now, id) {
        if (!this.#hostCommands)
            return [];
        return this.#snapshot(`SELECT h.commandType,h.commandId,h.operationId,h.input,h.state ${this.#commandDue}
      AND (h.nextAt IS NULL OR h.nextAt<=?) ${id ? 'AND h.commandId=?' : ''}
      ORDER BY h.nextAt LIMIT ${HOST_COMMAND_BATCH}`)
            .all(now, ...(id ? [id] : []))
            .map((row) => ({
            type: String(row.commandType),
            commandId: String(row.commandId),
            operationId: String(row.operationId),
            input: JSON.parse(String(row.input)),
            sent: row.state === 'sent',
        }));
    }
    /** When the next command falls due, if any. */
    nextHostCommandAt() {
        if (!this.#hostCommands)
            return undefined;
        const row = this.#prepare(`SELECT MIN(COALESCE(h.nextAt,0)) AS at ${this.#commandDue}`).get();
        return row?.at == null ? undefined : Number(row.at);
    }
    /**
     * Records that a command is going out. A run cancel saved first wins, whether it
     * abandoned the command or not, so a canceled run's unsent command is never sent. Its outcome stays unknown until settled.
     */
    markHostCommandSent(commandId) {
        return this.#transaction(() => this.#prepare(`UPDATE host_commands SET state='sent',attempts=attempts+1 WHERE commandId=? AND (state='sent'
          OR (state='unsent' AND NOT EXISTS(SELECT 1 FROM canceledRuns c WHERE c.runId=host_commands.runId)))`).run(commandId).changes > 0);
    }
    /** Holds a command whose outcome is still unknown until `at`. */
    deferHostCommand(commandId, at) {
        this.#transaction(() => {
            this.#prepare("UPDATE host_commands SET nextAt=? WHERE commandId=? AND state IN ('unsent','sent')").run(at, commandId);
        });
    }
    /**
     * Saves a command's final outcome and resumes the run that waits on it. A canceled run
     * takes no branch: the outcome is noted on its transitions instead (ADR 0004 §4).
     * Returns whether a run was resumed.
     */
    settleHostCommand(commandId, outcome, now) {
        return this.#transaction(() => {
            const row = this.#prepare("SELECT commandType,operationId,step,runId FROM host_commands WHERE commandId=? AND state IN ('unsent','sent')").get(commandId);
            if (!row)
                return false;
            this.#prepare("UPDATE host_commands SET state='settled',outcome=?,nextAt=NULL WHERE commandId=?").run(JSON.stringify(outcome), commandId);
            // The host refused it because the record moved on since the operation was read.
            if (outcome.status === 'refused' && /^stale_/.test(outcome.reason))
                this.#count('conflict:hostCommand');
            const runId = row.runId === null ? undefined : String(row.runId);
            if (runId === undefined)
                return false;
            const waiting = this.#prepare(`SELECT 1 FROM continuations c JOIN runs r ON r.runId=c.runId
        WHERE c.runId=? AND c.token=? AND c.mode='host' AND c.response IS NULL AND r.state='waiting'`).get(runId, commandId);
            if (waiting && !this.canceled(runId)) {
                this.#resumeCommand(runId, commandId, { type: String(row.commandType), step: String(row.step), operationId: String(row.operationId) }, outcome, now);
                return true;
            }
            if (this.canceled(runId))
                this.#prepare("INSERT INTO transitions VALUES(?, '', ?, ?)").run(runId, now, 'command:settled-after-cancel:' + outcome.status);
            return false;
        });
    }
    /** A command row, for operators and tests. */
    hostCommand(commandId) {
        if (!this.#hostCommands)
            return undefined;
        return this.#prepare('SELECT * FROM host_commands WHERE commandId=?').get(commandId);
    }
    /**
     * Approval waits saved before host continuations named their binding have an empty
     * token. Each one was saved in the same transaction as its binding, with the binding's
     * queryAt as its dueAt. A run can hold several bindings with the same queryAt: before
     * decisions were taken in, a run only moved past an approval wait when the host refused
     * its create, so every earlier binding is `rejected` or `conflict`. The one binding of
     * the run that is neither, and is undecided, is the current one. A wait with no single
     * such binding is left as it is. Idempotent.
     */
    #backfillApprovalTokens() {
        const current = `FROM approval_bindings b WHERE b.runId=continuations.runId AND b.queryAt=continuations.dueAt
      AND b.createState NOT IN ('rejected','conflict') AND b.decision IS NULL`;
        this.#transaction(() => {
            this.#prepare(`UPDATE continuations SET token=(SELECT MIN(b.idempotencyKey) ${current})
        WHERE mode='host' AND token='' AND (SELECT COUNT(*) ${current})=1`).run();
        });
    }
    /** Resumes a run waiting on an approval with the host's decision, in the caller's transaction. */
    #resumeApproval(runId, decision, now) {
        const nodeId = this.continuation(runId).checkpoint.stack[0].nodeId;
        const data = JSON.parse(decision);
        this.#resume(runId, { reason: 'result', data: { ...data } });
        this.#prepare('INSERT INTO transitions VALUES(?,?,?,?)').run(runId, nodeId, now, 'approval:' + data.result);
    }
    /**
     * Matches a host decision to its binding and resumes the run waiting on it, once (ADR 0003
     * §6). The binding is found by operation, step and occurrence; its request ID must agree.
     * A decision with no binding yet is held in a row with no run, and matched when the wait
     * is saved (H-A13). Every event is recorded once in operator_audit under its event ID,
     * so a redelivered event gets the same answer. Nothing else is read from the event.
     */
    acceptApprovalDecision(organization, eventId, decision, now) {
        if (this.#approvalQueryMs === undefined)
            throw new Error('This host does not handle approval decisions');
        const request = 'approval:' + eventId;
        const fingerprint = createHash('sha256').update(JSON.stringify([organization, decision])).digest('hex');
        return this.#transaction(() => {
            const prior = this.#prepare('SELECT fingerprint,result FROM operator_audit WHERE request=?').get(request);
            if (prior) {
                if (prior.fingerprint !== fingerprint)
                    return { status: 'ignored', reason: 'event_id_reused' };
                this.#count('duplicate:approvalDecision');
                return { ...JSON.parse(String(prior.result)), duplicate: true };
            }
            const record = (outcome, runId, detail) => {
                this.#prepare('INSERT INTO operator_audit VALUES(?,?,?,?,?,?,?,?,?,?)').run(request, 'approval-host', this.#organization, 'approvalDecision', runId ?? '', outcome.reason ?? outcome.status, now, fingerprint, JSON.stringify(outcome), 
                // Only identifiers and the result: never answers or anything else the event carried.
                detail
                    ? JSON.stringify({
                        eventId,
                        requestId: decision.requestId,
                        operationId: decision.operationId,
                        approvalStepId: decision.approvalStepId,
                        occurrence: decision.occurrence,
                        result: decision.result,
                        ...(decision.reason === undefined ? {} : { reason: decision.reason }),
                    })
                    : JSON.stringify({ eventId }));
                return outcome;
            };
            if (organization !== this.#organization)
                return record({ status: 'ignored', reason: 'organization_mismatch' }, null, false);
            const json = JSON.stringify(decision);
            const binding = this.#prepare(`SELECT b.runId,b.requestId,b.decision,r.state,c.mode,c.response FROM approval_bindings b
        LEFT JOIN runs r ON r.runId=b.runId LEFT JOIN continuations c ON c.runId=b.runId AND c.token=b.idempotencyKey
        WHERE b.operationId=? AND b.approvalStepId=? AND b.occurrence=?`).get(decision.operationId, decision.approvalStepId, decision.occurrence);
            // Another binding owns this request ID: the event names the wrong operation or step.
            // Checked even when this binding exists, since its own request ID may not be known yet.
            if (this.#prepare(`SELECT 1 FROM approval_bindings WHERE requestId=?
          AND NOT (operationId=? AND approvalStepId=? AND occurrence=?)`).get(decision.requestId, decision.operationId, decision.approvalStepId, decision.occurrence))
                return record({ status: 'ignored', reason: 'request_mismatch' }, binding?.runId == null ? null : String(binding.runId), true);
            if (!binding) {
                this.#prepare(`INSERT INTO approval_bindings(operationId,approvalStepId,occurrence,runId,idempotencyKey,requestId,
          createState,decision) VALUES(?,?,?,NULL,?,?,'confirmed',?)`).run(decision.operationId, decision.approvalStepId, decision.occurrence, approvalKey(this.#organization, decision), decision.requestId, json);
                return record({ status: 'held', reason: 'no_wait_yet' }, null, true);
            }
            const runId = binding.runId === null ? null : String(binding.runId);
            if (binding.requestId !== null && binding.requestId !== decision.requestId)
                return record({ status: 'ignored', reason: 'request_mismatch' }, runId, true);
            if (binding.decision !== null) {
                if (binding.decision === json) {
                    this.#count('duplicate:approvalDecision');
                    return record({ status: 'duplicate' }, runId, true);
                }
                return record({ status: 'ignored', reason: 'decision_conflict' }, runId, true);
            }
            this.#prepare(`UPDATE approval_bindings SET requestId=?,decision=?,createState='confirmed',queryFailures=0
        WHERE operationId=? AND approvalStepId=? AND occurrence=?`).run(decision.requestId, json, decision.operationId, decision.approvalStepId, decision.occurrence);
            if (runId !== null &&
                binding.state === 'waiting' &&
                binding.mode === 'host' &&
                binding.response === null &&
                !this.canceled(runId)) {
                this.#resumeApproval(runId, json, now);
                return record({ status: 'resumed', runId }, runId, true);
            }
            // The run is gone or no longer waits: keep the decision for a later run on this request.
            return record({ status: 'held', reason: runId === null ? 'no_wait_yet' : 'wait_finished' }, runId, true);
        });
    }
    /** The approval binding attached to a run, if any. A run that takes over a request takes its binding. */
    approvalBinding(runId) {
        if (this.#approvalQueryMs === undefined)
            return undefined;
        return this.#prepare(`SELECT b.* FROM approval_bindings b LEFT JOIN continuations c ON c.runId=b.runId AND c.token=b.idempotencyKey
      WHERE b.runId=? ORDER BY c.runId IS NULL LIMIT 1`).get(runId);
    }
    /**
     * Bindings whose create request is unsent, or sent with no known outcome, for runs that
     * still wait on them: each with its idempotency key and the request to send.
     */
    pendingApprovalCreates(key) {
        if (this.#approvalQueryMs === undefined)
            return [];
        return this.#snapshot(`SELECT b.idempotencyKey,b.runId,b.operationId,b.approvalStepId,b.occurrence,b.policyId,b.policyRevision,
      c.checkpoint FROM approval_bindings b JOIN continuations c ON c.runId=b.runId AND c.token=b.idempotencyKey
      JOIN runs r ON r.runId=b.runId
      WHERE b.createState IN ('unsent','sent') AND c.mode='host' AND c.response IS NULL AND r.state='waiting'
      ${key ? 'AND b.idempotencyKey=?' : ''} ORDER BY b.queryAt`)
            .all(...(key ? [key] : []))
            .map((row) => ({
            key: String(row.idempotencyKey),
            request: {
                tenantId: this.#organization,
                operationId: String(row.operationId),
                approvalStepId: String(row.approvalStepId),
                occurrence: Number(row.occurrence),
                policyId: String(row.policyId),
                policyRevision: Number(row.policyRevision),
                runId: String(row.runId),
                nodeId: JSON.parse(String(row.checkpoint)).stack[0].nodeId,
            },
        }));
    }
    /** Records that a create request is going out. Its outcome stays unknown until settled. */
    markApprovalSent(key) {
        return this.#transaction(() => this.#prepare(`UPDATE approval_bindings SET createState='sent'
          WHERE idempotencyKey=? AND createState IN ('unsent','sent') AND cancelState IS NULL`).run(key).changes > 0);
    }
    /** The approval waits a query is due for: confirmed, undecided, and still waited on. */
    #queryable = `FROM approval_bindings b JOIN continuations c ON c.runId=b.runId AND c.token=b.idempotencyKey
    JOIN runs r ON r.runId=b.runId
    WHERE b.createState='confirmed' AND b.decision IS NULL AND b.requestId IS NOT NULL
    AND c.mode='host' AND c.response IS NULL AND r.state='waiting'`;
    /** Approval requests whose query time has come (ADR 0003 §7). */
    dueApprovalQueries(now, key) {
        if (this.#approvalQueryMs === undefined)
            return [];
        return this.#snapshot(`SELECT b.idempotencyKey,b.runId,b.requestId,b.operationId,b.approvalStepId,b.occurrence
      ${this.#queryable} AND b.queryAt<=? ${key ? 'AND b.idempotencyKey=?' : ''}
      ORDER BY b.queryAt LIMIT ${APPROVAL_QUERY_BATCH}`)
            .all(now, ...(key ? [key] : []))
            .map((row) => ({
            key: String(row.idempotencyKey),
            runId: String(row.runId),
            requestId: String(row.requestId),
            operationId: String(row.operationId),
            approvalStepId: String(row.approvalStepId),
            occurrence: Number(row.occurrence),
        }));
    }
    /** When the next approval query is due, if any wait needs one. */
    nextApprovalQuery() {
        if (this.#approvalQueryMs === undefined)
            return undefined;
        const row = this.#prepare(`SELECT MIN(b.queryAt) AS next ${this.#queryable}`).get();
        return row?.next == null ? undefined : Number(row.next);
    }
    /**
     * Puts the next query of a still-pending request one query interval away. `note`, when
     * given, is recorded as a transition of the waiting run.
     */
    rescheduleApprovalQuery(key, runId, now, note) {
        const queryAt = now + this.#approvalQueryMs;
        this.#transaction(() => {
            if (!this.#prepare('UPDATE approval_bindings SET queryAt=?,queryFailures=0 WHERE idempotencyKey=? AND decision IS NULL').run(queryAt, key).changes)
                return;
            this.#prepare("UPDATE continuations SET dueAt=? WHERE runId=? AND token=? AND mode='host'").run(queryAt, runId, key);
            if (note)
                this.#prepare("INSERT INTO transitions VALUES(?, '', ?, ?)").run(runId, now, note);
        });
    }
    /**
     * Moves a query that failed to its retry time, so the next batch of due queries reaches
     * other requests instead of the same failing ones.
     */
    deferApprovalQuery(key, runId, queryAt) {
        this.#transaction(() => {
            if (!this.#prepare('UPDATE approval_bindings SET queryAt=?,queryFailures=queryFailures+1 WHERE idempotencyKey=? AND decision IS NULL AND queryAt<?').run(queryAt, key, queryAt).changes)
                return;
            this.#prepare("UPDATE continuations SET dueAt=? WHERE runId=? AND token=? AND mode='host'").run(queryAt, runId, key);
        });
    }
    /** Records an approval event on a run's transitions, such as an answer that was not used. */
    noteApproval(runId, reason, now) {
        this.#transaction(() => {
            this.#prepare("INSERT INTO transitions VALUES(?, '', ?, ?)").run(runId, now, reason);
        });
    }
    /** Cancel intents not yet confirmed by the host, with what a create retry would need. */
    pendingApprovalCancels(key) {
        if (this.#approvalQueryMs === undefined)
            return [];
        return this.#snapshot(`SELECT b.*,(SELECT t.nodeId FROM transitions t WHERE t.runId=b.runId AND t.reason='waiting:host:approval'
        ORDER BY t.at DESC LIMIT 1) AS waitNode FROM approval_bindings b WHERE b.cancelState='requested'
        ${key ? 'AND b.idempotencyKey=?' : ''}`)
            .all(...(key ? [key] : []))
            .map((row) => ({
            key: String(row.idempotencyKey),
            runId: String(row.runId),
            requestId: row.requestId === null ? null : String(row.requestId),
            createState: String(row.createState),
            request: {
                tenantId: this.#organization,
                operationId: String(row.operationId),
                approvalStepId: String(row.approvalStepId),
                occurrence: Number(row.occurrence),
                policyId: String(row.policyId),
                policyRevision: Number(row.policyRevision),
                runId: String(row.runId),
                nodeId: String(row.waitNode ?? ''),
            },
        }));
    }
    /**
     * Confirms a cancel intent the host never has to see: the create was never sent, or the
     * host refused it, so no request exists there. Returns whether it was confirmed.
     */
    confirmApprovalCancelLocally(key, runId, now) {
        return this.#transaction(() => {
            const done = this.#prepare(`UPDATE approval_bindings SET cancelState='confirmed' WHERE idempotencyKey=? AND cancelState='requested'
          AND createState IN ('unsent','rejected','conflict')`).run(key).changes > 0;
            if (done)
                this.#prepare("INSERT INTO transitions VALUES(?, '', ?, 'approval:cancel-confirmed')").run(runId, now);
            return done;
        });
    }
    /**
     * Records the host's answer to a cancel. A request the host had already decided keeps
     * that decision, matched like a decision event; the canceled run still takes no branch.
     */
    settleApprovalCancel(key, runId, outcome, now) {
        return this.#transaction(() => {
            const row = this.#prepare("SELECT requestId FROM approval_bindings WHERE idempotencyKey=? AND cancelState='requested'").get(key);
            if (!row)
                return undefined;
            const matched = outcome.status === 'alreadyTerminal'
                ? this.acceptApprovalDecision(this.#organization, 'cancel:' + String(row.requestId), outcome.decision, now)
                : undefined;
            this.#prepare("UPDATE approval_bindings SET cancelState='confirmed' WHERE idempotencyKey=?").run(key);
            this.#prepare('INSERT INTO transitions VALUES(?, ?, ?, ?)').run(runId, '', now, outcome.status === 'canceled' ? 'approval:cancel-confirmed' : 'approval:cancel-terminal:' + outcome.decision.result);
            return matched;
        });
    }
    /**
     * Records the host's answer to a create request. A created or existing request confirms
     * the binding. A refusal is final: the waiting run resumes with the reason as its
     * failure, so the approval node fails instead of taking a branch. Returns whether a run
     * was resumed.
     *
     * The outcome belongs to the key, not to the run that sent the create: a later run may
     * have taken the binding over while the call was on its way, and it is that run's wait
     * the outcome settles.
     */
    settleApprovalCreate(key, outcome) {
        let resumed = false;
        this.#transaction(() => {
            const row = this.#prepare(`SELECT b.runId,b.requestId,b.createState,c.mode,c.response,r.state FROM approval_bindings b
        JOIN runs r ON r.runId=b.runId LEFT JOIN continuations c ON c.runId=b.runId AND c.token=b.idempotencyKey
        WHERE b.idempotencyKey=?`).get(key);
            if (!row || !['unsent', 'sent'].includes(String(row.createState)))
                return;
            if ('requestId' in outcome && (row.requestId === null || row.requestId === outcome.requestId)) {
                this.#prepare("UPDATE approval_bindings SET requestId=?,createState='confirmed' WHERE idempotencyKey=?").run(outcome.requestId, key);
                return;
            }
            const refusal = 'reason' in outcome
                ? outcome
                : { status: 'conflict', reason: 'the host returned another request for this key' };
            this.#prepare('UPDATE approval_bindings SET createState=? WHERE idempotencyKey=?').run(refusal.status, key);
            if (row.mode === 'host' && row.response === null && row.state === 'waiting') {
                // Noted like every other answer to a wait, so the resume's age can be read (C1-07).
                this.#prepare("INSERT INTO transitions VALUES(?, '', ?, ?)").run(String(row.runId), this.#now(), 'approval:create-' + refusal.status);
                this.#resume(String(row.runId), {
                    reason: 'result',
                    data: {},
                    failure: `Approval request ${refusal.status === 'conflict' ? 'conflicts with another request' : 'rejected by the host'}: ${refusal.reason}`,
                });
                resumed = true;
            }
        });
        return resumed;
    }
    resolveWait(id, token, reason, data, now) {
        return this.#transaction(() => {
            const wait = this.waitInfo(id);
            if (!wait || this.canceled(id) || wait.token !== token)
                return false;
            const due = Number(wait.dueAt) <= now;
            if ((reason === 'timer' && !due) || (reason === 'event' && wait.mode !== 'event'))
                return false;
            const outcome = due ? (wait.mode === 'time' ? 'time' : 'expired') : reason;
            const json = JSON.stringify({ reason: outcome, data: outcome === 'event' ? data : {} });
            if (outcome === 'event' && Buffer.byteLength(JSON.stringify(data)) > 64 * 1024)
                throw new Error('Resume data exceeds 64 KiB');
            this.#prepare('UPDATE continuations SET response=? WHERE runId=?').run(json, id);
            this.#prepare("UPDATE runs SET state='queued' WHERE runId=? AND state='waiting'").run(id);
            this.#prepare(`INSERT INTO transitions SELECT runId,json_extract(checkpoint,'$.stack[0].nodeId'),?,?
        FROM continuations WHERE runId=?`).run(now, outcome, id);
            return reason === 'timer' || !due;
        });
    }
    dueWaits(now) {
        return this.#prepare("SELECT runId,token FROM continuations WHERE mode IN ('event','time') AND response IS NULL AND dueAt<=?").all(now);
    }
    #append(summary, detail) {
        const json = JSON.stringify(detail);
        this.#prepare('INSERT OR REPLACE INTO history VALUES(?,?,?,?,?,?)').run(summary.workflowId, summary.id, summary.status, summary.startedAt, JSON.stringify(summary), Buffer.byteLength(json) <= this.maxDetailBytes ? json : null);
    }
    compensationInfo(root) {
        const receipt = this.get(root);
        if (!receipt)
            throw new Error('Unknown run');
        const operation = this.#prepare('SELECT id,state FROM compensations WHERE root=?').get(root);
        const steps = this.#prepare(`SELECT s.source,s.priority,s.child,s.status,s.failure,s.reason,r.state AS childState
      FROM compensationSteps s LEFT JOIN runs r ON r.runId=s.child WHERE root=? AND s.result IS NOT NULL ORDER BY priority,s.rowid`).all(root);
        return {
            outcome: receipt.outcome,
            id: operation?.id ?? null,
            state: steps.some((s) => s.childState === 'review') ? 'review' : (operation?.state ?? 'idle'),
            steps,
        };
    }
    #compensationPayload(step) {
        return JSON.stringify([
            {
                json: {
                    input: JSON.parse(String(step.input)),
                    result: JSON.parse(String(step.result)),
                    sourceKey: step.source,
                },
            },
        ]);
    }
    #nextCompensation(root) {
        const step = this.#prepare("SELECT * FROM compensationSteps WHERE root=? AND result IS NOT NULL AND status='pending' ORDER BY priority,rowid LIMIT 1").get(root);
        if (!step) {
            this.#prepare("UPDATE compensations SET state='compensated' WHERE root=?").run(root);
            return;
        }
        const child = this.#admitChild(String(step.workflow), Number(step.revision), this.#compensationPayload(step), root);
        this.#prepare("UPDATE compensationSteps SET child=?,status='running' WHERE source=?").run(child, String(step.source));
    }
    #beginCompensation(root) {
        const id = randomUUID();
        this.#prepare("INSERT INTO compensations VALUES(?,?,'compensating')").run(root, id);
        this.#nextCompensation(root);
        return id;
    }
    compensate(root) {
        return this.#transaction(() => {
            const existing = this.#prepare('SELECT id FROM compensations WHERE root=?').get(root);
            if (existing)
                return String(existing.id);
            if (this.get(root)?.state !== 'finished' || this.inspect(root).uncertain.length)
                throw new Error('Original execution must be settled before compensation');
            if (!this.#prepare('SELECT 1 FROM compensationSteps WHERE root=? AND result IS NOT NULL').get(root))
                throw new Error('No confirmed compensable operation');
            return this.#beginCompensation(root);
        });
    }
    retryCompensation(root, failure) {
        return this.#transaction(() => {
            const step = this.#prepare('SELECT * FROM compensationSteps WHERE root=? AND failure=?').get(root, failure);
            const previous = this.#prepare('SELECT attempt FROM compensationRetries WHERE failure=? AND root=?').get(failure, root);
            if (previous)
                return String(previous.attempt);
            if (!step || step.status !== 'failed')
                throw new Error('No retryable compensation for this failure');
            const attempt = randomUUID();
            const payload = this.#compensationPayload(step);
            this.#prepare("UPDATE runs SET state='queued',startedAt=NULL,stoppedAt=NULL,outcome=NULL,payload=? WHERE runId=?").run(payload, String(step.child));
            this.#prepare("UPDATE compensationSteps SET status='running',reason=NULL WHERE source=?").run(String(step.source));
            this.#prepare("UPDATE compensations SET state='compensating' WHERE root=?").run(root);
            this.#prepare('INSERT INTO compensationRetries VALUES(?,?,?)').run(failure, root, attempt);
            return attempt;
        });
    }
    #settleParallel(parent, node, visit, child, status, error) {
        const id = parent.runId;
        const parts = this.#prepare('SELECT * FROM parallelWork WHERE parent=? ORDER BY start').all(id);
        const state = this.pageState(id, node.id, visit);
        const rows = JSON.parse(String(state.rows));
        const { sumField } = pageConfig(node);
        let total = Number(parts[0].baseTotal);
        for (const part of parts) {
            if (part.status === 'success' && sumField) {
                for (const row of rows.slice(Number(part.start), Number(part.start) + Number(part.length)))
                    total += Number(row[sumField]);
            }
        }
        const length = Number(parts.find((part) => part.child === child).length);
        if (status === 'success')
            this.#prepare('UPDATE pageRuns SET batches=batches+1,items=items+?,total=? WHERE runId=? AND node=? AND visit=?').run(length, total, id, node.id, visit);
        if (parts.some((part) => part.status === 'pending') || this.canceled(id))
            return;
        const failed = parts.find((part) => part.status === 'failed');
        if (failed) {
            const reason = String(failed.failure ?? error);
            if (!parts.some((part) => this.canceled(String(part.child))))
                this.#archivePage(parent, node, visit, reason);
            this.#batchDone(id, node, visit, { reason: 'result', data: {}, failure: reason });
        }
        else {
            const last = parts[parts.length - 1];
            const offset = Number(last.start) + Number(last.length);
            this.#prepare('UPDATE pageRuns SET offset=? WHERE runId=? AND node=? AND visit=?').run(offset, id, node.id, visit);
            if (offset === rows.length)
                this.#advancePage(id, node, visit);
            else
                this.#yieldPage(id);
        }
        this.#prepare('DELETE FROM parallelWork WHERE parent=?').run(id);
    }
    decisionRef(runId) {
        const value = this.#snapshot('SELECT decisionRef FROM runs WHERE runId=?').get(runId)?.decisionRef;
        return typeof value === 'string' ? value : undefined;
    }
    finish(receipt, summary, detail, interrupted = false, decisionRef) {
        this.#transaction(() => {
            // An engine error can also mean that committing the review transition failed.
            // Leave the claim and journal intact so startup can reconcile the external outcome.
            if (this.#prepare("SELECT 1 FROM effects WHERE runId=? AND state='unknown'").get(receipt.runId))
                throw new Error('Cannot finish a run with an uncertain external outcome');
            // A shared effect markRestored held while this run was past its node (ADR 0004 §7) is
            // settled through the run's row once the run has finished.
            this.#prepare(`UPDATE effects SET state='unknown' WHERE runId=? AND state='unsent'
        AND operationKey IN (SELECT key FROM operation_effects WHERE runId=? AND state='unknown')`).run(receipt.runId, receipt.runId);
            // A call reports its child's interruption to the engine as a node failure.
            // The durable receipts retain whether any external result is still uncertain.
            if (!interrupted &&
                receipt.mode !== 'subworkflow' &&
                detail.workflow.nodes.some((n) => !n.disabled && compensationSpec(n))) {
                const uncertainChild = this.#prepare(`WITH RECURSIVE descendants(id) AS (
          SELECT child FROM calls WHERE parent=?
          UNION ALL SELECT c.child FROM calls c JOIN descendants d ON c.parent=d.id
        ) SELECT 1 FROM descendants d JOIN runs r ON r.runId=d.id WHERE r.state='interrupted' LIMIT 1`).get(receipt.runId);
                if (uncertainChild) {
                    interrupted = true;
                    summary.interrupted = true;
                }
            }
            const undo = this.#prepare('SELECT root FROM compensationSteps WHERE child=?').get(receipt.runId);
            if (undo) {
                if (summary.status === 'success') {
                    this.#prepare("UPDATE compensationSteps SET status='done' WHERE child=?").run(receipt.runId);
                    this.#nextCompensation(String(undo.root));
                }
                else {
                    const retryable = summary.status === 'error' &&
                        !this.canceled(receipt.runId) &&
                        !this.#prepare("SELECT 1 FROM effects WHERE runId=? AND state!='unsent'").get(receipt.runId);
                    this.#prepare('UPDATE compensationSteps SET status=?,failure=?,reason=? WHERE child=?').run(retryable ? 'failed' : 'manual', randomUUID(), detail.error?.message ?? summary.status, receipt.runId);
                    this.#prepare("UPDATE compensations SET state='manual' WHERE root=?").run(String(undo.root));
                }
            }
            else if (!interrupted &&
                summary.status === 'error' &&
                !this.canceled(receipt.runId) &&
                this.#prepare('SELECT 1 FROM compensationSteps WHERE root=? AND result IS NOT NULL AND auto=1').get(receipt.runId))
                this.#beginCompensation(receipt.runId);
            if (summary.status === 'error')
                this.#archiveHttp(receipt, detail);
            const parallel = receipt.mode === 'subworkflow' && this.parallelChild(receipt.runId);
            if (parallel) {
                const ok = summary.status === 'success';
                const retry = ok
                    ? null
                    : JSON.stringify({
                        payload: this.#prepare('SELECT payload FROM runs WHERE runId=?').get(receipt.runId).payload,
                        effects: this.#prepare("SELECT key,result FROM effects WHERE runId=? AND state='success'").all(receipt.runId),
                    });
                this.#prepare('UPDATE parallelWork SET status=?,failure=?,retryData=? WHERE child=?').run(ok ? 'success' : 'failed', ok ? null : (detail.error?.message ?? 'Batch ' + summary.status), retry, receipt.runId);
            }
            if (!parallel && receipt.mode === 'subworkflow' && summary.status === 'error') {
                const target = this.#recoverableParent(receipt.runId);
                if (target?.parent.state === 'waiting')
                    this.#archivePage(target.parent, target.node, target.visit, detail.error?.message ?? 'Batch failed', receipt);
            }
            const update = this.#prepare(`UPDATE runs SET state=?,stoppedAt=?,outcome=?,payload=NULL,decisionRef=? WHERE runId=? AND state='running'`).run(interrupted ? 'interrupted' : 'finished', this.#now(), summary.status, decisionRef ?? null, receipt.runId);
            if (!update.changes)
                throw new Error('Run no longer owned');
            this.#prepare('UPDATE recoveryPoints SET outcome=? WHERE runId=? AND attempt IS NOT NULL AND outcome IS NULL').run(summary.status, receipt.runId);
            this.#prepare('DELETE FROM continuations WHERE runId=?').run(receipt.runId);
            this.#prepare('UPDATE pageRuns SET cursor=NULL,next=NULL,rows=NULL,retryAt=NULL WHERE runId=?').run(receipt.runId);
            this.#prepare('DELETE FROM seenCursors WHERE runId=?').run(receipt.runId);
            const transitions = this.transitions(receipt.runId);
            if (transitions.length)
                detail.transitions = transitions;
            // Response bodies are required only while a recorded node can be replayed.
            this.#prepare('UPDATE effects SET result=NULL WHERE runId=?').run(receipt.runId);
            const link = this.#prepare('SELECT * FROM calls WHERE child=?').get(receipt.runId);
            const parent = link && this.get(String(link.parent));
            const settlingCanceledBatch = parent?.state === 'queued' && summary.status === 'success' && this.canceled(parent.runId);
            if (parent && parallel && (parent.state === 'waiting' || parent.state === 'queued')) {
                const node = this.publication(parent.workflowId, parent.revision).workflow.nodes.find((n) => n.id === link.node);
                this.#settleParallel(parent, node, Number(link.visit), receipt.runId, summary.status, detail.error?.message ?? 'Batch failed');
            }
            else if (parent && !parallel && (parent.state === 'waiting' || settlingCanceledBatch)) {
                const returnId = detail.workflow.nodes.find((n) => n.type === 'draflow.return' && !n.disabled)?.id;
                const returned = detail.tasks.filter((t) => t.nodeId === returnId);
                const items = returned.flatMap(({ task }) => (task?.output?.main?.[0] ?? []).map((item, i) => {
                    const links = task?.returnPairing?.[i] ?? [];
                    return { ...item, pairedItem: links.length === 1 ? links[0] : links };
                }));
                const response = { reason: 'result', data: {}, items };
                if (summary.status !== 'success')
                    response.failure = detail.error?.message ?? 'Subworkflow ' + summary.status;
                const node = this.publication(parent.workflowId, parent.revision).workflow.nodes.find((n) => n.id === link.node);
                if (node.type === 'draflow.pages')
                    this.#batchDone(parent.runId, node, Number(link.visit), response);
                else if (!settlingCanceledBatch)
                    this.#resume(parent.runId, response);
            }
            this.#prepare('DELETE FROM parallelWork WHERE parent=?').run(receipt.runId);
            const policy = detail.workflow.settings.saveExecutionData;
            if (link && summary.status !== 'error')
                this.#prepare('DELETE FROM syncWork WHERE child=?').run(receipt.runId);
            if (policy !== 'none' && (policy !== 'error' || summary.status === 'error'))
                this.#append(summary, detail);
        });
    }
    recover() {
        if (this.shared)
            return this.shared.atomic(() => this.#recoverOwned());
        this.#recoverOwned();
    }
    #recoverOwned() {
        this.#purgeRecovery();
        const abandoned = this.shared?.unleasedRuns() ?? this.#prepare("SELECT runId FROM runs WHERE state='running'").all();
        for (const row of abandoned) {
            const r = this.get(String(row.runId));
            if (this.#prepare("SELECT 1 FROM continuations WHERE runId=? AND mode IN ('effect','dispatch','child','pages')").get(r.runId)) {
                const manual = this.#prepare("SELECT 1 FROM effects WHERE runId=? AND (mode='manual' OR EXISTS(SELECT 1 FROM canceledRuns WHERE runId=effects.runId)) AND state='unknown'").get(r.runId);
                this.#prepare('UPDATE runs SET state=? WHERE runId=?').run(manual ? 'review' : 'queued', r.runId);
                if (manual)
                    this.#recordPause(r.runId);
                continue;
            }
            // These validated direct children cannot send before creating their effect checkpoint.
            if ((this.#businessEnabled && r.workflowId.startsWith('business-') && this.isBusinessRun(r.runId)) ||
                this.parallelChild(r.runId) ||
                this.#prepare('SELECT 1 FROM compensationSteps WHERE child=?').get(r.runId)) {
                this.#prepare("UPDATE runs SET state='queued' WHERE runId=?").run(r.runId);
                continue;
            }
            const { workflow } = this.publication(r.workflowId, r.revision);
            this.finish(r, {
                id: r.runId,
                workflowId: r.workflowId,
                workflowName: workflow.name,
                startNodeId: r.triggerNodeId,
                mode: r.mode,
                startedAt: r.startedAt,
                stoppedAt: this.#now(),
                status: 'error',
                interrupted: true,
                executed: 0,
                reused: 0,
            }, {
                workflow,
                tasks: [],
                error: {
                    name: 'InterruptedExecution',
                    message: 'Host stopped during execution. Check external effects before retrying.',
                },
            }, true);
        }
    }
    stats() {
        const row = this.#snapshot(`SELECT COUNT(*) FILTER(WHERE state='queued') AS queued,
      ${this.shared?.clockSql ?? 'NULL'} AS stamp,
      MIN(acceptedAt) FILTER(WHERE state='queued') AS oldest,
      COUNT(*) FILTER(WHERE state='waiting') AS waiting,
      COUNT(*) FILTER(WHERE state='review') AS review,
      COUNT(*) FILTER(WHERE state='interrupted') AS interrupted,
      COUNT(*) FILTER(WHERE state='finished' AND outcome='error') AS failed FROM runs`).get();
        const oldestQueuedMs = row.oldest === null ? 0 : Number(row.stamp ?? this.#now()) - Number(row.oldest);
        return {
            queued: Number(row.queued),
            waiting: Number(row.waiting),
            review: Number(row.review),
            /** Since the oldest queued run was accepted. A resumed run counts from its acceptance too. */
            oldestQueuedMs,
            /**
             * @deprecated The same value as `oldestQueuedMs`, under a name that says otherwise: it
             * measures queued runs, not waits (C1 plan D-C1-5). Kept for existing callers.
             */
            oldestWaitMs: oldestQueuedMs,
            interrupted: Number(row.interrupted),
            failed: Number(row.failed),
        };
    }
    close() {
        this.#db.close();
    }
}
// Compatibility for existing embedders and Phase 4–6 recovery tools.
export { ExecutionLedger as SqliteLedger };
//# sourceMappingURL=sqlite.js.map