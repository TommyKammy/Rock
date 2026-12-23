import { type BusinessDelivery } from './business.js';
import { type ApprovalDecisionOutcome } from './approval.js';
import { type ApprovalCreateRequest, type ApprovalDecision } from '@draflow/human-task';
import { type SettledHostCommandOutcome } from '@draflow/host-command';
import { OperatorStore } from './operator-store.js';
import { PostgresDatabase, type SharedOptions } from './postgres.js';
import type { ExecutionDetail, ExecutionStore, ExecutionSummary } from '@draflow/storage';
import type { PublishedWorkflow, TriggerEvent } from '@draflow/runtime';
import type { Workflow, WorkflowNode, Checkpoint, JournalItem, JsonObject, RunData, SuspensionRequest, WaitResult } from '@draflow/core';
import { type CompensationSpec } from './compensation.js';
import { type readPage } from './pages.js';
import type { Schedule } from './schedule.js';
export interface HistoryQuery {
    workflowId: string;
    status?: ExecutionSummary['status'];
    before?: Pick<ExecutionSummary, 'startedAt' | 'id'>;
    limit?: number;
}
export interface HistoryRetention {
    workflowId: string;
    retentionMs: number;
    apply?: boolean;
    limit?: number;
}
export declare class QueueFull extends Error {
    constructor();
}
export type DeliverySource = 'trigger' | 'webhook' | 'schedule';
export type Reconciliation = 'applied' | 'notApplied' | 'retryKeyed';
export type RunState = 'queued' | 'running' | 'waiting' | 'review' | 'finished' | 'interrupted';
export interface Receipt {
    runId: string;
    workflowId: string;
    revision: number;
    triggerNodeId: string;
    eventKey: string | null;
    mode: 'trigger' | 'webhook' | 'subworkflow';
    state: RunState;
    acceptedAt: number;
    startedAt: number | null;
    stoppedAt: number | null;
    outcome: ExecutionSummary['status'] | null;
}
export declare function executionTasks(runData: RunData): ExecutionDetail['tasks'];
/**
 * The ledger schema version (ADR 0004 §5). PostgreSQL keeps it in `ledger_version`;
 * SQLite keeps it in `PRAGMA user_version` from version 8 on. A ledger newer than this
 * binary is refused.
 */
export declare const LEDGER_VERSION = 13;
export declare class EventConflict extends Error {
    readonly reason: 'event_id_reused' | 'event_content_unverified';
    constructor(reason: 'event_id_reused' | 'event_content_unverified');
}
export declare class ExecutionLedger {
    #private;
    private readonly maxDetailBytes;
    private readonly maxCallDepth;
    readonly shared?: PostgresDatabase;
    readonly operators: OperatorStore;
    readonly history: ExecutionStore;
    constructor(path: string, maxDetailBytes: number, maxCallDepth?: number, shared?: SharedOptions, organization?: string, approvalQueryMs?: number, hostCommands?: boolean);
    historyPage({ workflowId, limit, status, before }: HistoryQuery): {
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
    pruneHistory({ workflowId, retentionMs, limit, apply }: HistoryRetention): {
        cutoff: number;
        ids: string[];
        deleted: number;
        hasMore: boolean;
    };
    publish(workflow: PublishedWorkflow['workflow']): number;
    reviewBaseline(id: string): {
        revision: number | null;
        registration: string | number | null | undefined;
    };
    publication(id: string, revision: number): PublishedWorkflow;
    validateTargets(root: Workflow): void;
    relations(id: string): Record<string, string | number | null>[];
    pendingMode(id: string): string | number | null | undefined;
    dispatchChild(parent: Receipt, node: WorkflowNode): void;
    canceled(id: string): boolean;
    cancelTree(id: string): string[];
    finishCanceled(r: Receipt): void;
    throttle(id: string, node: WorkflowNode, visit: number, status: number, header: string | null, now: number): void;
    waitForPage(id: string, nodeId: string, visit: number, attempt: number, due: number): void;
    wakeRetries(now: number): number;
    syncScope(owner: string): Record<string, string | number | null> | undefined;
    resetSync(workflow: string, node: string, name: string): boolean;
    pageState(id: string, node: string, visit: number): Record<string, string | number | null>;
    recoveryInfo(id: string): Record<string, string | number | null>[];
    redrive(id: string, failure: string, now: number): string;
    pageFailure(id: string, node: string, visit: number, error: string): void;
    savePage(parent: Receipt, node: WorkflowNode, visit: number, page: Awaited<ReturnType<typeof readPage>>): void;
    batch(parent: Receipt, node: WorkflowNode, visit: number): void;
    inspect(id: string): {
        pages: Record<string, string | number | null>[];
        calls: Record<string, string | number | null>[];
        uncertain: Record<string, string | number | null>[];
        canceled: boolean;
        waitingForSyncRun?: string | number | null;
    };
    progress(id: string): Record<string, string | number | null>[];
    requiredPublications(lane: 'business' | 'ordinary' | 'all', live: boolean): Record<string, string | number | null>[];
    activate(id: string, revision: number, routes: {
        path: string;
        triggerNodeId: string;
    }[], schedules: {
        triggerNodeId: string;
        spec: Schedule;
        nextAt: number;
    }[], prepareTimer: () => void): boolean;
    nextScheduleTime(): number | undefined;
    dueSchedules(now: number): {
        workflowId: string;
        triggerNodeId: string;
        spec: Schedule;
        nextAt: number;
    }[];
    acceptSchedule(id: string, trigger: string, scheduledAt: number, nextAt: number, capacity: number, expected?: {
        nextAt: number;
        spec: Schedule;
    }): string | undefined;
    registerTestWebhook(path: string, workflow: PublishedWorkflow['workflow'], triggerNodeId: string, expiresAt: number): void;
    webhook(path: string): {
        registration: string;
        workflowId: string;
        revision: number;
        triggerNodeId: string;
    } | undefined;
    deactivate(id: string, prepareTimer: () => void): boolean;
    businessStarted(run: string): boolean;
    nextBusinessAttempt(run: string): number;
    pauseBusiness(run: string): void;
    isBusinessRun(id: string): boolean;
    acceptBusiness(d: BusinessDelivery, capacity: number, publish: (workflow: PublishedWorkflow['workflow']) => number): string;
    accept(id: string, trigger: string, event: Omit<TriggerEvent, 'runId'>, capacity: number, 
    /**
     * How long the event key finds its run after it finishes, in milliseconds. `null` is a
     * scheduled instant and `'forever'` a key that never expires; both are kept for good.
     */
    ttl: number | null | 'forever', validate: (revision: number) => void | boolean, pinnedRevision?: number, operation?: boolean): string;
    get(run: string): Receipt | undefined;
    byEvent(workflowId: string, triggerNodeId: string, eventKey: string, source?: DeliverySource): Receipt | undefined;
    /** Called inside the admission transaction, so rejected test requests leave no durable draft. */
    retainTestSnapshot(path: string, id: string): void;
    parallelChild(id: string): boolean;
    latestCooldown(): number;
    rateLimit(target: string): number;
    holdRate(target: string, until: number): void;
    claim(allowParallel?: boolean, batchLimit?: number, lane?: 'business' | 'ordinary' | 'all', live?: boolean): {
        generation: number | undefined;
        receipt: Receipt;
        items: TriggerEvent['items'];
    } | undefined;
    continuation(id: string): {
        checkpoint: Checkpoint & {
            decisionRef?: string;
        };
        resume?: WaitResult;
    } | undefined;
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
    beginJournal(state: Checkpoint, mode: 'keyed' | 'manual', spec?: CompensationSpec, operationScoped?: boolean, binding?: string, decisionRef?: string): JournalItem;
    endJournal(id: string): "complete" | "review";
    leaveCheckpoint(id: string): void;
    effects(id: string): Record<string, string | number | null>[];
    withinKeyedRetryWindow(id: string, item: number): boolean;
    /**
     * Whether `reconcile(retryKeyed)` may resend this unknown effect with the same key. Its key
     * must be one the lost send used: a row with no recorded request (ADR 0004 §7: reserved by
     * a restored run, or marked by markRestored before it was sent) may not have been.
     */
    canRetryKeyed(id: string, key: string): boolean;
    reconcile(id: string, key: string, decision: Reconciliation, result: JsonObject): boolean;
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
    markRestored(): {
        runs: number;
        effects: number;
        operationEffects: number;
        review: number;
    };
    waitInfo(id: string): Record<string, string | number | null> | undefined;
    transitions(id: string): {
        nodeId: string;
        at: number;
        reason: string;
    }[];
    suspend(state: Checkpoint, request: SuspensionRequest, now: number, decisionRef?: string): void;
    /** Commands due to be sent or looked up, with what to send (ADR 0004 §2). */
    dueHostCommands(now: number, id?: string): {
        type: string;
        commandId: string;
        operationId: string;
        input: JsonObject;
        sent: boolean;
    }[];
    /** When the next command falls due, if any. */
    nextHostCommandAt(): number | undefined;
    /**
     * Records that a command is going out. A run cancel saved first wins, whether it
     * abandoned the command or not, so a canceled run's unsent command is never sent. Its outcome stays unknown until settled.
     */
    markHostCommandSent(commandId: string): boolean;
    /** Holds a command whose outcome is still unknown until `at`. */
    deferHostCommand(commandId: string, at: number): void;
    /**
     * Saves a command's final outcome and resumes the run that waits on it. A canceled run
     * takes no branch: the outcome is noted on its transitions instead (ADR 0004 §4).
     * Returns whether a run was resumed.
     */
    settleHostCommand(commandId: string, outcome: SettledHostCommandOutcome, now: number): boolean;
    /** A command row, for operators and tests. */
    hostCommand(commandId: string): Record<string, string | number | null> | undefined;
    /**
     * Matches a host decision to its binding and resumes the run waiting on it, once (ADR 0003
     * §6). The binding is found by operation, step and occurrence; its request ID must agree.
     * A decision with no binding yet is held in a row with no run, and matched when the wait
     * is saved (H-A13). Every event is recorded once in operator_audit under its event ID,
     * so a redelivered event gets the same answer. Nothing else is read from the event.
     */
    acceptApprovalDecision(organization: string, eventId: string, decision: ApprovalDecision, now: number): ApprovalDecisionOutcome;
    /** The approval binding attached to a run, if any. A run that takes over a request takes its binding. */
    approvalBinding(runId: string): Record<string, string | number | null> | undefined;
    /**
     * Bindings whose create request is unsent, or sent with no known outcome, for runs that
     * still wait on them: each with its idempotency key and the request to send.
     */
    pendingApprovalCreates(key?: string): {
        key: string;
        request: ApprovalCreateRequest;
    }[];
    /** Records that a create request is going out. Its outcome stays unknown until settled. */
    markApprovalSent(key: string): boolean;
    /** Approval requests whose query time has come (ADR 0003 §7). */
    dueApprovalQueries(now: number, key?: string): {
        key: string;
        runId: string;
        requestId: string;
        operationId: string;
        approvalStepId: string;
        occurrence: number;
    }[];
    /** When the next approval query is due, if any wait needs one. */
    nextApprovalQuery(): number | undefined;
    /**
     * Puts the next query of a still-pending request one query interval away. `note`, when
     * given, is recorded as a transition of the waiting run.
     */
    rescheduleApprovalQuery(key: string, runId: string, now: number, note?: string): void;
    /**
     * Moves a query that failed to its retry time, so the next batch of due queries reaches
     * other requests instead of the same failing ones.
     */
    deferApprovalQuery(key: string, runId: string, queryAt: number): void;
    /** Records an approval event on a run's transitions, such as an answer that was not used. */
    noteApproval(runId: string, reason: string, now: number): void;
    /** Cancel intents not yet confirmed by the host, with what a create retry would need. */
    pendingApprovalCancels(key?: string): {
        key: string;
        runId: string;
        requestId: string | null;
        createState: string;
        request: ApprovalCreateRequest;
    }[];
    /**
     * Confirms a cancel intent the host never has to see: the create was never sent, or the
     * host refused it, so no request exists there. Returns whether it was confirmed.
     */
    confirmApprovalCancelLocally(key: string, runId: string, now: number): boolean;
    /**
     * Records the host's answer to a cancel. A request the host had already decided keeps
     * that decision, matched like a decision event; the canceled run still takes no branch.
     */
    settleApprovalCancel(key: string, runId: string, outcome: {
        status: 'canceled';
    } | {
        status: 'alreadyTerminal';
        decision: ApprovalDecision;
    }, now: number): ApprovalDecisionOutcome | undefined;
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
    settleApprovalCreate(key: string, outcome: {
        status: 'created' | 'existing';
        requestId: string;
    } | {
        status: 'conflict' | 'rejected';
        reason: string;
    }): boolean;
    resolveWait(id: string, token: string, reason: 'event' | 'canceled' | 'timer', data: JsonObject, now: number): boolean;
    dueWaits(now: number): Record<string, string | number | null>[];
    compensationInfo(root: string): {
        outcome: import("@draflow/core").RunStatus | null;
        id: string | number | null;
        state: string | number;
        steps: Record<string, string | number | null>[];
    };
    compensate(root: string): string;
    retryCompensation(root: string, failure: string): string;
    decisionRef(runId: string): string | undefined;
    finish(receipt: Receipt, summary: ExecutionSummary, detail: ExecutionDetail, interrupted?: boolean, decisionRef?: string): void;
    recover(): void;
    stats(): {
        queued: number;
        waiting: number;
        review: number;
        /** Since the oldest queued run was accepted. A resumed run counts from its acceptance too. */
        oldestQueuedMs: number;
        /**
         * @deprecated The same value as `oldestQueuedMs`, under a name that says otherwise: it
         * measures queued runs, not waits (C1 plan D-C1-5). Kept for existing callers.
         */
        oldestWaitMs: number;
        interrupted: number;
        failed: number;
    };
    close(): void;
}
export { ExecutionLedger as SqliteLedger };
//# sourceMappingURL=sqlite.d.ts.map