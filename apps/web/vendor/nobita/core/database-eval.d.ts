import type { Block, DatabaseCell, DatabaseData, DatabaseResolver, DatabaseRow } from './types.js';
export declare const computedDisplay: (cell: DatabaseCell) => string | undefined;
export declare function documentEvaluation(blocks: readonly Block[], external?: DatabaseResolver): DatabaseEvalContext;
export declare function formulaNames(source: string, data: DatabaseData, resolve: DatabaseResolver, display?: boolean): string;
export declare function documentDatabases(blocks: readonly Block[]): Map<string, DatabaseData>;
/** One context per consumer. All computed cells live in its transient query projection. */
export declare class DatabaseEvalContext {
    #private;
    readonly resolve: DatabaseResolver;
    constructor(resolve?: DatabaseResolver);
    /** Get the evaluated row after projecting its containing database. */
    row(row: DatabaseRow): DatabaseRow;
    project(data: DatabaseData): DatabaseData;
}
/** Remove transient values before committing an edit made against the query projection. */
export declare function storedDatabase(data: DatabaseData): DatabaseData;
