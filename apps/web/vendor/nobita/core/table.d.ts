import type { InlineRun, TableColumn, TableData, TableRow } from './types.js';
/** Return true if any run carries an inline formatting mark, mention, or page link. */
export declare function hasRichMarks(runs: readonly InlineRun[]): boolean;
export declare function createTableColumn(init?: {
    id?: string;
    width?: number;
    backgroundColor?: string;
}): TableColumn;
export declare function createTableRow(init?: {
    id?: string;
    backgroundColor?: string;
}): TableRow;
export declare function createTableData(options?: {
    rows?: number;
    columns?: number;
}): TableData;
/** Validate untrusted table props, filling ids and defaults. */
export declare function normalizeTableData(value: unknown): TableData;
export declare function tableCellText(row: TableRow | undefined, columnId: string): string;
/** Deep clone preserving ids (snapshots, history). */
export declare function cloneTableData(data: TableData): TableData;
/** Deep clone with fresh row and column ids (copy, duplicate, paste). */
export declare function duplicateTableData(data: TableData): TableData;
export declare function setTableCellText(data: TableData, rowId: string, columnId: string, text: string): TableData;
/** Write a rectangular or ragged grid into existing cells with one copy per changed row. */
export declare function setTableRangeText(data: TableData, rowStart: number, columnStart: number, grid: readonly (readonly string[])[]): TableData;
/** Set rich-text runs on a cell, maintaining `text` projection and omitting `runs` when plain. */
export declare function setTableCellRuns(data: TableData, rowId: string, columnId: string, runs: readonly InlineRun[]): TableData;
export declare function insertTableRow(data: TableData, afterRowId?: string | null, position?: 'before' | 'after'): {
    data: TableData;
    rowId: string;
};
export declare function deleteTableRow(data: TableData, rowId: string): TableData;
export declare function insertTableColumn(data: TableData, afterColumnId?: string | null, position?: 'before' | 'after'): {
    data: TableData;
    columnId: string;
};
export declare function deleteTableColumn(data: TableData, columnId: string): TableData;
export declare function setTableColumnWidth(data: TableData, columnId: string, width: number): TableData;
export declare function tsvCell(value: string): string;
export declare function tableToTsv(data: TableData): string;
export declare function duplicateTableRow(data: TableData, rowId: string): {
    data: TableData;
    rowId: string;
};
export declare function duplicateTableColumn(data: TableData, columnId: string): {
    data: TableData;
    columnId: string;
};
export declare function moveTableRow(data: TableData, rowId: string, direction: 1 | -1): TableData;
export declare function moveTableColumn(data: TableData, columnId: string, direction: 1 | -1): TableData;
/** Move a row immediately before or after `targetRowId` for drag reordering. */
export declare function moveTableRowTo(data: TableData, rowId: string, targetRowId: string, position?: 'before' | 'after'): TableData;
/** Move a column immediately before or after `targetColumnId` for drag reordering. */
export declare function moveTableColumnTo(data: TableData, columnId: string, targetColumnId: string, position?: 'before' | 'after'): TableData;
export declare function clearTableRow(data: TableData, rowId: string): TableData;
export declare function clearTableColumn(data: TableData, columnId: string): TableData;
export declare function setTableRowColor(data: TableData, rowId: string, color: string | undefined): TableData;
export declare function setTableColumnColor(data: TableData, columnId: string, color: string | undefined): TableData;
