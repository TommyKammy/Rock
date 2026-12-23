import { type NodeType } from '@draflow/core';
import { type HostCommandPort } from '@draflow/host-command';
import { type ApprovalPort } from '@draflow/human-task';
import { NodeHost, type HostOptions } from './host.js';
import type { SharedOptions } from './postgres.js';
export { HOST_EVENT_NODE_TYPE, hostEventTrigger } from './host-event.js';
/** One claim of an event from the host's queue (the kit's `WorkflowDelivery`). */
export interface HostDelivery {
    deliveryId: string;
    /** The event's own ID, the same on every delivery of it. */
    eventId: string;
    attempt: number;
    eventType: string;
    payload: unknown;
}
/**
 * The host's queue of events for Draflow, bound to one organization. An event is queued
 * in the same commit as what it reports, claimed under a lease, and confirmed with the
 * worker's receipt. A claim whose lease runs out comes again under the same event ID.
 */
export interface HostDeliveryQueue {
    claim(input: {
        leaseToken: string;
        leaseMs: number;
    }): Promise<HostDelivery | undefined>;
    /** False when another claimant holds the delivery now. */
    confirm(input: {
        deliveryId: string;
        leaseToken: string;
        receipt: string;
    }): Promise<boolean>;
}
/** What a host hands the worker, all bound to the worker's organization. */
export interface HostAdapter {
    approvals: ApprovalPort;
    commands: HostCommandPort;
    delivery: HostDeliveryQueue;
}
/** Phase 8 business runs, kept on the same ledger and lane as workflows (I1a plan D-I2). */
export interface BusinessCallbacks {
    prepare: NonNullable<HostOptions['prepareBusiness']>;
    execute?: HostOptions['executeBusiness'];
    lookupReceipt?: HostOptions['lookupBusinessReceipt'];
}
/** A workflow and the trigger a requested operation starts it from. */
export interface WorkflowStart {
    workflowId: string;
    triggerNodeId: string;
}
export interface WorkflowWorkerOptions {
    /** The SQLite ledger, or its local file when `shared` puts the ledger in PostgreSQL. */
    ledgerPath: string;
    organization: string;
    adapter: HostAdapter;
    /**
     * The workflow each operation type starts, by the `operationType` of the requested
     * operation (I1b plan D-B2). At least one. A type with no route is confirmed as `ignored`.
     */
    routes: Readonly<Record<string, WorkflowStart>>;
    /** Nodes beyond the standard, approval, host command and host event nodes, such as Rule Evaluate. */
    nodes?: readonly NodeType[];
    shared?: Omit<SharedOptions, 'organization'>;
    business?: BusinessCallbacks;
    /** How long a claimed delivery stays hidden from other claimants. Default: one minute. */
    leaseMs?: number;
    /** How long `run` sleeps when the queue is empty or the ledger is full. Default: 250 ms. */
    idleMs?: number;
    /** Called with a delivery the worker could not take, before it tries again. */
    onDeliveryError?: (error: unknown) => void;
    /** Further NodeHost options, such as `fetch`, `httpAuth` or `approvalQueryMs`. */
    host?: Omit<HostOptions, 'registry' | 'organization' | 'shared' | 'approvals' | 'commands' | 'businessOnly' | 'prepareBusiness' | 'executeBusiness' | 'lookupBusinessReceipt'>;
}
/**
 * What the worker did with one delivery, as it confirms it:
 * - `started`: a run was accepted for the requested operation (a redelivery finds the same run).
 * - `decision`: the decision went to the ledger, with the ledger's outcome.
 * - `invalid` and `ignored`: the event cannot start or resume anything, so it is confirmed
 *   and never comes again; the receipt says why.
 * - `deferred`: the ledger is full. The delivery is left unconfirmed and comes again after its lease.
 */
export type DeliveryResult = {
    status: 'started';
    runId: string;
    confirmed: boolean;
} | {
    status: 'decision';
    outcome: string;
    runId?: string;
    duplicate?: true;
    confirmed: boolean;
} | {
    status: 'invalid' | 'ignored';
    reason: string;
    confirmed: boolean;
} | {
    status: 'deferred';
};
/**
 * A NodeHost wired to one host's adapters, with the loop that takes the host's deliveries.
 * Workflow runs and Phase 8 business runs share its ledger and its one `all` lane (D-I2).
 */
export declare class WorkflowWorker {
    #private;
    readonly host: NodeHost;
    constructor(options: WorkflowWorkerOptions);
    /**
     * Claims the oldest due delivery and takes it. Undefined when none was due. A failure of
     * the queue or the ledger other than a full ledger is thrown, and the delivery comes
     * again once its lease runs out.
     */
    deliverNext(): Promise<DeliveryResult | undefined>;
    /**
     * Takes deliveries until `signal` aborts, sleeping while the queue is empty or the
     * ledger is full. A failed delivery is reported and tried again after the idle time.
     */
    run(signal: AbortSignal): Promise<void>;
    close(deadlineMs?: number): Promise<void>;
}
//# sourceMappingURL=workflow-worker.d.ts.map