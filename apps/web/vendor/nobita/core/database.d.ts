import { DatabaseEvalContext } from './database-eval.js';
import type { DatabaseCell, DatabaseColumn, DatabaseColumnType, DatabaseData, DatabaseFilterGroup, DatabaseFilterOperator, DatabaseRow, DatabaseSort, DatabaseStatType, DatabaseVariant, DatabaseView, DatabaseViewType } from './types.js';
export declare const DATABASE_COLUMN_TYPES: readonly DatabaseColumnType[];
export declare const isDatabaseColumnType: (value: unknown) => value is DatabaseColumnType;
export declare const DATABASE_FILTER_OPERATORS: readonly DatabaseFilterOperator[];
export declare const DATABASE_STAT_TYPES: readonly DatabaseStatType[];
export declare const DATABASE_STAT_LABELS: Record<DatabaseStatType, string>;
export declare const DEFAULT_DATABASE_COLUMN_WIDTH = 180;
export declare const MIN_DATABASE_COLUMN_WIDTH = 100;
export declare const MAX_DATABASE_COLUMN_WIDTH = 480;
export declare function createDatabaseView(type?: DatabaseViewType, name?: string): DatabaseView & {
    id: string;
    name: string;
};
export declare function createDatabaseColumn(name: string, type?: DatabaseColumnType, options?: string[], data?: Record<string, unknown>): DatabaseColumn;
export declare function createDatabaseRow(cells?: Record<string, DatabaseCell>): DatabaseRow;
export interface CreateDatabaseOptions {
    variant?: DatabaseVariant;
    columns?: DatabaseColumn[];
    rows?: DatabaseRow[];
}
/** A ready-to-edit typed database. The `table` variant is kept for legacy documents. */
export declare function createDatabaseData(options?: CreateDatabaseOptions): DatabaseData;
/** Validate untrusted database props, filling ids and defaults. */
export declare function normalizeDatabaseData(value: unknown, fallbackVariant?: DatabaseVariant): DatabaseData;
export declare function cloneDatabaseCell(cell: DatabaseCell): DatabaseCell;
/** Deep clone preserving ids (used by cloneDoc and snapshots). */
export declare function cloneDatabaseData(data: DatabaseData): DatabaseData;
/** Deep clone with fresh row and column ids (copy, duplicate, paste). */
export declare function duplicateDatabaseData(data: DatabaseData, sourceId?: string, copyId?: string): DatabaseData;
export declare function databaseCellText(cell: DatabaseCell | undefined, type: DatabaseColumnType, evaluation?: {
    context: DatabaseEvalContext;
    row: DatabaseRow;
    columnId: string;
}): string;
export declare function databaseCellDisplay(cell: DatabaseCell | undefined, type: DatabaseColumnType, evaluation?: {
    context: DatabaseEvalContext;
    row: DatabaseRow;
    columnId: string;
}): string;
export declare function databaseSorts(view: DatabaseView): DatabaseSort[];
export declare function databaseViews(data: DatabaseData): DatabaseView[];
export interface DatabaseViewColumnState {
    column: DatabaseColumn;
    width: number;
    hide: boolean;
    stat?: DatabaseStatType;
}
/** Ordered columns for a view, including hidden ones. */
export declare function databaseViewColumnStates(data: DatabaseData, view?: DatabaseView): DatabaseViewColumnState[];
/** Visible columns in view order. */
export declare function databaseVisibleColumns(data: DatabaseData, view?: DatabaseView): DatabaseColumn[];
export declare function databaseTitleColumn(data: DatabaseData, view?: DatabaseView): DatabaseColumn | undefined;
/** Saved active view, or a table view derived from the legacy fields. */
export declare function databaseView(data: DatabaseData): DatabaseView;
/** Rows in display order, applying the saved view sort or legacy sort. */
export declare function sortedDatabaseRows(data: DatabaseData, context?: DatabaseEvalContext): DatabaseRow[];
/** Filter tree for a view, deriving it from legacy filters when needed. */
export declare function databaseFilterGroup(view: DatabaseView): DatabaseFilterGroup;
/** Rows after filters and sorting for a view. */
export declare function filteredDatabaseRows(data: DatabaseData, view?: DatabaseView, context?: DatabaseEvalContext): DatabaseRow[];
/** Transient search across every cell in the given rows. */
export declare function searchDatabaseRows(data: DatabaseData, rows: readonly DatabaseRow[], query: string, context?: DatabaseEvalContext): DatabaseRow[];
/** Display value for a table footer statistic. */
export declare function databaseStatValue(rows: readonly DatabaseRow[], column: DatabaseColumn, type: DatabaseStatType | undefined, context?: DatabaseEvalContext): string;
export interface DatabaseGroup {
    key: string;
    label: string;
    rows: DatabaseRow[];
    hidden?: boolean;
    collapsed?: boolean;
}
/** Group filtered rows for a board or grouped view. */
export declare function groupedDatabaseRows(data: DatabaseData, view?: DatabaseView, context?: DatabaseEvalContext): DatabaseGroup[];
/** Group rows already filtered and sorted for this view. */
export declare function groupFilteredDatabaseRows(data: DatabaseData, view: DatabaseView, rows: DatabaseRow[]): DatabaseGroup[];
export declare function databaseRowNumber(data: DatabaseData, rowId: string): number;
