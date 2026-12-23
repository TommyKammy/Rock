import { checkAuditOptions, DecisionRecorder, readEvidence } from './decision-audit.js';
import { compareDecision } from './decision-replay.js';
import { OwnershipLost } from './postgres.js';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { isPlainObject, parseWorkflow } from '@draflow/core';
import { APPROVAL_DECISION_FIELDS, isApprovalId, parseApprovalDecision, } from '@draflow/human-task';
import { APPROVAL_QUERY_BATCH } from './approval.js';
import { HOST_COMMAND_BATCH } from './host-command.js';
import { parseHostCommandOutcome } from '@draflow/host-command';
import { MemoryRuntime } from '@draflow/runtime';
import { ReadDeferred, ReadThrottled, sharedRateLimit, previewGrantCheck, serverHttp, } from './http-auth.js';
import { compensationSpec } from './compensation.js';
import { hasOperationKey } from './operation-effects.js';
import { compareWorkflows, previewWorkflow, webhookPath } from './preview.js';
import { pageConfig, readPage, retryTime } from './pages.js';
import { latestDue, nextTime, scheduleFor } from './schedule.js';
import { executionTasks, QueueFull, ExecutionLedger, } from './sqlite.js';
export class WebhookGone extends Error {
}
/**
 * How long after an approval wait starts, and after each pending answer, the host queries
 * the request (H1a-04). Decisions normally arrive as events; the query only recovers one
 * that never did, so a day is enough.
 */
const DEFAULT_APPROVAL_QUERY_MS = 86_400_000;
/** Longest wait for one approval port call before its outcome counts as unknown. */
const APPROVAL_CALL_TIMEOUT_MS = 30_000;
/** Longest pause between attempts of the same approval port call. */
const MAX_APPROVAL_RETRY_MS = 60_000;
/** Longest timer the approval sweep arms; it re-arms after that. */
const MAX_APPROVAL_SWEEP_DELAY_MS = 3_600_000;
/** Longest refusal reason kept in a run's error. */
const MAX_APPROVAL_REASON_LENGTH = 500;
/** Reads an own data property without running a getter. */
function own(value, key) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}
/** Reads the decision fields of `value` (seven, and `reason` when present), ignoring anything else, and checks them. */
function readDecision(value) {
    if (!isPlainObject(value))
        return { ok: false, reason: 'Expected a decision object' };
    const picked = Object.fromEntries(APPROVAL_DECISION_FIELDS.filter((key) => Object.hasOwn(value, key)).map((key) => [key, own(value, key)]));
    return parseApprovalDecision(picked);
}
/**
 * Reads only the fields Draflow uses from a decision event. Anything else the host put in
 * it, such as answers or approver details, is never read (H-A11).
 */
function readDecisionEvent(event) {
    if (!isPlainObject(event))
        throw new TypeError('Expected an approval decision event object');
    const organization = own(event, 'organization');
    const eventId = own(event, 'eventId');
    const decision = own(event, 'decision');
    if (typeof organization !== 'string' || organization === '')
        throw new TypeError('Expected an organization');
    if (!isApprovalId(eventId))
        throw new TypeError('Expected an event ID of at most 256 characters');
    if (!isPlainObject(decision))
        throw new TypeError('Expected a decision object');
    const parsed = readDecision(decision);
    if (!parsed.ok)
        throw new TypeError(`Invalid approval decision: ${parsed.reason}`);
    return { organization, eventId, decision: parsed.decision };
}
/** A query answer the host's port returned, or undefined when it is unreadable. */
function approvalQueryOutcome(value) {
    if (!isPlainObject(value))
        return undefined;
    if (value.status === 'pending' || value.status === 'unknown')
        return { status: value.status };
    if (value.status !== 'terminal')
        return undefined;
    const parsed = readDecision(value.decision);
    return parsed.ok ? { status: 'terminal', decision: parsed.decision } : undefined;
}
/** A cancel answer the host's port returned, or undefined when it is unreadable. */
function approvalCancelOutcome(value) {
    if (!isPlainObject(value))
        return undefined;
    if (value.status === 'canceled')
        return { status: 'canceled' };
    if (value.status !== 'alreadyTerminal')
        return undefined;
    const parsed = readDecision(value.decision);
    return parsed.ok ? { status: 'alreadyTerminal', decision: parsed.decision } : undefined;
}
/** The idempotency key of a request's cancel: fixed by its create key, distinct from it. */
function approvalCancelKey(key) {
    return createHash('sha256').update(JSON.stringify(['cancel', key])).digest('hex');
}
/** Checks what the host's port returned. Anything else counts as an unknown outcome. */
function approvalCreateOutcome(value) {
    if (!isPlainObject(value))
        return undefined;
    const { status, requestId } = value;
    if ((status === 'created' || status === 'existing') && isApprovalId(requestId))
        return { status, requestId };
    if ((value.status === 'conflict' || value.status === 'rejected') && typeof value.reason === 'string')
        return { status: value.status, reason: value.reason.slice(0, MAX_APPROVAL_REASON_LENGTH) };
    return undefined;
}
export class NodeHost {
    options;
    #ledger;
    #httpAuth;
    #engine;
    #operatorEffects;
    #capacity;
    #ttl;
    #scheduleClock;
    #cancelSchedule;
    #stopping = false;
    #closed = false;
    #active = new Map();
    #parallel = new Set();
    #parallelLimit;
    #latestCooldown = 0;
    #poll;
    #worker;
    #fault;
    /** SQLite has one dispatcher. PostgreSQL workers share their backoff in the ledger. */
    #hostRetry = new Map();
    #hostStop = new AbortController();
    #hostPass;
    #sweeping = false;
    #hostAgain = false;
    #cancelHostRetry;
    constructor(path, options) {
        this.options = options;
        if (options.decisionAudit)
            checkAuditOptions(options.decisionAudit);
        this.#scheduleClock = options.scheduleClock ?? {
            now: () => this.#ledger?.shared?.now() ?? Date.now(),
            arm(callback, delay) {
                const timer = setTimeout(callback, delay);
                return () => clearTimeout(timer);
            },
        };
        this.#parallelLimit = options.maxParallelBatches ?? 4;
        if (!Number.isSafeInteger(this.#parallelLimit) || this.#parallelLimit < 1 || this.#parallelLimit > 32)
            throw new RangeError('Invalid host batch concurrency');
        this.#capacity = options.capacity ?? 100;
        this.#ttl = options.dedupMs ?? 86_400_000;
        const budget = options.maxDetailBytes ?? 4 * 1024 * 1024;
        for (const n of [this.#capacity, this.#ttl, budget, options.maxCallDepth ?? 8]) {
            if (!Number.isSafeInteger(n) || n < 0)
                throw new RangeError('Invalid host limit');
        }
        const approvalQueryMs = options.approvalQueryMs ?? DEFAULT_APPROVAL_QUERY_MS;
        if (!Number.isSafeInteger(approvalQueryMs) || approvalQueryMs < 1)
            throw new RangeError('Invalid approval query interval');
        if (options.organization && options.shared && options.organization !== options.shared.organization)
            throw Error('Ledger organization mismatch');
        const organization = options.shared?.organization ?? options.organization;
        if (options.businessOnly && (!organization || !options.prepareBusiness))
            throw Error('A business worker requires an organization and preparation callback');
        if (organization && options.httpAuth && options.httpAuth.organization !== organization)
            throw Error('HTTP credentials belong to a different organization');
        const fetchFn = options.fetch ?? fetch;
        const transport = (url, init) => {
            if (this.#ledger.shared) {
                this.#ledger.shared.checkDispatch();
                const token = this.#ledger.shared.lease.getStore();
                if (token && this.#ledger.canceled(token.id))
                    throw Error('Run canceled');
            }
            return fetchFn(url, init);
        };
        this.#httpAuth = organization && options.httpAuth
            ? {
                get grants() {
                    return options.httpAuth.grants;
                },
                currentVersion: (id) => {
                    const access = this.#ledger.operators.credentialAccess(id);
                    if (access?.enabled === 0)
                        return null;
                    if (access?.version != null && !this.credentialVersions(id).includes(String(access.version)))
                        return null;
                    return access?.version == null ? undefined : String(access.version);
                },
                resolve: (id, version) => options.httpAuth.resolve(id, version),
            }
            : options.httpAuth;
        this.#engine = {
            ...options,
            fetch: transport,
            credentialFetch: serverHttp(transport, options.maxHttpResponseBytes ?? 1024 * 1024, this.#httpAuth, () => this.options.shared || this.#latestCooldown > this.#scheduleClock.now()
                ? this.#rateGate()
                : undefined),
        };
        this.#ledger = new ExecutionLedger(path, budget, options.maxCallDepth ?? 8, options.shared, options.organization, options.approvals !== undefined ? approvalQueryMs : undefined, options.commands !== undefined);
        if (this.#ledger.shared)
            this.#ledger.shared.onDisconnect = () => this.#workerFailed(new Error('PostgreSQL session disconnected'));
        try {
            this.#latestCooldown = this.#ledger.latestCooldown();
            if (this.#executes())
                this.#ledger.recover();
            const checked = new Set();
            for (const row of this.#ledger.requiredPublications(this.#executionLane(), !!options.executeBusiness)) {
                this.#checkPublication(this.#ledger.publication(String(row.workflowId), Number(row.revision)), checked);
            }
            if (options.shared && options.shared.role !== 'intake') {
                const shared = this.#ledger.shared;
                const every = Math.min(options.shared.pollMs ?? 250, Math.floor(shared.leaseMs / 3));
                // Announce liveness before taking work, as the SQLite host does. Otherwise a run this
                // worker finishes before its first poll leaves the operator monitor seeing a stale
                // heartbeat with no active run, so the lost-worker alert moves off that run and its
                // recovery is never reported for it.
                if (this.#executes())
                    shared.heartbeat();
                this.#poll = setInterval(() => {
                    if (this.#fault || (this.#stopping && !this.#active.size))
                        return;
                    try {
                        if (this.#executes()) {
                            shared.heartbeat();
                            if (!this.#stopping)
                                this.#ledger.recover();
                            for (const [id, controller] of this.#active) {
                                if (this.#ledger.canceled(id) || !shared.ownsLiveRun(id))
                                    controller.abort();
                            }
                            if (!this.#stopping)
                                this.#wake();
                            // Another worker may have stopped between saving a binding and sending it.
                            if (!this.#stopping)
                                this.#sweepHost();
                        }
                        if (!this.#stopping && this.#schedules())
                            this.#tickSchedules();
                    }
                    catch (error) {
                        this.#workerFailed(error);
                    }
                }, every);
            }
            if (organization && !options.shared) {
                const beat = () => this.#ledger.operators.heartbeat('sqlite');
                beat();
                this.#poll = setInterval(beat, 1000);
                this.#poll.unref();
            }
            this.#armSchedules();
            this.#wake();
            // Bindings saved before a stop may still need their create request (ADR 0003 §5).
            this.#sweepHost();
        }
        catch (error) {
            this.#ledger.close();
            throw error;
        }
    }
    acceptBusiness(delivery) {
        this.#ready();
        if (!this.organization || delivery.organization !== this.organization)
            throw Error('Business organization mismatch');
        const run = this.#ledger.acceptBusiness(delivery, this.#capacity, (workflow) => this.publish(workflow));
        this.#wake();
        return run;
    }
    get organization() {
        return this.options.shared?.organization ?? this.options.organization;
    }
    /**
     * Accepts a decision the host has committed for an approval request (ADR 0003 §6). The
     * host's delivery loop calls it, as it does `acceptBusiness`. The run waiting on the
     * request resumes into the decision's branch once; a decision that arrives before the
     * wait is held for it. Mismatches, conflicts and other organizations' events resume
     * nothing. Every event is recorded in the operator audit under its event ID, so
     * redelivery is safe. Throws only for a malformed event or a host without approvals.
     */
    acceptApprovalDecision(event) {
        this.#ready();
        if (!this.options.approvals)
            throw new Error('This host does not handle approval decisions');
        const { organization, eventId, decision } = readDecisionEvent(event);
        const outcome = this.#ledger.acceptApprovalDecision(organization, eventId, decision, this.#scheduleClock.now());
        if (outcome.status === 'resumed' && !outcome.duplicate)
            this.#wake();
        return outcome;
    }
    recordOperatorAlerts(evaluate) {
        if (!this.organization)
            throw Error('Organization required');
        return this.#ledger.operators.recordAlerts(this.organization, evaluate);
    }
    operatorMetrics() {
        return this.#ledger.operators.metrics();
    }
    credentialVersions(id) {
        const profiles = this.options.httpAuth?.versions;
        return profiles && Object.hasOwn(profiles, id) ? (profiles[id] ?? []) : [];
    }
    get credentialIds() {
        return (this.options.httpAuth?.grants ?? []).map((g) => g.id);
    }
    operate(identity, command) {
        this.#ready();
        const effects = { commit: [], rollback: [] };
        this.#operatorEffects = effects;
        let result;
        try {
            result = this.#ledger.operators.execute(this, identity, command);
        }
        catch (error) {
            for (const undo of effects.rollback)
                undo();
            throw error;
        }
        finally {
            this.#operatorEffects = undefined;
        }
        for (const apply of effects.commit)
            apply();
        return result;
    }
    get history() {
        return this.#ledger.history;
    }
    historyPage(query) {
        return this.#ledger.historyPage(query);
    }
    pruneHistory(policy) {
        this.#ready();
        return this.#ledger.pruneHistory(policy);
    }
    receipt(runId) {
        return this.#ledger.get(runId);
    }
    /** Trusted host only. Contains private event data and recorded external responses. */
    decisionEvidence(runId) {
        const options = this.options.decisionAudit;
        const receipt = this.receipt(runId);
        if (!receipt || !options || !options.workflowIds.includes(receipt.workflowId))
            return { reason: 'not-recorded' };
        const { workflow } = this.#ledger.publication(receipt.workflowId, receipt.revision);
        return readEvidence(options, this.organization ?? null, receipt, workflow, this.#ledger.decisionRef(runId));
    }
    /** Compares against the original publication by default, never the active revision. */
    async replayDecision(runId, revision) {
        try {
            const record = this.decisionEvidence(runId);
            if ('reason' in record)
                return { status: 'unavailable', reason: record.reason };
            const receipt = this.receipt(runId);
            const original = this.#ledger.publication(receipt.workflowId, receipt.revision).workflow;
            const target = revision ?? receipt.revision;
            const candidate = this.#ledger.publication(receipt.workflowId, target).workflow;
            return await compareDecision(this.options.decisionAudit, receipt, original, candidate, target, record.evidence);
        }
        catch {
            return { status: 'unavailable', reason: 'missing' };
        }
    }
    cancel(runId) {
        this.#ready();
        const ids = this.#ledger.cancelTree(runId);
        const abort = () => {
            for (const id of ids)
                this.#active.get(id)?.abort();
            // A canceled approval wait's request is canceled at the host too (ADR 0003 §7).
            this.#sweepHost();
        };
        if (this.#operatorEffects)
            this.#operatorEffects.commit.push(abort);
        else
            abort();
        if (ids.length)
            this.#wake();
        return ids.length > 0;
    }
    inspect(runId) {
        return this.#ledger.inspect(runId);
    }
    progress(runId) {
        return this.#ledger.progress(runId);
    }
    relations(runId) {
        return this.#ledger.relations(runId);
    }
    effects(runId) {
        return this.#ledger.effects(runId);
    }
    withinKeyedRetryWindow(runId, item) {
        return this.#ledger.withinKeyedRetryWindow(runId, item);
    }
    /** Whether a keyed retry of this unknown effect is allowed (see `reconcile`). */
    canRetryKeyed(runId, key) {
        return this.#ledger.canRetryKeyed(runId, key);
    }
    redrive(runId, failureId) {
        this.#ready();
        const point = this.#ledger.recoveryInfo(runId).find((p) => p.failure === failureId);
        if (point?.attempt)
            return String(point.attempt);
        const receipt = this.#ledger.get(runId);
        if (point?.retained && receipt)
            this.#checkPublication(this.#ledger.publication(receipt.workflowId, receipt.revision));
        const attempt = this.#ledger.redrive(runId, failureId, this.#scheduleClock.now());
        this.#wake();
        return attempt;
    }
    compensate(runId) {
        this.#ready();
        const receipt = this.#ledger.get(runId);
        if (receipt)
            this.#checkPublication(this.#ledger.publication(receipt.workflowId, receipt.revision));
        const id = this.#ledger.compensate(runId);
        this.#wake();
        return id;
    }
    compensationInfo(runId) {
        return this.#ledger.compensationInfo(runId);
    }
    retryCompensation(runId, failureId) {
        this.#ready();
        const id = this.#ledger.retryCompensation(runId, failureId);
        this.#wake();
        return id;
    }
    recoveryInfo(runId) {
        return this.#ledger.recoveryInfo(runId);
    }
    resetSync(workflowId, nodeId, scope) {
        this.#ready();
        const reset = this.#ledger.resetSync(workflowId, nodeId, scope);
        this.#wake();
        return reset;
    }
    reconcile(runId, key, decision, result = {}) {
        this.#ready();
        if (!isPlainObject(result))
            throw new Error('Expected a JSON object');
        const changed = this.#ledger.reconcile(runId, key, decision, result);
        if (changed)
            this.#wake();
        return changed;
    }
    waitInfo(runId) {
        return this.#ledger.waitInfo(runId);
    }
    isWaitDue(dueAt) {
        return dueAt <= this.#scheduleClock.now();
    }
    /** A host command row by its ID, if this host runs commands (ADR 0004 §2). */
    hostCommand(commandId) {
        return this.#ledger.hostCommand(commandId);
    }
    /** The approval binding attached to a run, if any (ADR 0003). */
    approvalBinding(runId) {
        return this.#ledger.approvalBinding(runId);
    }
    transitions(runId) {
        return this.#ledger.transitions(runId);
    }
    resolveWait(runId, token, reason, data = {}) {
        this.#ready();
        if (!['event', 'canceled'].includes(reason) || !isPlainObject(data))
            throw new Error('Invalid wait response');
        const accepted = this.#ledger.resolveWait(runId, token, reason, data, this.#scheduleClock.now());
        // Consuming a wait can only remove a deadline. The existing timer may wake
        // early, but cannot miss an earlier deadline or invalidate a committed reply.
        this.#wake();
        return accepted;
    }
    byEvent(id, trigger, key, source) {
        return this.#ledger.byEvent(id, trigger, key, source);
    }
    stats() {
        return this.#ledger.stats();
    }
    #ready() {
        if (this.#fault)
            throw this.#fault;
        if (this.#stopping)
            throw new Error('Host stopping');
    }
    publicationDraft(input) {
        const workflow = parseWorkflow(input);
        const runtime = new MemoryRuntime(this.#engine);
        runtime.saveDraft(workflow);
        return runtime.publish(workflow.id).workflow;
    }
    previewDraft(workflow) {
        this.#ready();
        const draft = this.publicationDraft(workflow);
        this.#ledger.validateTargets(draft);
        return draft;
    }
    previewPublication(workflow) {
        return previewWorkflow(this.previewDraft(workflow), this.options.registry, (id, revision) => this.#ledger.publication(id, revision).workflow);
    }
    checkHttpGrants(workflow) {
        return previewWorkflow(this.previewDraft(workflow), this.options.registry, (id, revision) => this.#ledger.publication(id, revision).workflow, undefined, previewGrantCheck(this.#httpAuth));
    }
    publicationComparison(workflow, check) {
        const draft = this.previewDraft(workflow);
        const { revision, registration } = this.#ledger.reviewBaseline(draft.id);
        const load = (id, rev) => this.#ledger.publication(id, rev).workflow;
        const active = revision === null ? null : load(draft.id, revision);
        const changes = compareWorkflows(active, draft, this.options.registry, load, check);
        return { draft, registration, report: { workflowId: draft.id, workflowName: draft.name, activeRevision: revision, changes } };
    }
    compareHttpGrants(workflow) {
        return this.publicationComparison(workflow, previewGrantCheck(this.#httpAuth)).report;
    }
    comparePublication(workflow) {
        const { draft, registration, report } = this.publicationComparison(workflow);
        const review = createHash('sha256')
            .update(JSON.stringify([this.organization, report.activeRevision, registration, draft, report.changes]))
            .digest('hex');
        return { ...report, review };
    }
    publish(workflow) {
        this.#ready();
        return this.#ledger.publish(this.publicationDraft(workflow));
    }
    canRestorePublication(workflowId, revision) {
        return !this.#publicationError(this.#ledger.publication(workflowId, revision));
    }
    #checkPublication(publication, checked = new Set()) {
        const error = this.#publicationError(publication, checked);
        if (error)
            throw error;
    }
    #publicationError(publication, checked = new Set()) {
        const key = JSON.stringify([publication.workflow.id, publication.revision]);
        if (checked.has(key))
            return;
        try {
            new MemoryRuntime(this.#engine).restore(publication);
        }
        catch (error) {
            if (error instanceof Error)
                return error;
            throw error;
        }
        checked.add(key);
        for (const node of publication.workflow.nodes) {
            if (node.disabled)
                continue;
            const undo = compensationSpec(node);
            if (undo) {
                const error = this.#publicationError(this.#ledger.publication(undo.workflowId, undo.revision), checked);
                if (error)
                    return error;
            }
            if (node.type !== 'draflow.call' && node.type !== 'draflow.pages')
                continue;
            const { workflowId, revision } = node.parameters;
            const error = this.#publicationError(this.#ledger.publication(String(workflowId), Number(revision)), checked);
            if (error)
                return error;
        }
    }
    activate(id, revision) {
        this.#ready();
        const publication = this.#ledger.publication(id, revision);
        this.#checkPublication(publication);
        const routes = publication.workflow.nodes
            .filter((n) => !n.disabled && n.type === 'draflow.webhook')
            .map((node) => ({ path: webhookPath(node), triggerNodeId: node.id }));
        const now = this.#scheduleClock.now();
        const schedules = publication.workflow.nodes
            .filter((n) => !n.disabled && n.type === 'draflow.schedule')
            .map((node) => {
            const spec = scheduleFor(node);
            return { triggerNodeId: node.id, spec, nextAt: nextTime(spec, now) };
        });
        this.#updateRegistration((prepare) => this.#ledger.activate(id, revision, routes, schedules, prepare));
    }
    listenTest(workflow, triggerNodeId, ttlMs = 60_000) {
        this.#ready();
        if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 86_400_000)
            throw new Error('Invalid test URL lifetime');
        const token = randomUUID();
        const path = '/webhook-test/' + token;
        const workflowId = 'webhook-test-' + token;
        const snapshot = this.publicationDraft({ ...workflow, id: workflowId });
        if (!snapshot.nodes.some((n) => n.id === triggerNodeId && n.type === 'draflow.webhook' && !n.disabled)) {
            throw new Error('Expected an enabled Webhook node');
        }
        const expiresAt = (this.#ledger.shared?.now() ?? Date.now()) + ttlMs;
        this.#ledger.registerTestWebhook(path, snapshot, triggerNodeId, expiresAt);
        return { path, workflowId, expiresAt };
    }
    webhook(path) {
        this.#ready();
        return this.#ledger.webhook(path);
    }
    acceptWebhook(path, target, event) {
        this.#ready();
        const runId = this.#ledger.accept(target.workflowId, target.triggerNodeId, { ...event, mode: 'webhook' }, this.#capacity, this.#ttl, () => {
            const current = this.webhook(path);
            if (!current ||
                current.registration !== target.registration ||
                current.workflowId !== target.workflowId ||
                current.revision !== target.revision ||
                current.triggerNodeId !== target.triggerNodeId)
                throw new WebhookGone();
            if (path.startsWith('/webhook-test/'))
                this.#ledger.retainTestSnapshot(path, target.workflowId);
            if (event.key !== undefined)
                return this.#ledger.publication(target.workflowId, target.revision).workflow.settings.determinism === 'strict';
        }, target.revision);
        this.#wake();
        return runId;
    }
    deactivate(id) {
        this.#ready();
        this.#updateRegistration((prepare) => this.#ledger.deactivate(id, prepare));
    }
    /**
     * Queues a run for an active workflow's trigger. A run with the same event key is
     * returned instead while it is unfinished and for `dedupMs` after; with `keepKey`, for
     * as long as the ledger keeps the run. Use it for a host's queue, which redelivers an
     * event it never saw confirmed however late that is. verifyContent compares JSON
     * on redelivery. operationEvent reserves a permanent organization-wide key for
     * the WorkflowWorker's operation.requested queue, independent of route changes.
     */
    accept(id, trigger, event, options = {}) {
        this.#ready();
        if ((options.keepKey || options.verifyContent || options.operationEvent) && event.key === undefined)
            throw new Error('Keeping a key requires an event key');
        if (event.key !== undefined && typeof event.key !== 'string')
            throw new Error('Expected a string event key');
        if (event.mode !== undefined && event.mode !== 'trigger' && event.mode !== 'webhook') {
            throw new Error('Expected trigger or webhook mode');
        }
        if (!Array.isArray(event.items))
            throw new Error('Expected event items');
        for (const item of event.items) {
            if (!isPlainObject(item) || !isPlainObject(item.json))
                throw new Error('Expected an item with a JSON object');
        }
        const ttl = options.keepKey || options.operationEvent ? 'forever' : this.#ttl;
        const runId = this.#ledger.accept(id, trigger, event, this.#capacity, ttl, (revision) => {
            const { workflow } = this.#ledger.publication(id, revision);
            const node = workflow.nodes.find((node) => node.id === trigger);
            if (!node ||
                node.type === 'draflow.childInput' ||
                node.disabled ||
                this.options.registry.require(node.type, node.typeVersion).meta.category !== 'trigger') {
                throw new Error(`Unknown active trigger: ${trigger}`);
            }
            return options.verifyContent || workflow.settings.determinism === 'strict';
        }, undefined, options.operationEvent);
        this.#wake();
        return runId;
    }
    #updateRegistration(change) {
        let cancelPrepared;
        try {
            // Read the transaction's schedule and keep the current timer live until COMMIT.
            if (!change(() => {
                cancelPrepared = this.#prepareScheduleTimer();
            }))
                return;
        }
        catch (error) {
            cancelPrepared?.();
            throw error;
        }
        const install = () => {
            this.#cancelSchedule?.();
            this.#cancelSchedule = cancelPrepared;
        };
        if (this.#operatorEffects) {
            this.#operatorEffects.commit.push(install);
            if (cancelPrepared)
                this.#operatorEffects.rollback.push(cancelPrepared);
        }
        else
            install();
    }
    #prepareScheduleTimer(minDelay = 0) {
        if (this.options.shared || this.options.businessOnly)
            return;
        const next = this.#ledger.nextScheduleTime();
        if (next === undefined)
            return;
        // Recheck long waits periodically in case the wall clock moves.
        const delay = Math.max(minDelay, Math.min(60_000, next - this.#scheduleClock.now()));
        return this.#scheduleClock.arm(() => this.#tickSchedules(), delay);
    }
    #executionLane() {
        return this.options.businessOnly ? 'business' : this.options.prepareBusiness ? 'all' : 'ordinary';
    }
    #executes() {
        return !['intake', 'scheduler'].includes(this.options.shared?.role ?? 'all');
    }
    #schedules() {
        return !this.options.businessOnly && !['intake', 'worker'].includes(this.options.shared?.role ?? 'all');
    }
    #armSchedules(minDelay = 0) {
        if (this.options.shared || this.options.businessOnly)
            return; // Every scheduler polls the durable due times.
        const cancel = this.#prepareScheduleTimer(minDelay);
        this.#cancelSchedule?.();
        this.#cancelSchedule = cancel;
    }
    #tickSchedules() {
        if (this.#stopping || this.#fault)
            return;
        try {
            const now = this.#ledger.shared?.now() ?? this.#scheduleClock.now();
            if (this.#ledger.wakeRetries(now))
                this.#wake();
            for (const row of this.#ledger.dueWaits(now)) {
                this.#ledger.resolveWait(String(row.runId), String(row.token), 'timer', {}, now);
                this.#wake();
            }
            for (const row of this.#ledger.dueSchedules(now)) {
                const due = latestDue(row.spec, row.nextAt, now);
                this.#ledger.acceptSchedule(row.workflowId, row.triggerNodeId, due, nextTime(row.spec, due), this.#capacity, row);
                this.#wake();
            }
            this.#armSchedules();
        }
        catch (error) {
            if (error instanceof QueueFull)
                this.#armSchedules(1000);
            else
                this.#workerFailed(error);
        }
    }
    #workerFailed(error) {
        if (this.#fault)
            return;
        this.#cancelSchedule?.();
        this.#fault = new Error('Worker stopped', { cause: error });
        this.options.onWorkerError?.(this.#fault);
    }
    #wake() {
        if (this.#worker || !this.#executes())
            return;
        this.#worker = this.#drain().catch((error) => {
            // A failed completion commit leaves the durable claim intact for recovery.
            this.#workerFailed(error);
        });
    }
    #rateGate() {
        const clock = this.#scheduleClock;
        const shared = this.#ledger.shared;
        return {
            ...(shared && {
                reserve: (target) => {
                    const localHold = this.#latestCooldown > clock.now() ? this.#ledger.rateLimit(target) - clock.now() : 0;
                    return localHold > 0 ? { delay: localHold } : shared.reserveTarget(target);
                },
            }),
            remaining: (target) => this.#ledger.rateLimit(target) - clock.now(),
            hold: (target, header) => {
                const until = Math.min(Number.MAX_SAFE_INTEGER, retryTime(header, shared?.now() ?? clock.now(), 1));
                if (shared) {
                    shared.holdTarget(target, until);
                    return;
                }
                this.#ledger.holdRate(target, until);
                this.#latestCooldown = Math.max(this.#latestCooldown, until);
            },
            wait: (ms, signal) => new Promise((resolve, reject) => {
                signal?.throwIfAborted();
                const cancel = clock.arm(() => {
                    signal?.removeEventListener('abort', abort);
                    resolve();
                }, Math.min(ms, 60000));
                const abort = () => {
                    cancel();
                    reject(signal?.reason);
                };
                signal?.addEventListener('abort', abort, { once: true });
            }),
        };
    }
    #withRateLimit(action) {
        return sharedRateLimit.run(this.#rateGate(), action);
    }
    async #drain() {
        while (true) {
            await yieldToHost();
            if (this.#stopping || this.#fault)
                return;
            const job = this.#ledger.claim(this.#parallel.size < this.#parallelLimit, this.#parallelLimit, this.#executionLane(), !!this.options.executeBusiness);
            if (!job) {
                this.#worker = undefined;
                return;
            }
            const id = job.receipt.runId;
            const controller = new AbortController();
            this.#active.set(id, controller);
            const parallel = this.#ledger.parallelChild(id);
            const run = () => this.#runJob(job, controller);
            const invoke = () => (parallel ? this.#withRateLimit(run) : run());
            const shared = this.#ledger.shared;
            const executing = shared ? shared.lease.run({ id, generation: job.generation }, invoke) : invoke();
            const task = executing
                .catch((error) => {
                if (!(error instanceof OwnershipLost))
                    throw error;
            })
                .finally(() => {
                if (this.#active.get(id) === controller)
                    this.#active.delete(id);
            });
            if (parallel) {
                const pending = task
                    .catch((error) => this.#workerFailed(error))
                    .finally(() => {
                    this.#parallel.delete(pending);
                    if (!this.#stopping && !this.#fault)
                        this.#wake();
                });
                this.#parallel.add(pending);
            }
            else
                await task;
        }
    }
    async #runJob(job, controller) {
        const { receipt: r } = job;
        let items = job.items;
        let effectConfirmed = false;
        if (this.#ledger.canceled(r.runId) && !this.#ledger.businessStarted(r.runId)) {
            this.#ledger.finishCanceled(r);
            return;
        }
        const publication = this.#ledger.publication(r.workflowId, r.revision);
        if (this.organization && r.workflowId.startsWith('business-') && this.#ledger.isBusinessRun(r.runId)) {
            const context = items[0].json;
            const args = [
                this.organization,
                String(context.event),
                String(context.rule),
                r.runId,
                String(context.project),
                Number(context.revision),
            ];
            let decision;
            if (this.organization === context.organization && context.apply === true) {
                const canStart = () => {
                    this.#ledger.shared?.checkDispatch();
                    return !controller.signal.aborted && !this.#ledger.canceled(r.runId);
                };
                const lookup = async () => {
                    if (!this.options.lookupBusinessReceipt)
                        return this.options.executeBusiness?.(...args, true, canStart);
                    const [organization, event, rule, run, project, revision] = args;
                    const receipt = await this.options.lookupBusinessReceipt({ organization, event, rule, run, project, revision });
                    switch (receipt?.status) {
                        case 'absent':
                            return { status: this.#ledger.canceled(run) ? 'canceled' : 'review' };
                        case 'applied':
                        case 'skipped':
                        case 'conflict':
                        case 'denied':
                            return { status: receipt.status };
                        default:
                            return { status: 'review' };
                    }
                };
                while (canStart()) {
                    const attempt = this.#ledger.nextBusinessAttempt(r.runId);
                    const probe = attempt > 3;
                    try {
                        decision = probe ? await lookup() : await this.options.executeBusiness?.(...args, false, canStart);
                        break;
                    }
                    catch (error) {
                        if (error instanceof OwnershipLost)
                            throw error;
                        if (probe) {
                            decision = { status: 'review' };
                            break;
                        }
                        await new Promise((done) => setTimeout(done, 50 * attempt));
                    }
                }
                if (this.#ledger.canceled(r.runId) && !decision) {
                    try {
                        decision = await lookup();
                    }
                    catch (error) {
                        if (error instanceof OwnershipLost)
                            throw error;
                        decision = { status: 'review' };
                    }
                }
                if (decision?.status === 'canceled') {
                    this.#ledger.finishCanceled(r);
                    return;
                }
                if (decision?.status === 'review') {
                    this.#ledger.pauseBusiness(r.runId);
                    return;
                }
            }
            else if (this.organization === context.organization) {
                decision = await this.options.prepareBusiness?.(...args);
            }
            if (!decision ||
                ![context.apply === true ? 'applied' : 'prepared', 'skipped'].includes(decision.status)) {
                this.#ledger.finish(r, {
                    id: r.runId,
                    workflowId: r.workflowId,
                    workflowName: publication.workflow.name,
                    mode: r.mode,
                    startNodeId: r.triggerNodeId,
                    status: 'error',
                    startedAt: r.startedAt,
                    stoppedAt: this.#scheduleClock.now(),
                    executed: 0,
                    reused: 0,
                }, {
                    workflow: publication.workflow,
                    tasks: [],
                    error: decision?.status === 'conflict'
                        ? {
                            name: 'BusinessConflict',
                            message: 'Business operation does not match the receiver receipt',
                        }
                        : { name: 'BusinessAuthorization', message: 'Business action unavailable' },
                });
                return;
            }
            effectConfirmed = context.apply === true;
            items = [{ json: { businessStatus: decision.status } }];
        }
        const operation = this.#ledger.pendingMode(r.runId);
        if (operation === 'pages') {
            const entry = this.#ledger.continuation(r.runId).checkpoint.stack[0];
            const node = publication.workflow.nodes.find((n) => n.id === entry.nodeId);
            const state = this.#ledger.pageState(r.runId, node.id, entry.runIndex);
            const now = this.#scheduleClock.now();
            if (now >= Number(state.created) + pageConfig(node).deadlineMs) {
                this.#ledger.pageFailure(r.runId, node.id, entry.runIndex, 'Page sync deadline exceeded');
                return;
            }
            if (state.rows === null) {
                let page;
                try {
                    if (Number(state.pages) >= pageConfig(node).maxPages)
                        throw new Error('Page count limit exceeded');
                    const read = () => readPage(this.#engine.credentialFetch, r.workflowId, node, state.cursor, AbortSignal.any([
                        controller.signal,
                        AbortSignal.timeout(Math.min(30000, Number(state.created) + pageConfig(node).deadlineMs - now)),
                    ]), node.parameters.syncScope
                        ? this.#ledger.syncScope(r.runId)?.token
                        : undefined);
                    page = await (pageConfig(node).concurrency > 1 ? this.#withRateLimit(read) : read());
                    if (controller.signal.aborted) {
                        this.#ledger.finishCanceled(r);
                        return;
                    }
                }
                catch (err) {
                    if (controller.signal.aborted) {
                        this.#ledger.finishCanceled(r);
                        return;
                    }
                    if (err instanceof ReadDeferred) {
                        const deadline = Number(state.created) + pageConfig(node).deadlineMs;
                        const due = Math.min(deadline, this.#scheduleClock.now() + err.delayMs);
                        this.#ledger.waitForPage(r.runId, node.id, entry.runIndex, Number(state.attempts), due);
                        this.#armSchedules();
                        return;
                    }
                    if (err instanceof ReadThrottled) {
                        this.#ledger.throttle(r.runId, node, entry.runIndex, err.status, err.retryAfter, this.#scheduleClock.now());
                        this.#armSchedules();
                        return;
                    }
                    this.#ledger.pageFailure(r.runId, node.id, entry.runIndex, err instanceof Error ? err.message : 'Page read failed');
                    return;
                }
                this.#ledger.savePage(r, node, entry.runIndex, page);
            }
            if (this.#ledger.pendingMode(r.runId) === 'pages')
                this.#ledger.batch(r, node, entry.runIndex);
            return;
        }
        if (operation === 'child') {
            const entry = this.#ledger.continuation(r.runId).checkpoint.stack[0];
            this.#ledger.dispatchChild(r, publication.workflow.nodes.find((n) => n.id === entry.nodeId));
            return;
        }
        const saved = this.#ledger.continuation(r.runId);
        const policy = this.options.decisionAudit;
        const audit = policy?.workflowIds.includes(r.workflowId) && !effectConfirmed
            ? new DecisionRecorder(policy, this.organization ?? null, this.#engine, r, publication.workflow, items, saved)
            : undefined;
        // Run the accepted revision even after a replacement or deactivation.
        const runtime = new MemoryRuntime({
            ...this.#engine,
            persistence: {
                ...saved,
                ...(audit && { recordEvidence: audit.record.bind(audit) }),
                beginJournal: (state, mode) => {
                    const node = publication.workflow.nodes.find((n) => n.id === state.stack[0].nodeId);
                    const spec = compensationSpec(node);
                    const operationScoped = hasOperationKey(node);
                    // A later run reuses an operation-scoped result, so compensating it would undo another run's send.
                    if (spec && operationScoped)
                        throw new Error('An operation-scoped recorded send cannot have compensation');
                    // The credential header is added after the request is fingerprinted, so name the binding.
                    const binding = JSON.stringify([node.parameters.authentication ?? 'none', node.credentials?.httpAuth ?? null]);
                    const live = this.#ledger.beginJournal(state, mode, spec, operationScoped, binding, audit?.save());
                    return audit ? audit.journal(state, node, live) : live;
                },
                leaveCheckpoint: () => this.#ledger.leaveCheckpoint(r.runId),
                endJournal: () => this.#ledger.endJournal(r.runId),
                suspend: (state, request) => this.#ledger.suspend(state, request, this.#scheduleClock.now(), audit?.suspend(state, request)),
            },
        });
        runtime.restore(publication);
        await runtime.activate(r.workflowId, r.revision);
        const { result } = await runtime.fire(r.workflowId, r.triggerNodeId, {
            items,
            runId: r.runId,
            mode: r.mode,
            ...(r.eventKey !== null && { key: r.eventKey }),
        }, 
        // This generated trigger only records the receiver outcome. A late cancel cannot undo it.
        effectConfirmed ? undefined : controller.signal);
        if (result.status === 'waiting') {
            this.#armSchedules();
            this.#sweepHost();
            return;
        }
        const tasks = executionTasks(result.runData);
        const summary = {
            id: result.id,
            workflowId: r.workflowId,
            workflowName: publication.workflow.name,
            mode: r.mode,
            startNodeId: r.triggerNodeId,
            status: result.status,
            startedAt: result.startedAt,
            stoppedAt: result.stoppedAt,
            executed: tasks.length,
            reused: 0,
        };
        this.#ledger.finish(r, summary, {
            workflow: publication.workflow,
            tasks,
            ...(result.error && { error: result.error }),
        }, false, audit?.save(result));
    }
    /**
     * The approval sweep (ADR 0003 §5, §7). It runs after a wait is saved, after a cancel,
     * at startup, on every shared-ledger poll and on its own timer, which business-only
     * hosts arm too. One pass:
     * 1. sends create requests that are unsent, or sent with no known outcome;
     * 2. takes cancel intents to the host: a create never sent or refused needs nothing,
     *    one with an unknown outcome is sent again with the same key to learn its request;
     * 3. queries requests whose query time has come. A terminal answer is matched like a
     *    decision event; a pending one waits one more query interval.
     * Every call for a request sends the same key. A thrown error or an unreadable answer
     * is an unknown outcome and is retried with backoff. Runs one pass at a time, outside
     * any run's worker lease.
     */
    #sweepHost() {
        const { approvals, commands } = this.options;
        if ((!approvals && !commands) || this.#stopping || this.#fault || !this.#executes())
            return;
        if (this.#sweeping) {
            this.#hostAgain = true;
            return;
        }
        const pass = async () => {
            do {
                this.#hostAgain = false;
                await this.#sweepHostBatch(approvals, commands);
            } while (this.#hostAgain && !this.#stopping && !this.#fault);
        };
        const shared = this.#ledger.shared;
        // Install the guard before a port callback can synchronously request another sweep.
        this.#sweeping = true;
        this.#hostPass = (shared ? shared.lease.exit(pass) : pass())
            .catch((error) => this.#workerFailed(error))
            .finally(() => {
            this.#sweeping = false;
            this.#hostPass = undefined;
            if (this.#hostAgain)
                this.#sweepHost();
        });
    }
    /** Hold one key through the caller's loop body (including awaits). A batch may
     * have gone stale while a different key was being processed, so re-read under
     * the lock. Create and cancel share a lock because cancellation can retry create. */
    *#claimCalls(batch, kind, keyOf, reload) {
        const shared = this.#ledger.shared;
        if (!shared) {
            yield* batch;
            return;
        }
        for (const candidate of batch) {
            if (this.#stopping || this.#fault)
                return;
            const key = keyOf(candidate);
            const release = shared.tryHostCall(kind + ':' + key);
            if (!release)
                continue;
            try {
                const current = reload(key);
                if (current)
                    yield current;
            }
            finally {
                release();
            }
        }
    }
    async #sweepHostBatch(approvals, commands) {
        const now = () => this.#scheduleClock.now();
        const shared = this.#ledger.shared;
        const getRetry = (key) => shared ? shared.hostRetry(key) : this.#hostRetry.get(key);
        const halted = () => this.#stopping || this.#fault !== undefined;
        const live = new Set();
        let next = Infinity;
        let calls = 0;
        /** Calls the port unless a backoff holds it; an unknown outcome starts or extends one. */
        const attempt = async (retryKey, call, read) => {
            live.add(retryKey);
            const retry = getRetry(retryKey);
            if (retry && retry.at > now()) {
                next = Math.min(next, retry.at);
                return undefined;
            }
            let result;
            calls += 1;
            try {
                result = read(await call(AbortSignal.any([this.#hostStop.signal, AbortSignal.timeout(APPROVAL_CALL_TIMEOUT_MS)])));
            }
            catch {
                result = undefined;
            }
            if (result === undefined) {
                const attempts = (retry?.attempts ?? 0) + 1;
                const at = now() + Math.min(MAX_APPROVAL_RETRY_MS, 1000 * 2 ** (attempts - 1));
                if (shared)
                    shared.setHostRetry(retryKey, attempts, at);
                else
                    this.#hostRetry.set(retryKey, { attempts, at });
                next = Math.min(next, at);
            }
            else if (retry) {
                if (shared)
                    shared.clearHostRetry(retryKey);
                else
                    this.#hostRetry.delete(retryKey);
            }
            return result;
        };
        if (approvals) {
            for (const { key, request } of this.#claimCalls(this.#ledger.pendingApprovalCreates(), 'approval', row => row.key, key => this.#ledger.pendingApprovalCreates(key)[0])) {
                if (halted())
                    return;
                live.add('create:' + key);
                // A cancel saved since the list was read wins: the create is not sent.
                if (!this.#ledger.markApprovalSent(key))
                    continue;
                const outcome = await attempt('create:' + key, (signal) => approvals.create({ ...request }, key, signal), approvalCreateOutcome);
                if (halted())
                    return;
                if (outcome && this.#ledger.settleApprovalCreate(key, outcome))
                    this.#wake();
            }
            for (const intent of this.#claimCalls(this.#ledger.pendingApprovalCancels(), 'approval', row => row.key, key => this.#ledger.pendingApprovalCancels(key)[0])) {
                if (halted())
                    return;
                const { key, runId } = intent;
                let requestId = intent.requestId;
                if (requestId === null) {
                    if (this.#ledger.confirmApprovalCancelLocally(key, runId, now()))
                        continue;
                    const created = await attempt('create:' + key, (signal) => approvals.create({ ...intent.request }, key, signal), approvalCreateOutcome);
                    if (halted())
                        return;
                    if (!created)
                        continue;
                    // The outcome settles whichever run holds the binding now: a later run may have taken it
                    // over while the call was on its way. A refusal resumes that run.
                    if (this.#ledger.settleApprovalCreate(key, created))
                        this.#wake();
                    if (!('requestId' in created)) {
                        this.#ledger.confirmApprovalCancelLocally(key, runId, now());
                        continue;
                    }
                    requestId = created.requestId;
                }
                const id = requestId;
                let mismatch = false;
                const answer = await attempt('cancel:' + key, (signal) => approvals.cancel(id, approvalCancelKey(key), signal), (value) => {
                    const read = approvalCancelOutcome(value);
                    const decision = read?.status === 'alreadyTerminal' ? read.decision : undefined;
                    // A decision about another request is never taken for this one: retry the cancel.
                    if (decision &&
                        (decision.requestId !== id ||
                            decision.operationId !== intent.request.operationId ||
                            decision.approvalStepId !== intent.request.approvalStepId ||
                            decision.occurrence !== intent.request.occurrence)) {
                        mismatch = true;
                        return undefined;
                    }
                    return read;
                });
                if (halted())
                    return;
                if (mismatch)
                    this.#ledger.noteApproval(runId, 'approval:cancel-mismatch', now());
                if (!answer)
                    continue;
                const matched = this.#ledger.settleApprovalCancel(key, runId, answer, now());
                if (matched?.status === 'resumed' && !matched.duplicate)
                    this.#wake();
            }
            const due = this.#ledger.dueApprovalQueries(now());
            const callsBeforeQueries = calls;
            for (const binding of this.#claimCalls(due, 'approval', row => row.key, key => this.#ledger.dueApprovalQueries(now(), key)[0])) {
                if (halted())
                    return;
                const { key, runId, requestId } = binding;
                const answer = await attempt('query:' + key, (signal) => approvals.query(requestId, signal), approvalQueryOutcome);
                if (halted())
                    return;
                if (!answer) {
                    const retry = getRetry('query:' + key);
                    if (retry)
                        this.#ledger.deferApprovalQuery(key, runId, retry.at);
                    continue;
                }
                let note;
                const { decision } = answer;
                if (decision &&
                    (decision.requestId !== requestId ||
                        decision.operationId !== binding.operationId ||
                        decision.approvalStepId !== binding.approvalStepId ||
                        decision.occurrence !== binding.occurrence)) {
                    // The host answered for another request: never hold it under someone else's binding.
                    note = 'approval:query-mismatch';
                }
                else if (answer.status === 'terminal') {
                    const matched = this.#ledger.acceptApprovalDecision(this.organization, 'query:' + requestId, answer.decision, now());
                    if (matched.status === 'resumed') {
                        if (!matched.duplicate)
                            this.#wake();
                        continue;
                    }
                    if (matched.status !== 'ignored')
                        continue;
                    note = 'approval:query-ignored:' + (matched.reason ?? 'unknown');
                }
                else if (answer.status === 'unknown')
                    note = 'approval:query-unknown';
                this.#ledger.rescheduleApprovalQuery(key, runId, now(), note);
            }
            // More may be due beyond this batch. Start again only when this one made progress, so
            // a batch held entirely by backoff waits for its timer instead of spinning.
            if (due.length === APPROVAL_QUERY_BATCH && calls > callsBeforeQueries)
                this.#hostAgain = true;
        }
        if (commands) {
            // Host commands (ADR 0004 §2): send the unsent, settle the sent. A command whose
            // outcome is unknown is looked up first and only then sent again, always with the same
            // ID, so the host answers from what it stored.
            const due = this.#ledger.dueHostCommands(now());
            const callsBeforeCommands = calls;
            for (const command of this.#claimCalls(due, 'command', row => row.commandId, key => this.#ledger.dueHostCommands(now(), key)[0])) {
                if (halted())
                    return;
                const { type, commandId } = command;
                let outcome;
                if (command.sent) {
                    const known = await attempt('command-result:' + commandId, (signal) => commands.result({ type, commandId }, signal), (value) => {
                        const read = parseHostCommandOutcome(value);
                        return read?.status === 'retryable' ? undefined : read;
                    });
                    if (halted())
                        return;
                    if (!known) {
                        const retry = getRetry('command-result:' + commandId);
                        if (retry)
                            this.#ledger.deferHostCommand(commandId, retry.at);
                        continue;
                    }
                    if (known.status !== 'unknown')
                        outcome = known;
                }
                if (!outcome) {
                    // A run cancel saved since the list was read wins: the command is not sent.
                    if (!this.#ledger.markHostCommandSent(commandId))
                        continue;
                    outcome = await attempt('command:' + commandId, (signal) => commands.execute({ type, commandId, operationId: command.operationId, input: { ...command.input } }, signal), (value) => {
                        const read = parseHostCommandOutcome(value);
                        return read?.status === 'succeeded' || read?.status === 'refused' ? read : undefined;
                    });
                    if (halted())
                        return;
                    if (!outcome) {
                        const retry = getRetry('command:' + commandId);
                        if (retry)
                            this.#ledger.deferHostCommand(commandId, retry.at);
                        continue;
                    }
                }
                if (this.#ledger.settleHostCommand(commandId, outcome, now()))
                    this.#wake();
            }
            if (due.length === HOST_COMMAND_BATCH && calls > callsBeforeCommands)
                this.#hostAgain = true;
            const upcomingCommand = this.#ledger.nextHostCommandAt();
            if (upcomingCommand !== undefined)
                next = Math.min(next, Math.max(upcomingCommand, now() + 1_000));
        }
        // Forget a backoff only once it has run out without the call coming up again. A failed
        // query is deferred to its retry time, so it is missing from the due batch until then.
        for (const [key, retry] of this.#hostRetry)
            if (!live.has(key) && retry.at <= now())
                this.#hostRetry.delete(key);
        // A query can fall due while this pass runs (a slow host, a short interval). Sweep again
        // for it, at least a second later so nothing that stays due can make the sweep spin.
        const upcoming = this.#ledger.nextApprovalQuery();
        if (upcoming !== undefined)
            next = Math.min(next, Math.max(upcoming, now() + 1_000));
        this.#cancelHostRetry?.();
        this.#cancelHostRetry =
            next === Infinity
                ? undefined
                : this.#scheduleClock.arm(() => {
                    this.#cancelHostRetry = undefined;
                    this.#sweepHost();
                }, Math.min(MAX_APPROVAL_SWEEP_DELAY_MS, Math.max(0, next - now())));
    }
    /** On timeout retain ownership until the process exits or close is called again. */
    async close(deadlineMs = 5000) {
        if (this.#closed)
            return;
        this.#stopping = true;
        this.#cancelSchedule?.();
        this.#cancelHostRetry?.();
        this.#hostStop.abort();
        let timer;
        try {
            await Promise.race([
                Promise.all([this.#worker, ...this.#parallel, this.#hostPass]),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Worker shutdown deadline exceeded')), deadlineMs);
                }),
            ]);
            clearInterval(this.#poll);
            if (!this.#closed)
                this.#ledger.close();
            this.#closed = true;
        }
        finally {
            clearTimeout(timer);
        }
    }
}
//# sourceMappingURL=host.js.map