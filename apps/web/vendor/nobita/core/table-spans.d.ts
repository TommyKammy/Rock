import type { TableCell, TableData } from './types.js';
export declare const MAX_CELL_TEXT_LENGTH = 10000;
export interface TableRect {
    rowStart: number;
    rowEnd: number;
    columnStart: number;
    columnEnd: number;
}
interface Occupancy {
    readonly spans: readonly Readonly<TableRect>[];
    readonly slots: ReadonlyMap<number, Readonly<TableRect>>;
}
export declare function buildTableOccupancyGrid(data: TableData): Occupancy;
export declare function tableSpanAt(data: TableData, row: number, column: number): Readonly<TableRect> | undefined;
export declare function expandTableRange(data: TableData, rect: TableRect): TableRect;
export declare function withSpan(cell: TableCell, height: number, width: number): TableCell;
/** Clear each intersecting anchor once, including spans anchored outside the range. */
export declare function clearTableRange(data: TableData, range: TableRect): TableData;
export declare function mergeTableCells(data: TableData, rect: TableRect): TableData;
export declare function unmergeTableRange(data: TableData, rect: TableRect): TableData;
export declare function unmergeTableCell(data: TableData, rowId: string, columnId: string): TableData;
/** Reconcile a single axis edit by tracking the original member IDs. */
export declare function reconcileTableAxis(data: TableData, next: TableData, axis: 'rows' | 'columns'): TableData;
export {};
