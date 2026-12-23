import { type NodeRegistry, type Workflow, type WorkflowNode } from '@draflow/core';
import { type CheckGrant } from './http-auth.js';
type GrantStatus = ReturnType<CheckGrant> | 'runtime' | 'anonymous' | 'invalidBinding' | 'invalidDestination';
export interface PublicationImpact {
    grantStatus?: GrantStatus;
    workflowId: string;
    revision: number | null;
    nodeId: string;
    nodeName: string;
    phase: 'execution' | 'compensation';
    kind: 'read' | 'write' | 'unknown' | 'undeclared' | 'blocked';
    mayRedirect?: true;
    method?: string | null;
    destination?: string | null;
    credentialRefs: string[];
}
export declare function webhookPath(node: WorkflowNode): string;
export interface CallSite {
    sourceWorkflow: string;
    sourceRevision: number | null;
    nodeId: string;
    kind: 'call' | 'pages' | 'compensation';
    workflowId: string;
    revision: number;
    order?: number;
    onFailure?: boolean;
    conditional?: boolean;
}
type CallSites = Map<string, Map<string, CallSite>>;
type Load = (id: string, revision: number) => Workflow;
export declare function previewWorkflow(root: Workflow, registry: NodeRegistry, load: Load, sites?: CallSites, check?: CheckGrant): {
    workflowId: string;
    workflowName: string;
    triggers: {
        nodeId: string;
        nodeName: string;
        type: string;
        path?: string;
        schedule?: import("./schedule.js").Schedule;
        effects: PublicationImpact[];
    }[];
};
export declare function compareWorkflows(active: Workflow | null, proposed: Workflow, registry: NodeRegistry, load: Load, check?: CheckGrant): {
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
    added: PublicationImpact[];
    removed: PublicationImpact[];
    addedCalls: CallSite[];
    removedCalls: CallSite[];
}[];
export {};
//# sourceMappingURL=preview.d.ts.map