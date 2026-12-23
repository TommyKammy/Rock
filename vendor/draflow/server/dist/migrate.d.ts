import { type SharedOptions } from './postgres.js';
export declare function migrateLedger(path: string, options: SharedOptions): {
    organization: string;
    fingerprint: string;
    counts: Record<string, number>;
};
//# sourceMappingURL=migrate.d.ts.map