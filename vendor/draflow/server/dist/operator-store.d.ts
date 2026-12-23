import type { NodeHost } from './host.js';
type Value = string | number | null;
type Row = Record<string, Value>;
type Statement = {
    get(...v: Value[]): Row | undefined;
    all(...v: Value[]): Row[];
    run(...v: Value[]): unknown;
};
export declare const roles: readonly ['viewer', 'operator', 'publisher', 'admin', 'disabled'];
type Role = (typeof roles)[number];
export declare const grants: readonly ['reconcile', 'compensate', 'credentials'];
type Grant = (typeof grants)[number];
export interface Policy {
    role: Role;
    grants?: Grant[];
}
export interface Identity extends Policy {
    actor: string;
    organization: string;
}
export declare class OperatorError extends Error {
    readonly status: number;
    constructor(status: number);
}
export declare function validPolicy(p: unknown): p is Policy;
export declare class OperatorStore {
    private sql;
    private atomic;
    private now;
    private shared;
    constructor(sql: (q: string) => Statement, atomic: <T>(fn: () => T) => T, now: () => number, shared: boolean);
    credentialAccess(id: string): Row | undefined;
    heartbeat(worker: string): void;
    private list;
    private detail;
    private guidance;
    recordAlerts(org: string, evaluate: (metrics: ReturnType<OperatorStore['metrics']>) => {
        kind: string;
        run: string | null;
    }[]): {
        kind: string;
        run: string | null;
        active: boolean;
        organization: string;
    }[];
    metrics(): {
        now: number;
        recovered: Row[];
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
    /**
     * The approval requests a run waits or waited on, with what Draflow knows of each
     * (H-A10): whether the create reached the host, a cancel still on its way, when the next
     * query goes out and how many failed since the host last answered one. The operation ID
     * and the host's request ID let an operator find the request in the host. Answers and
     * reasons stay in the host.
     */
    private approvals;
    /**
     * The ledger's observations for operators (D-C1-5, the proposal's §12.3), read only when
     * the operator API asks: the monitor's sampling reads `metrics()` alone. Ages are in
     * milliseconds from the ledger's clock; each comes with the run it was measured on, so an
     * operator opens that run's detail for its operation and tenant instead of reading them
     * off a label. Totals count from the ledger's upgrade to version 11.
     */
    observations(): {
        approvalWaits: number;
        oldestApprovalWaitMs: number;
        oldestApprovalRun: string | number | null;
        approvalQueriesFailing: number;
        approvalQueryFailingRun: string | number | null;
        approvalCancelsPending: number;
        approvalCancelPendingRun: string | number | null;
        overdueWaits: number;
        overdueWaitMs: number;
        overdueWaitRun: string | number | null;
        resumeLagMs: number;
        resumeLagRun: string | number | null;
        deliveryConflicts: number;
        duplicates: {
            deliveries: number;
            businessDeliveries: number;
            approvalDecisions: number;
        };
        versionConflicts: {
            hostCommands: number;
            operator: number;
        };
    };
    execute(host: NodeHost, principal: Identity, q: Record<string, unknown>): unknown;
    private authorized;
}
export {};
//# sourceMappingURL=operator-store.d.ts.map