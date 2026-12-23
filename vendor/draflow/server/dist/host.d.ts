import { type DecisionAuditOptions } from './decision-audit.js';
import { type DecisionComparison } from './decision-replay.js';
import type { BusinessDelivery } from './business.js';
import type { Identity } from './operator-store.js';
import { type SharedOptions } from './postgres.js';
import { type ExecutionEngineOptions, type JsonObject, type Workflow } from '@draflow/core';
import { type ApprovalPort } from '@draflow/human-task';
import { type ApprovalDecisionOutcome } from './approval.js';
import { type HostCommandPort } from '@draflow/host-command';
import { type TriggerEvent } from '@draflow/runtime';
import { type HttpAuth } from './http-auth.js';
import { type DeliverySource, type HistoryQuery, type HistoryRetention, type Reconciliation } from './sqlite.js';
/** Immutable identity shared by every attempt to settle this business operation. */
export interface BusinessReceiptRequest {
    readonly organization: string;
    readonly event: string;
    readonly rule: string;
    readonly run: string;
    readonly project: string;
    readonly revision: number;
}
export type BusinessReceiptStatus = 'applied' | 'skipped' | 'denied' | 'conflict' | 'absent' | 'review';
export interface HostOptions extends Omit<ExecutionEngineOptions, 'credentialFetch'> {
    decisionAudit?: DecisionAuditOptions;
    scheduleClock?: {
        now(): number;
        arm(callback: () => void, delayMs: number): () => void;
    };
    shared?: SharedOptions;
    organization?: string;
    /**
     * The host's approval records (ADR 0003). With it, approval nodes can wait on host
     * approval requests; without it, they fail. Requires an organization.
     */
    approvals?: ApprovalPort;
    /**
     * How long after an approval wait starts the host queries its request, in
     * milliseconds, and again after each pending answer. Workflows cannot change it.
     * Default: one day (H1a-04).
     */
    approvalQueryMs?: number;
    /**
     * The host's business commands (ADR 0004 §2). With it, host command nodes can ask the
     * host to run a command on an operation; without it, they fail. Requires an organization.
     */
    commands?: HostCommandPort;
    businessOnly?: boolean;
    prepareBusiness?: (organization: string, event: string, rule: string, run: string, project: string, revision: number) => Promise<{
        status: 'prepared' | 'skipped' | 'denied';
    }>;
    executeBusiness?: (organization: string, event: string, rule: string, run: string, project: string, revision: number, probe: boolean, canStart: () => boolean) => Promise<{
        status: 'applied' | 'prepared' | 'skipped' | 'denied' | 'conflict' | 'review' | 'canceled';
    }>;
    lookupBusinessReceipt?: (request: BusinessReceiptRequest) => Promise<{
        status: BusinessReceiptStatus;
    }>;
    httpAuth?: HttpAuth;
    maxHttpResponseBytes?: number;
    maxCallDepth?: number;
    capacity?: number;
    maxParallelBatches?: number;
    dedupMs?: number;
    maxDetailBytes?: number;
    onWorkerError?: (error: unknown) => void;
}
export declare class WebhookGone extends Error {
}
/** A host decision event, as the host's delivery loop passes it (ADR 0003 §6). */
export interface ApprovalDecisionEvent {
    organization: string;
    /** The host's ID for this delivery. Redelivering it returns the first answer. */
    eventId: string;
    decision: {
        requestId: string;
        operationId: string;
        approvalStepId: string;
        occurrence: number;
        result: 'approved' | 'rejected' | 'expired' | 'canceled';
        decidedAt: number;
        recordRef: string;
        /** Only on `rejected`: `returned` is a send-back (ADR 0003 §10). */
        reason?: 'returned';
    };
}
export declare class NodeHost {
    #private;
    private readonly options;
    constructor(path: string, options: HostOptions);
    acceptBusiness(delivery: BusinessDelivery): string;
    get organization(): string | undefined;
    /**
     * Accepts a decision the host has committed for an approval request (ADR 0003 §6). The
     * host's delivery loop calls it, as it does `acceptBusiness`. The run waiting on the
     * request resumes into the decision's branch once; a decision that arrives before the
     * wait is held for it. Mismatches, conflicts and other organizations' events resume
     * nothing. Every event is recorded in the operator audit under its event ID, so
     * redelivery is safe. Throws only for a malformed event or a host without approvals.
     */
    acceptApprovalDecision(event: ApprovalDecisionEvent): ApprovalDecisionOutcome;
    recordOperatorAlerts(evaluate: (metrics: ReturnType<NodeHost['operatorMetrics']>) => {
        kind: string;
        run: string | null;
    }[]): {
        kind: string;
        run: string | null;
        active: boolean;
        organization: string;
    }[];
    operatorMetrics(): {
        now: number;
        recovered: {
            [x: string]: string | number | null;
        }[];
        lastHeartbeat: string | number | null;
        oldestOwnerRun: string | number | null;
        oldestOwnerHeartbeat: string | number | null;
        queueAgeMs: number;
        queuedRun: string | number | null;
        activeRun: string | number | null;
        reviewAgeMs: number;
        reviewRun: string | number | null;
        compensationFailures: number;
        compensationRun: string | number | null;
    };
    credentialVersions(id: string): readonly string[];
    get credentialIds(): string[];
    operate(identity: Identity, command: Record<string, unknown>): unknown;
    get history(): import("@draflow/storage").ExecutionStore;
    historyPage(query: HistoryQuery): {
        items: {
            id: string;
            workflowId: string;
            workflowName: string;
            mode: import("@draflow/core").ExecutionMode;
            startNodeId?: string;
            destinationNodeId?: string;
            destinationMode?: 'inclusive' | 'exclusive';
            startedAt: number;
            stoppedAt: number;
            status: import("@draflow/core").RunStatus;
            interrupted?: boolean;
            waitingFor?: string;
            dueAt?: number;
            executed: number;
            reused: number;
            hasDetail: boolean;
        }[];
        next: {
            startedAt: number;
            id: string;
        } | null;
    };
    pruneHistory(policy: HistoryRetention): {
        cutoff: number;
        ids: string[];
        deleted: number;
        hasMore: boolean;
    };
    receipt(runId: string): import("./sqlite.js").Receipt | undefined;
    /** Trusted host only. Contains private event data and recorded external responses. */
    decisionEvidence(runId: string): {
        evidence: import("./decision-audit.js").DecisionEvidence;
        digest: string;
    } | {
        reason: import("./decision-audit.js").Unavailable;
    } | {
        readonly reason: 'not-recorded';
    };
    /** Compares against the original publication by default, never the active revision. */
    replayDecision(runId: string, revision?: number): Promise<DecisionComparison>;
    cancel(runId: string): boolean;
    inspect(runId: string): {
        pages: Record<string, string | number | null>[];
        calls: Record<string, string | number | null>[];
        uncertain: Record<string, string | number | null>[];
        canceled: boolean;
        waitingForSyncRun?: string | number | null;
    };
    progress(runId: string): Record<string, string | number | null>[];
    relations(runId: string): Record<string, string | number | null>[];
    effects(runId: string): Record<string, string | number | null>[];
    withinKeyedRetryWindow(runId: string, item: number): boolean;
    /** Whether a keyed retry of this unknown effect is allowed (see `reconcile`). */
    canRetryKeyed(runId: string, key: string): boolean;
    redrive(runId: string, failureId: string): string;
    compensate(runId: string): string;
    compensationInfo(runId: string): {
        outcome: import("@draflow/core").RunStatus | null;
        id: string | number | null;
        state: string | number;
        steps: Record<string, string | number | null>[];
    };
    retryCompensation(runId: string, failureId: string): string;
    recoveryInfo(runId: string): Record<string, string | number | null>[];
    resetSync(workflowId: string, nodeId: string, scope: string): boolean;
    reconcile(runId: string, key: string, decision: Reconciliation, result?: JsonObject): boolean;
    waitInfo(runId: string): Record<string, string | number | null> | undefined;
    isWaitDue(dueAt: number): boolean;
    /** A host command row by its ID, if this host runs commands (ADR 0004 §2). */
    hostCommand(commandId: string): Record<string, string | number | null> | undefined;
    /** The approval binding attached to a run, if any (ADR 0003). */
    approvalBinding(runId: string): Record<string, string | number | null> | undefined;
    transitions(runId: string): {
        nodeId: string;
        at: number;
        reason: string;
    }[];
    resolveWait(runId: string, token: string, reason: 'event' | 'canceled', data?: JsonObject): boolean;
    byEvent(id: string, trigger: string, key: string, source?: DeliverySource): import("./sqlite.js").Receipt | undefined;
    stats(): {
        queued: number;
        waiting: number;
        review: number;
        oldestQueuedMs: number;
        oldestWaitMs: number;
        interrupted: number;
        failed: number;
    };
    private publicationDraft;
    private previewDraft;
    previewPublication(workflow: unknown): {
        workflowId: string;
        workflowName: string;
        triggers: {
            nodeId: string;
            nodeName: string;
            type: string;
            path?: string;
            schedule?: import("./schedule.js").Schedule;
            effects: import("./preview.js").PublicationImpact[];
        }[];
    };
    checkHttpGrants(workflow: unknown): {
        workflowId: string;
        workflowName: string;
        triggers: {
            nodeId: string;
            nodeName: string;
            type: string;
            path?: string;
            schedule?: import("./schedule.js").Schedule;
            effects: import("./preview.js").PublicationImpact[];
        }[];
    };
    private publicationComparison;
    compareHttpGrants(workflow: unknown): {
        workflowId: string;
        workflowName: string;
        activeRevision: number | null;
        changes: {
            before: {
                nodeId: string;
                nodeName: string;
                type: string;
                path: string | undefined;
                schedule: import("./schedule.js").Schedule | undefined;
            } | null;
            after: {
                nodeId: string;
                nodeName: string;
                type: string;
                path: string | undefined;
                schedule: import("./schedule.js").Schedule | undefined;
            } | null;
            conditionChanged: boolean;
            added: import("./preview.js").PublicationImpact[];
            removed: import("./preview.js").PublicationImpact[];
            addedCalls: import("./preview.js").CallSite[];
            removedCalls: import("./preview.js").CallSite[];
        }[];
    };
    comparePublication(workflow: unknown): {
        workflowId: string;
        workflowName: string;
        activeRevision: number | null;
        changes: {
            before: {
                nodeId: string;
                nodeName: string;
                type: string;
                path: string | undefined;
                schedule: import("./schedule.js").Schedule | undefined;
            } | null;
            after: {
                nodeId: string;
                nodeName: string;
                type: string;
                path: string | undefined;
                schedule: import("./schedule.js").Schedule | undefined;
            } | null;
            conditionChanged: boolean;
            added: import("./preview.js").PublicationImpact[];
            removed: import("./preview.js").PublicationImpact[];
            addedCalls: import("./preview.js").CallSite[];
            removedCalls: import("./preview.js").CallSite[];
        }[];
        review: string;
    };
    publish(workflow: Workflow): number;
    canRestorePublication(workflowId: string, revision: number): boolean;
    activate(id: string, revision: number): void;
    listenTest(workflow: Workflow, triggerNodeId: string, ttlMs?: number): {
        path: string;
        workflowId: string;
        expiresAt: number;
    };
    webhook(path: string): {
        registration: string;
        workflowId: string;
        revision: number;
        triggerNodeId: string;
    } | undefined;
    acceptWebhook(path: string, target: NonNullable<ReturnType<NodeHost['webhook']>>, event: TriggerEvent): string;
    deactivate(id: string): void;
    /**
     * Queues a run for an active workflow's trigger. A run with the same event key is
     * returned instead while it is unfinished and for `dedupMs` after; with `keepKey`, for
     * as long as the ledger keeps the run. Use it for a host's queue, which redelivers an
     * event it never saw confirmed however late that is. verifyContent compares JSON
     * on redelivery. operationEvent reserves a permanent organization-wide key for
     * the WorkflowWorker's operation.requested queue, independent of route changes.
     */
    accept(id: string, trigger: string, event: Omit<TriggerEvent, 'runId'>, options?: {
        keepKey?: boolean;
        verifyContent?: boolean;
        operationEvent?: boolean;
    }): string;
    /** On timeout retain ownership until the process exits or close is called again. */
    close(deadlineMs?: number): Promise<void>;
}
//# sourceMappingURL=host.d.ts.map