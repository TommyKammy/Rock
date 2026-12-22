import { DatabaseQuery } from './database-query.js';
import { type Viewport } from './virtualizer.js';
export { styles } from './database-styles.js';
import type { Translate } from './dictionary.js';
import { type DatabaseResolver, type DatabaseTarget } from "../core/index.js";
import type { DatabaseCell, DatabaseColumn, DatabaseColumnType, DatabaseData, DatabaseFilterGroup, DatabaseRow, DatabaseView as DatabaseViewConfig, DatabaseViewColumn, InlineRun, PageInfo } from "../core/index.js";
import type { BlockHost } from './bridge.js';
import { DatabasePopoversController } from './database-popovers.js';
import { DatabaseRichTextController } from './database-rich-text.js';
export type DatabaseImageUploader = (file: File) => string | {
    src: string;
} | Promise<string | {
    src: string;
}>;
export interface DatabaseHost {
    mediaUrl: BlockHost['mediaUrl'];
    readonly t: Translate;
    databaseId: string;
    readonly pageId: string;
    resolveDatabase: DatabaseResolver;
    databaseTargets(query: string): Promise<readonly DatabaseTarget[]>;
    observeDatabases(fn: () => void): () => void;
    readonly readonly: boolean;
    readonly uploadImage?: DatabaseImageUploader | undefined;
    resolvePage?: (pageId: string) => PageInfo | null;
    commit(data: DatabaseData, options?: {
        mergeKey?: string;
    }): void;
    undo(): void;
    redo(): void;
    leaveGrid(backwards: boolean): boolean;
    focusAfter(): void;
}
export declare class DatabaseView {
    #private;
    private viewport;
    readonly element: HTMLElement;
    readonly instanceId: string;
    get host(): DatabaseHost;
    get t(): Translate;
    get query(): DatabaseQuery;
    get popovers(): DatabasePopoversController;
    get richText(): DatabaseRichTextController;
    get data(): DatabaseData;
    get readonly(): boolean;
    getEventsSignal(): AbortSignal;
    getContentSignal(): AbortSignal;
    getSyncedData(): DatabaseData | null;
    getScrollElement(): HTMLElement | null;
    clearSelectedRow(id: string): void;
    setPendingBoardFocus(id: string): void;
    openDetailPanel(id: string): void;
    get localState(): {
        query: string;
        open: boolean;
        view: string | null;
        groups: Map<string, {
            hide?: boolean;
            collapsed?: boolean;
        }>;
        filters: Set<string>;
    };
    constructor(host: DatabaseHost, data: DatabaseData, state: DatabaseView['localState'] | undefined, viewport: Viewport);
    update(data: DatabaseData): void;
    setReadonly(readonly: boolean): void;
    focusFirstCell(): void;
    focusCell(rowId: string, columnId: string, at?: 'start' | 'end'): void;
    destroy(): void;
    updateActiveView(patch: Partial<DatabaseViewConfig>): void;
    patchViewColumn(columnId: string, patch: Partial<DatabaseViewColumn>, options?: {
        move?: number;
    }): void;
    setFilterTree(filter: DatabaseFilterGroup): void;
    setGroupProperty(key: string, patch: {
        hide?: boolean;
        collapsed?: boolean;
    }): void;
    /** ---- rendering ---- */
    render(): void;
    addView(type: 'table' | 'board'): void;
    moveView(direction: 1 | -1): void;
    /** ---- table drag, resize, selection & sync ---- */
    history(redo: boolean): void;
    defaultGroupColumn(): string | undefined;
    moveGroup(key: string, direction: 1 | -1): void;
    addFilterForColumn(columnId: string): void;
    moveColumn(columnId: string, direction: 1 | -1): void;
    rowMoves(id: string, key?: string): {
        label: string;
        action: () => void;
    }[];
    duplicateColumn(columnId: string): void;
    currentCell(rowId: string, columnId: string): DatabaseCell | undefined;
    /** ---- data mutations ---- */
    commitTextRuns(rowId: string, columnId: string, runs: readonly InlineRun[], mergeKey?: string): void;
    commitRowPage(rowId: string, runs: readonly InlineRun[], mergeKey?: string): void;
    commitCell(rowId: string, columnId: string, cell: DatabaseCell, mergeKey?: string): void;
    addColumnOfType(type: DatabaseColumnType, openSettings?: boolean): void;
    insertColumn(anchorId: string, after: boolean): void;
    commitDeletedRows(deletedIds: ReadonlySet<string>): void;
    deleteRow(rowId: string): void;
    insertRow(anchorId: string | null, after: boolean): void;
    duplicateRow(rowId: string): void;
    deleteColumn(columnId: string): void;
    commitColumnFields(columnId: string, name: string, type: DatabaseColumnType, optionsText: string, extra?: (columns: DatabaseColumn[]) => DatabaseColumn[]): void;
    navigationRows(view?: DatabaseViewConfig): DatabaseRow[];
}
