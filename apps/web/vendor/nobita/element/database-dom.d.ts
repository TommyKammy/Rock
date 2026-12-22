import type { Translate } from './dictionary.js';
import type { DatabaseCell, DatabaseColumn, DatabaseColumnType, DatabaseFile, DatabaseFilter, DatabaseFilterGroup, DatabaseFilterOperator, DatabaseGroupProperty, DatabasePerson, DatabaseRow, DatabaseView as DatabaseViewConfig } from "../core/index.js";
import type { IconName } from './icons.js';
export * from './grid-dom.js';
export declare function copyCells(row: DatabaseRow): Record<string, DatabaseCell>;
export interface CellNodes {
    td: HTMLTableCellElement;
    text?: HTMLElement;
    input?: HTMLInputElement;
    button?: HTMLButtonElement;
    progress?: HTMLElement;
}
export declare const COLUMN_TYPES: readonly {
    type: DatabaseColumnType;
    label: string;
}[];
export declare const TYPE_ICON: Record<DatabaseColumnType, IconName>;
export declare const FILTER_LABELS: Record<DatabaseFilterOperator, string>;
export declare const DATABASE_ROWS_MIME = "application/x-nobita-database-rows";
export declare function isComputedColumn(column: DatabaseColumn): boolean;
/** Create a popover section title element. */
export declare function popTitle(text: string): HTMLElement;
/** Populate a select element with option entries. */
export declare function selectEl(ariaLabel: string, options: ReadonlyArray<{
    value: string;
    label: string;
    selected?: boolean;
}>): HTMLSelectElement;
export declare function filterOperators(type: DatabaseColumnType): DatabaseFilterOperator[];
export declare function defaultFilterOperator(type: DatabaseColumnType): DatabaseFilterOperator;
export declare function formatDatabaseNumber(value: string, column: DatabaseColumn): string;
export declare function detailFieldSchema(column: DatabaseColumn): string;
export declare function titleTextEditable(column: DatabaseColumn | undefined): boolean;
/** Merge a reordered visible sequence into a saved order without dropping hidden entries. */
export declare function mergeOrder(saved: readonly string[], visible: readonly string[]): string[];
/** Materialize saved group settings in visible order, keeping omitted groups. */
export declare function seedGroupSettings(saved: readonly DatabaseGroupProperty[], visibleKeys: readonly string[]): DatabaseGroupProperty[];
export declare function caretAtBoundary(element: HTMLElement, side: 'start' | 'end'): boolean;
export declare function withText(cell: DatabaseCell | undefined, value: string): DatabaseCell;
export declare function applySelectLabel(t: Translate, button: HTMLButtonElement, value: string, options?: string[], columnName?: string): void;
export declare function applyMultiLabel(t: Translate, button: HTMLButtonElement, values: string[], columnName?: string): void;
export declare function parseProgressValue(value: string | undefined): number | null;
export declare function applyProgressState(control: HTMLElement, rawValue: string | undefined, columnName: string): void;
export declare function applyImageLabel(t: Translate, button: HTMLButtonElement, src: string | null, columnName?: string): void;
export declare function applyFilesLabel(t: Translate, button: HTMLButtonElement, files: DatabaseFile[], columnName?: string): void;
export declare function applyPeopleLabel(t: Translate, button: HTMLButtonElement, people: DatabasePerson[], columnName?: string): void;
export declare function convertCell(cell: DatabaseCell, sourceType: DatabaseColumnType, targetType: DatabaseColumnType): DatabaseCell | null;
export declare function cellForGroupValue(column: DatabaseColumn, cell: DatabaseCell | undefined, groupKey: string): DatabaseCell;
export declare function defaultFilterForColumn(column: DatabaseColumn): DatabaseFilter;
export declare function removeFilterColumn(group: DatabaseFilterGroup, columnId: string): DatabaseFilterGroup;
export declare function removeColumnFromView(view: DatabaseViewConfig, columnId: string): DatabaseViewConfig;
export declare function pruneRowIdsFromViews(views: readonly DatabaseViewConfig[], deletedIds: ReadonlySet<string>): DatabaseViewConfig[];
