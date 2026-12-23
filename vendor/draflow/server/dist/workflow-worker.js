// The worker a business host runs to drive its workflows with Draflow (I1a plan 5, D-I1 to
// D-I4). The host hands over three adapters: its approval records, its business commands
// and its queue of events for Draflow. The worker starts a workflow for each requested
// operation, chosen by the operation's type (I1b plan D-B2), and passes each committed
// approval decision to the run waiting on it. The worker reads no business values: those
// are the workflow's and the host's to check. Every
// host-specific step stays in the adapters, so the same worker runs against the
// conformance kit's test host and against Prood.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isPlainObject, NodeRegistry } from '@draflow/core';
import { isHostCommandId, hostCommandNode } from '@draflow/host-command';
import { approvalNode } from '@draflow/human-task';
import { standardNodes } from '@draflow/nodes';
import { NodeHost } from './host.js';
import { EventConflict, QueueFull } from './sqlite.js';
import { hostEventTrigger } from './host-event.js';
export { HOST_EVENT_NODE_TYPE, hostEventTrigger } from './host-event.js';
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_IDLE_MS = 250;
/** Longest reason kept in a receipt. */
const MAX_RECEIPT_REASON = 200;
/**
 * The operation type and items a requested operation starts its workflow with, or why it
 * cannot start one. Only `operationId` and `operationType` are required: the worker keys
 * the run by the event, routes it by the type, and never reads the business values.
 */
function requestedItems(payload) {
    if (!isPlainObject(payload))
        return { ok: false, reason: 'payload is not an object' };
    let json;
    try {
        json = JSON.parse(JSON.stringify(payload));
    }
    catch {
        return { ok: false, reason: 'payload is not JSON' };
    }
    if (!isPlainObject(json))
        return { ok: false, reason: 'payload is not an object' };
    if (!isHostCommandId(json.operationId))
        return { ok: false, reason: 'operationId must be a non-empty string' };
    if (!isHostCommandId(json.operationType))
        return { ok: false, reason: 'operationType must be a non-empty string' };
    return { ok: true, operationType: json.operationType, items: [{ json }] };
}
const validStart = (start) => isPlainObject(start) && isHostCommandId(start.workflowId) && isHostCommandId(start.triggerNodeId);
const reasonOf = (error) => (error instanceof Error ? error.message : String(error)).slice(0, MAX_RECEIPT_REASON);
/**
 * A NodeHost wired to one host's adapters, with the loop that takes the host's deliveries.
 * Workflow runs and Phase 8 business runs share its ledger and its one `all` lane (D-I2).
 */
export class WorkflowWorker {
    host;
    #options;
    #leaseMs;
    #idleMs;
    #routes;
    constructor(options) {
        const { organization, adapter, business } = options;
        this.#leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
        this.#idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
        for (const value of [this.#leaseMs, this.#idleMs]) {
            if (!Number.isSafeInteger(value) || value < 1)
                throw new RangeError('Invalid worker interval');
        }
        const routes = isPlainObject(options.routes) ? Object.entries(options.routes) : [];
        if (routes.length === 0)
            throw new TypeError('Expected the workflows operations start');
        for (const [type, start] of routes) {
            if (!isHostCommandId(type) || !validStart(start))
                throw new TypeError('Expected the workflow and trigger an operation type starts');
        }
        this.#routes = new Map(routes.map(([type, { workflowId, triggerNodeId }]) => [type, { workflowId, triggerNodeId }]));
        this.#options = options;
        const registry = new NodeRegistry().registerAll([
            ...standardNodes,
            approvalNode,
            hostCommandNode,
            hostEventTrigger,
            ...(options.nodes ?? []),
        ]);
        this.host = new NodeHost(options.ledgerPath, {
            ...options.host,
            registry,
            organization,
            ...(options.shared && { shared: { ...options.shared, organization } }),
            approvals: adapter.approvals,
            commands: adapter.commands,
            ...(business && {
                prepareBusiness: business.prepare,
                ...(business.execute && { executeBusiness: business.execute }),
                ...(business.lookupReceipt && { lookupBusinessReceipt: business.lookupReceipt }),
            }),
        });
    }
    /**
     * Claims the oldest due delivery and takes it. Undefined when none was due. A failure of
     * the queue or the ledger other than a full ledger is thrown, and the delivery comes
     * again once its lease runs out.
     */
    async deliverNext() {
        const leaseToken = randomUUID();
        const delivery = await this.#options.adapter.delivery.claim({ leaseToken, leaseMs: this.#leaseMs });
        if (!delivery)
            return undefined;
        const confirm = (receipt) => this.#options.adapter.delivery.confirm({ deliveryId: delivery.deliveryId, leaseToken, receipt });
        if (delivery.eventType === 'operation.requested') {
            if (typeof delivery.eventId !== 'string' || !delivery.eventId.trim())
                return { status: 'invalid', reason: 'missing_event_id', confirmed: await confirm('invalid:missing_event_id') };
            const parsed = requestedItems(delivery.payload);
            if (!parsed.ok)
                return { status: 'invalid', reason: parsed.reason, confirmed: await confirm('invalid:' + parsed.reason) };
            const start = this.#routes.get(parsed.operationType);
            if (!start) {
                const reason = 'no workflow for operation type ' + parsed.operationType.slice(0, 64);
                return { status: 'ignored', reason, confirmed: await confirm('ignored:' + reason) };
            }
            let runId;
            try {
                // The event ID is the key, kept for good: a redelivery finds the run it started
                // however late it comes, even after that run finished.
                runId = this.host.accept(start.workflowId, start.triggerNodeId, { key: delivery.eventId, items: parsed.items }, { operationEvent: true });
            }
            catch (error) {
                if (error instanceof EventConflict)
                    return { status: 'invalid', reason: error.reason, confirmed: await confirm('invalid:' + error.reason) };
                if (error instanceof QueueFull)
                    return { status: 'deferred' };
                throw error;
            }
            return { status: 'started', runId, confirmed: await confirm('run:' + runId) };
        }
        if (delivery.eventType === 'approval.decision.committed') {
            let outcome;
            try {
                outcome = this.host.acceptApprovalDecision(delivery.payload);
            }
            catch (error) {
                // Only a malformed event throws here: it can never resume a run.
                if (!(error instanceof TypeError))
                    throw error;
                const reason = reasonOf(error);
                return { status: 'invalid', reason, confirmed: await confirm('invalid:' + reason) };
            }
            const label = outcome.status + (outcome.reason ? ':' + outcome.reason : '');
            return {
                status: 'decision',
                outcome: label,
                ...(outcome.runId !== undefined && { runId: outcome.runId }),
                ...(outcome.duplicate && { duplicate: true }),
                confirmed: await confirm('decision:' + label),
            };
        }
        const reason = 'unknown event type ' + String(delivery.eventType).slice(0, 64);
        return { status: 'ignored', reason, confirmed: await confirm('ignored:' + reason) };
    }
    /**
     * Takes deliveries until `signal` aborts, sleeping while the queue is empty or the
     * ledger is full. A failed delivery is reported and tried again after the idle time.
     */
    async run(signal) {
        while (!signal.aborted) {
            let result;
            try {
                result = await this.deliverNext();
            }
            catch (error) {
                this.#options.onDeliveryError?.(error);
            }
            if (result === undefined || result.status === 'deferred') {
                await delay(this.#idleMs, undefined, { signal }).catch(() => undefined);
            }
        }
    }
    close(deadlineMs) {
        return this.host.close(deadlineMs);
    }
}
//# sourceMappingURL=workflow-worker.js.map