import { type Workflow, type WorkflowNode } from '@draflow/core';
export interface CompensationSpec {
    workflowId: string;
    revision: number;
    order: number;
    onFailure?: boolean;
    when?: {
        field: string;
        equals: string | number | boolean | null;
    };
}
export declare function compensationSpec(node: WorkflowNode): CompensationSpec | undefined;
export declare function validateCompensations(root: Workflow, publication: (id: string, rev: number) => Workflow): void;
//# sourceMappingURL=compensation.d.ts.map