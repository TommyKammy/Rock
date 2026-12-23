import { type Workflow } from '@draflow/core';
import { type DecisionAuditOptions, type DecisionEvidence, type Unavailable } from './decision-audit.js';
import type { Receipt } from './sqlite.js';
type Difference = {
    nodeId: string;
    runIndex: number;
    field: 'order' | 'arguments' | 'route' | 'reasons' | 'input' | 'output' | 'status';
};
export type DecisionComparison = {
    status: 'unavailable';
    reason: Unavailable;
} | {
    status: 'matched' | 'different';
    revision: number;
    comparedRevision: number;
    differences: Difference[];
};
/** No NodeHost, scheduler, credential provider, real journal, approval or command ports.
 * Stop before using an answer to a different question, including a changed operation order. */
export declare function compareDecision(options: DecisionAuditOptions, receipt: Receipt, original: Workflow, candidate: Workflow, comparedRevision: number, doc: DecisionEvidence): Promise<DecisionComparison>;
export {};
//# sourceMappingURL=decision-replay.d.ts.map