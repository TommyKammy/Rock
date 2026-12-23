import { NodeRegistry, type EvidenceKind, type Checkpoint, type ExecutionEngineOptions, type ExecutionLimits, type Item, type JournalItem, type JsonObject, type NodeType, type RunResult, type SuspensionRequest, type WaitResult, type Workflow, type WorkflowNode } from '@draflow/core';
import type { ExecutionLedger, Receipt } from './sqlite.js';
/** Private, immutable host storage. Shared workers must see the same objects. */
export interface DecisionArchive {
    put(digest: string, document: string, expiresAt: number): void;
    get(digest: string): string | undefined;
}
export declare class SqliteDecisionArchive implements DecisionArchive {
    #private;
    constructor(path: string);
    put(digest: string, document: string, expiresAt: number): void;
    get(digest: string): string | undefined;
    prune(): number | bigint;
    close(): void;
}
export interface DecisionAuditOptions {
    archive: DecisionArchive;
    workflowIds: readonly string[];
    /** Immutable application build (including the engine and node packages). */
    buildId: string;
    retentionMs: number;
    /** Cumulative size of the archived checkpoints and result per run, default 4 MiB. */
    maxBytes?: number;
    /** Trusted offline factory from the optional rule-node package. Never a live resolver. */
    recordedRuleNode?: (records: readonly unknown[]) => NodeType;
}
export declare function checkAuditOptions(options: DecisionAuditOptions): void;
export declare function digest(value: unknown): string;
/** Use the closed list even for nodes that declare themselves pure. */
export declare function offlineRegistry(options: DecisionAuditOptions, workflow: Workflow, rules: unknown[]): NodeRegistry | undefined;
type Visit = {
    nodeId: string;
    runIndex: number;
};
type Wait = Visit & {
    request: SuspensionRequest;
    response?: WaitResult;
};
type Http = Visit & {
    index: number;
    requestDigest: string;
    result: JsonObject;
};
type Fact = Visit & {
    value: unknown;
};
export declare function httpDigest(node: WorkflowNode, fingerprint: string, scope: unknown): string;
declare function environment(options: DecisionAuditOptions, workflow: Workflow, registry: NodeRegistry): {
    buildId: string;
    node: string;
    icu: string | undefined;
    tz: string | undefined;
    locale: string;
    zone: string;
    implementations: {
        id: string;
        type: string;
        version: number;
        implementation: string | undefined;
    }[];
};
export declare function decisionSteps(result: RunResult): {
    nodeId: string;
    runIndex: number;
    status: import("@draflow/core").TaskStatus;
    input: string;
    output: string;
    route: (string | (number | null)[])[][];
    reasons: import("@draflow/core").TaskHint[];
}[];
export interface DecisionEvidence {
    version: 1;
    priorBytes: number;
    organization: string | null;
    runId: string;
    workflowId: string;
    revision: number;
    workflowDigest: string;
    triggerNodeId: string;
    acceptedAt: number;
    expiresAt: number;
    environment: ReturnType<typeof environment>;
    limits: Partial<ExecutionLimits>;
    effectiveLimits: ExecutionLimits;
    mode: Receipt['mode'];
    eventKeyDigest: string;
    items: Item[];
    waits: Wait[];
    http: Http[];
    rules: Fact[];
    decisions: Fact[];
    result?: {
        startedAt: number;
        steps: ReturnType<typeof decisionSteps>;
    };
}
export type Unavailable = 'not-recorded' | 'unsupported' | 'expired' | 'missing' | 'integrity' | 'environment' | 'too-large' | 'storage' | 'incomplete';
export declare function readEvidence(options: DecisionAuditOptions, organization: string | null, receipt: Receipt, workflow: Workflow, link?: string): {
    evidence: DecisionEvidence;
    digest: string;
} | {
    reason: Unavailable;
};
export declare function sameEnvironment(options: DecisionAuditOptions, workflow: Workflow, registry: NodeRegistry, doc: DecisionEvidence): boolean;
/** One live segment. A checkpoint links the immutable prefix needed after a restart.
 * Evidence failures invalidate the record, never the business operation. */
export declare class DecisionRecorder {
    #private;
    readonly options: DecisionAuditOptions;
    constructor(options: DecisionAuditOptions, organization: string | null, engine: ExecutionEngineOptions, r: Receipt, workflow: Workflow, items: Item[], saved: ReturnType<ExecutionLedger['continuation']>);
    record(nodeId: string, runIndex: number, kind: EvidenceKind, value: unknown): void;
    journal(state: Checkpoint, node: WorkflowNode, live: JournalItem): JournalItem;
    suspend(state: Checkpoint, request: SuspensionRequest): string;
    save(result?: RunResult): string;
}
export {};
//# sourceMappingURL=decision-audit.d.ts.map