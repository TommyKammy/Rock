import { createHash } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { executionLimits, inspectDeterminism, NodeRegistry, } from '@draflow/core';
import { standardNodes, httpRequestNodeV2 } from '@draflow/nodes';
import { approvalNode } from '@draflow/human-task';
import { hostCommandNode } from '@draflow/host-command';
import { hostEventTrigger } from './host-event.js';
export class SqliteDecisionArchive {
    #db;
    constructor(path) {
        // Pre-create private files. SQLite otherwise inherits the process umask.
        if (path !== ':memory:')
            closeSync(openSync(path, 'a', 0o600));
        this.#db = new DatabaseSync(path);
        // Local replicas may briefly contend while inserting a snapshot or pruning.
        this.#db.exec(`PRAGMA busy_timeout=250;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS decisions(digest TEXT PRIMARY KEY, document TEXT NOT NULL, expiresAt INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS decisionExpiry ON decisions(expiresAt)`);
    }
    put(digest, document, expiresAt) {
        this.#db.prepare('INSERT OR IGNORE INTO decisions VALUES(?,?,?)').run(digest, document, expiresAt);
    }
    get(digest) {
        const row = this.#db.prepare('SELECT document FROM decisions WHERE digest=? AND expiresAt>?').get(digest, Date.now());
        return row && String(row.document);
    }
    prune() {
        return this.#db.prepare('DELETE FROM decisions WHERE expiresAt<=?').run(Date.now()).changes;
    }
    close() { this.#db.close(); }
}
export function checkAuditOptions(options) {
    if (!options.buildId.trim() || !Array.isArray(options.workflowIds) ||
        !Number.isSafeInteger(options.retentionMs) || options.retentionMs <= 0 ||
        !Number.isSafeInteger(options.retentionMs + Date.now()) ||
        (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0)))
        throw new Error('Invalid decision audit policy');
}
export function digest(value) { return hashText(JSON.stringify(value)); }
const hashText = (value) => createHash('sha256').update(value).digest('hex');
const limit = (options) => options.maxBytes ?? 4 * 1024 * 1024;
const ruleType = 'draflow.ruleEvaluate';
const stock = new NodeRegistry().registerAll([
    ...standardNodes.filter(n => !['draflow.childInput', 'draflow.call', 'draflow.return', 'draflow.pages'].includes(n.type)),
    approvalNode, hostCommandNode, hostEventTrigger,
]);
/** Use the closed list even for nodes that declare themselves pure. */
export function offlineRegistry(options, workflow, rules) {
    const registry = new NodeRegistry();
    for (const node of workflow.nodes) {
        if (registry.has(node.type, node.typeVersion))
            continue;
        const type = node.type === ruleType ? options.recordedRuleNode?.(rules) : stock.get(node.type, node.typeVersion);
        if (!type || type.type !== node.type || type.version !== node.typeVersion)
            return;
        registry.register(type);
    }
    if (workflow.settings.joinOrder !== 'id-v1' ||
        inspectDeterminism(workflow, registry).some(issue => issue.code !== 'EXTERNAL_RESULT'))
        return;
    for (const node of workflow.nodes) {
        if (node.type === httpRequestNodeV2.type &&
            (node.typeVersion !== 2 || !httpRequestNodeV2.journalMode(node)))
            return;
    }
    return registry;
}
export function httpDigest(node, fingerprint, scope) {
    return digest([node.parameters.delivery, node.parameters.authentication ?? 'none',
        node.credentials?.httpAuth ?? null, fingerprint, scope]);
}
function environment(options, workflow, registry) {
    const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
    return {
        buildId: options.buildId, node: process.version, icu: process.versions.icu, tz: process.versions.tz,
        locale, zone: timeZone,
        implementations: workflow.nodes.map(n => ({
            id: n.id, type: n.type, version: n.typeVersion,
            implementation: registry.require(n.type, n.typeVersion).determinism?.implementationId,
        })),
    };
}
// Preserve execution order and output slots. Durations, run IDs and retries are not business results.
export function decisionSteps(result) {
    return Object.values(result.runData).flat().sort((a, b) => a.executionIndex - b.executionIndex).map(task => ({
        nodeId: task.nodeId, runIndex: task.runIndex, status: task.status,
        input: digest(task.input ?? null), output: digest(task.output ?? null),
        route: Object.entries(task.output ?? {}).map(([port, slots]) => [port, slots.map(slot => slot?.length ?? null)]),
        reasons: task.hints ?? [],
    }));
}
export function readEvidence(options, organization, receipt, workflow, link) {
    if (!link || !options.workflowIds.includes(receipt.workflowId))
        return { reason: 'not-recorded' };
    try {
        const ref = JSON.parse(link);
        if ('reason' in ref)
            return ref;
        if (Date.now() >= ref.expiresAt)
            return { reason: 'expired' };
        const raw = options.archive.get(ref.digest);
        if (raw === undefined)
            return { reason: 'missing' };
        if (Buffer.byteLength(raw) > limit(options))
            return { reason: 'too-large' };
        if (hashText(raw) !== ref.digest)
            return { reason: 'integrity' };
        const doc = JSON.parse(raw);
        if (doc.priorBytes + Buffer.byteLength(raw) > limit(options))
            return { reason: 'too-large' };
        if (doc.version !== 1 || doc.organization !== organization || doc.runId !== receipt.runId ||
            doc.expiresAt !== ref.expiresAt || doc.workflowId !== receipt.workflowId ||
            doc.revision !== receipt.revision || doc.triggerNodeId !== receipt.triggerNodeId ||
            doc.mode !== receipt.mode || doc.eventKeyDigest !== digest(receipt.eventKey) ||
            doc.acceptedAt !== receipt.acceptedAt || doc.workflowDigest !== digest(workflow))
            return { reason: 'integrity' };
        return { evidence: doc, digest: ref.digest };
    }
    catch {
        return { reason: 'storage' };
    }
}
export function sameEnvironment(options, workflow, registry, doc) {
    return digest(doc.effectiveLimits) === digest(executionLimits(workflow.settings, doc.limits)) &&
        digest(doc.environment) === digest(environment(options, workflow, registry));
}
/** One live segment. A checkpoint links the immutable prefix needed after a restart.
 * Evidence failures invalidate the record, never the business operation. */
export class DecisionRecorder {
    options;
    #doc;
    #error = 'unsupported';
    #remaining;
    #written = 0;
    constructor(options, organization, engine, r, workflow, items, saved) {
        this.options = options;
        this.#remaining = limit(options);
        try {
            if (Date.now() >= r.acceptedAt + options.retentionMs)
                return this.#fail('expired');
            const registry = engine.registry;
            const policy = workflow.settings.saveExecutionData;
            if (r.mode === 'subworkflow' || engine.expression || (policy && policy !== 'all') ||
                workflow.nodes.some(n => n.type !== ruleType &&
                    stock.get(n.type, n.typeVersion) !== registry.get(n.type, n.typeVersion)) ||
                !offlineRegistry(options, workflow, []))
                return;
            if (saved) {
                const previous = readEvidence(options, organization, r, workflow, saved.checkpoint.decisionRef);
                if ('reason' in previous)
                    return this.#fail(previous.reason);
                const doc = previous.evidence;
                if (!sameEnvironment(options, workflow, registry, doc) || digest(engine.limits ?? {}) !== digest(doc.limits))
                    return this.#fail('environment');
                if (doc.result || digest(items) !== digest(doc.items))
                    return this.#fail('integrity');
                const bytes = Buffer.byteLength(JSON.stringify(doc));
                this.#written = doc.priorBytes + bytes;
                this.#remaining -= this.#written + bytes;
                if (this.#remaining < 0)
                    return this.#fail('too-large');
                this.#doc = doc;
                if (saved.resume) {
                    const pending = doc.waits.at(-1);
                    const entry = saved.checkpoint.stack[0];
                    if (!pending || pending.response || pending.nodeId !== entry.nodeId || pending.runIndex !== entry.runIndex)
                        return this.#fail('incomplete');
                    this.#capture(saved.resume, response => { pending.response = response; });
                }
            }
            else {
                this.#capture({
                    version: 1, priorBytes: 0, organization, runId: r.runId, workflowId: r.workflowId, revision: r.revision,
                    workflowDigest: digest(workflow), triggerNodeId: r.triggerNodeId, acceptedAt: r.acceptedAt,
                    expiresAt: r.acceptedAt + options.retentionMs, environment: environment(options, workflow, registry),
                    mode: r.mode, eventKeyDigest: digest(r.eventKey),
                    limits: engine.limits ?? {}, effectiveLimits: executionLimits(workflow.settings, engine.limits),
                    items, waits: [], rules: [], decisions: [], http: [],
                }, doc => { this.#doc = doc; });
            }
        }
        catch {
            this.#fail('storage');
        }
    }
    #fail(reason) {
        this.#doc = undefined;
        this.#error = reason;
        return this;
    }
    #capture(value, apply) {
        try {
            const text = JSON.stringify(value);
            this.#remaining -= Buffer.byteLength(text);
            if (this.#remaining < 0) {
                this.#fail('too-large');
                return;
            }
            apply(JSON.parse(text));
        }
        catch {
            this.#fail('storage');
        }
    }
    record(nodeId, runIndex, kind, value) {
        const doc = this.#doc;
        if (doc)
            this.#capture({ nodeId, runIndex, value }, fact => {
                (kind === 'dependency' ? doc.rules : doc.decisions).push(fact);
            });
    }
    journal(state, node, live) {
        const { nodeId, runIndex } = state.stack[0];
        // This journal spans all attempts of one node visit. A retry reads earlier
        // successes from the ledger again, but replay consumes one fact per item.
        const recorded = new Set();
        return async (index, fingerprint, send, scope) => {
            const result = await live(index, fingerprint, send, scope);
            const doc = this.#doc;
            if (doc && !recorded.has(index)) {
                try {
                    const requestDigest = httpDigest(node, fingerprint, scope);
                    this.#capture({ nodeId, runIndex, index, requestDigest, result }, fact => {
                        doc.http.push(fact);
                        recorded.add(index);
                    });
                }
                catch {
                    this.#fail('storage');
                }
            }
            return result;
        };
    }
    suspend(state, request) {
        const doc = this.#doc;
        const { nodeId, runIndex } = state.stack[0];
        if (doc)
            this.#capture({ nodeId, runIndex, request }, wait => doc.waits.push(wait));
        return this.save();
    }
    save(result) {
        const doc = this.#doc;
        if (!doc)
            return JSON.stringify({ reason: this.#error });
        try {
            if (Date.now() >= doc.expiresAt)
                return JSON.stringify({ reason: 'expired' });
            if (result) {
                const steps = decisionSteps(result);
                if (result.status !== 'success' || steps.some(s => s.status !== 'success') ||
                    doc.waits.some(w => !w.response))
                    return JSON.stringify({ reason: 'incomplete' });
                doc.result = { startedAt: result.startedAt, steps };
            }
            // Count every prefix as well as the final record. Repeated waits cannot
            // turn one bounded event into an unbounded sequence of retained copies.
            doc.priorBytes = this.#written;
            const raw = JSON.stringify(doc);
            this.#written += Buffer.byteLength(raw);
            if (this.#written > limit(this.options)) {
                this.#fail('too-large');
                return JSON.stringify({ reason: this.#error });
            }
            const digest = hashText(raw);
            this.options.archive.put(digest, raw, doc.expiresAt);
            return JSON.stringify({ digest, expiresAt: doc.expiresAt });
        }
        catch {
            this.#fail('storage');
            return JSON.stringify({ reason: this.#error });
        }
    }
}
//# sourceMappingURL=decision-audit.js.map