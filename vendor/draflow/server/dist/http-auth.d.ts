import { AsyncLocalStorage } from 'node:async_hooks';
import type { CredentialBinding, CredentialFetch, FetchLike } from '@draflow/core';
export type HttpGrant = {
    id: string;
    workflowId: string;
    nodeId: string;
    origin: string;
} & ({
    kind: 'bearer';
} | {
    kind: 'apiKey';
    header: string;
});
export interface HttpAuth {
    organization?: string;
    grants: readonly HttpGrant[];
    versions?: Readonly<Record<string, readonly string[]>>;
    /** Null disables the credential. Rechecked after asynchronous resolution and rate waits. */
    currentVersion?(id: string): string | null | undefined;
    resolve(id: string, version?: string): Promise<string | undefined> | string | undefined;
}
export declare const recordedTransport: AsyncLocalStorage<{
    defer(): void;
    dispatch(): void;
}>;
export interface RateGate {
    reserve?(target: string): {
        delay: number;
        release?: () => void;
    };
    remaining(target: string): number;
    wait(ms: number, signal?: AbortSignal | null): Promise<void>;
    hold(target: string, header: string | null): void;
}
export declare const sharedRateLimit: AsyncLocalStorage<RateGate>;
export declare class UnsentCredentialError extends Error {
}
export declare class ReadDeferred extends Error {
    readonly delayMs: number;
    constructor(delayMs: number);
}
export declare class ReadThrottled extends Error {
    readonly status: number;
    readonly retryAfter: string | null;
    constructor(status: number, retryAfter: string | null);
}
export declare function permitsCredentialDestination(target: URL): boolean;
export type CheckGrant = (binding: CredentialBinding & {
    id: string;
}, origin: string) => 'noGrant' | 'matched' | 'unavailable';
export declare function previewGrantCheck(auth?: Pick<HttpAuth, 'grants' | 'currentVersion'>): CheckGrant;
export declare function serverHttp(fetchFn: FetchLike, limit: number, auth?: HttpAuth, activeGate?: () => RateGate | undefined): CredentialFetch;
//# sourceMappingURL=http-auth.d.ts.map