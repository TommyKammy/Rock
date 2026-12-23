import { type CredentialFetch, type JsonObject, type WorkflowNode } from '@draflow/core';
export declare function pageConfig(node: WorkflowNode): {
    concurrency: number;
    orderKey: string;
    recoverable: boolean;
    retention: number;
    scope: string;
    keyLifetimeMs: number;
    url: URL;
    pageSize: number;
    batchSize: number;
    maxPages: number;
    maxItems: number;
    maxBytes: number;
    sumField: string;
    maxAttempts: number;
    deadlineMs: number;
};
export declare function readPage(fetchPage: CredentialFetch, workflowId: string, node: WorkflowNode, cursor: string | null, signal: AbortSignal, since?: string | null): Promise<{
    rows: JsonObject[];
    token: string | null;
    next: string | null;
    bytes: number;
}>;
export declare function retryTime(header: string | null, now: number, attempt: number): number;
//# sourceMappingURL=pages.d.ts.map