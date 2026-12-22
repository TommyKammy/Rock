import type { DatabaseData, DatabaseRelationConfig, DatabaseRow, Doc } from './types.js';
export interface RelationChange {
    sourceId: string;
    sourceRowId: string;
    columnId: string;
    target: DatabaseRelationConfig;
    targetRowId: string;
    linked: boolean;
}
export declare function compatibleReverse(config: DatabaseRelationConfig | undefined, sourceId: string, columnId: string, pageId?: string): boolean;
/** Include both old and new bindings when a paired column is removed or retargeted. */
export declare function relationChanges(sourceId: string, before?: DatabaseData, after?: DatabaseData): RelationChange[];
export declare function clearDatabaseColumnCells(rows: DatabaseRow[], columnId: string): DatabaseRow[];
/** Omit the replacement when the source block was removed from the document. */
export declare function updateDatabaseRelations(doc: Doc, sourceId: string, before: DatabaseData, after?: DatabaseData): Doc;
