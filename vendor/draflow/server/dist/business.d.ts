import { type JsonObject } from '@draflow/core';
export interface BusinessDelivery {
    organization: string;
    project: string;
    event: string;
    rule: string;
    revision: number;
    proposal: JsonObject;
}
export declare const businessAttemptsSchema = "CREATE TABLE IF NOT EXISTS business_attempts(run TEXT PRIMARY KEY REFERENCES runs(runId), attempts INTEGER NOT NULL);";
export declare const businessSchema = "\nCREATE TABLE IF NOT EXISTS business_publications (workflow TEXT PRIMARY KEY, revision INTEGER NOT NULL);\nCREATE TABLE IF NOT EXISTS business_receipts (delivery TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, run TEXT NOT NULL UNIQUE REFERENCES runs(runId));";
export declare function describeDelivery(d: BusinessDelivery): {
    key: string;
    fingerprint: string;
    workflow: string;
    document: import("@draflow/core").Workflow;
};
//# sourceMappingURL=business.d.ts.map