import { AsyncLocalStorage } from 'node:async_hooks';
export interface SharedOptions {
    connectionString: string;
    organization: string;
    leaseMs?: number;
    pollMs?: number;
    role?: 'all' | 'worker' | 'intake' | 'scheduler';
    maxActiveRuns?: number;
    maxTargetRequests?: number;
    rateAccounts?: Record<string, string>;
}
type Value = number | string | null;
type Result = {
    rows: Record<string, Value>[];
    changes: number;
    error?: string;
};
export declare function validateOrganization(id: string): void;
export declare class OwnershipLost extends Error {
}
export declare class PostgresDatabase {
    #private;
    readonly options: SharedOptions;
    readonly clockSql = "floor(extract(epoch from clock_timestamp())*1000)::bigint";
    readonly owner: `${string}-${string}-${string}-${string}-${string}`;
    readonly leaseMs: number;
    readonly schema: string;
    readonly lease: AsyncLocalStorage<{
        id: string;
        generation: number;
    }>;
    onDisconnect?: () => void;
    constructor(options: SharedOptions);
    raw(sql: string, values?: Value[]): Result;
    begin(): void;
    commit(): void;
    rollback(): void;
    assertOwner(): void;
    checkDispatch(): void;
    atomic<T>(fn: () => T): T;
    exec(sql: string): void;
    prepare(sql: string): {
        all: (...v: Value[]) => Record<string, Value>[];
        get: (...v: Value[]) => Record<string, Value> | undefined;
        run: (...v: Value[]) => Result;
    };
    /** Only for explicitly selected, single-statement reads of committed data.
     * A worker with a lease must still pass the ownership checks around its work. */
    snapshot(sql: string): {
        get: (...v: Value[]) => Record<string, Value> | undefined;
        all: (...v: Value[]) => Record<string, Value>[];
    };
    acquire(id: string): number;
    ownsLiveRun(id: string): boolean;
    unleasedRuns(): Record<string, Value>[];
    now(): number;
    /** A host sweep runs outside the run lease. Hold a nonblocking, session-scoped lock
     * across the port call and settlement, never a transaction or the organization lock.
     * A disconnect releases the lock; the next worker still needs the same idempotency key. */
    tryHostCall(key: string): (() => void) | undefined;
    hostRetry(key: string): {
        attempts: number;
        at: number;
    } | undefined;
    setHostRetry(key: string, attempts: number, at: number): void;
    clearHostRetry(key: string): void;
    reserveTarget(key: string): {
        delay: number;
        release?: never;
    } | {
        delay: number;
        release: () => void;
    };
    holdTarget(key: string, until: number): void;
    heartbeat(): void;
    close(): void;
}
export {};
//# sourceMappingURL=postgres.d.ts.map