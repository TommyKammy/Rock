import type { DatabaseView } from './database-view.js';
import type { DatabaseRow } from "../core/index.js";
import { type FloatingAnchor } from './floating.js';
type DatabasePopoversContext = Pick<DatabaseView, 'host' | 't' | 'element' | 'readonly' | 'data' | 'query' | 'getEventsSignal' | 'openDetailPanel' | 'rowMoves' | 'commitCell' | 'updateActiveView' | 'patchViewColumn' | 'setFilterTree' | 'setGroupProperty' | 'addView' | 'moveView' | 'moveGroup' | 'moveColumn' | 'duplicateColumn' | 'deleteColumn' | 'insertColumn' | 'commitColumnFields' | 'addColumnOfType' | 'addFilterForColumn' | 'defaultGroupColumn' | 'insertRow' | 'duplicateRow' | 'deleteRow'>;
/** Manages floating popovers for views, queries, columns, rows, and cell pickers. */
export declare class DatabasePopoversController {
    #private;
    constructor(ctx: DatabasePopoversContext);
    showPopover(anchor: HTMLElement | FloatingAnchor, content: HTMLElement): void;
    closePopover(): void;
    destroy(): void;
    openAddViewMenu(anchor: HTMLElement): void;
    openViewMenu(anchor: HTMLElement): void;
    openViewProperties(anchor: HTMLElement): void;
    openRenameView(anchor: HTMLElement): void;
    openSortPopover(anchor: HTMLElement): void;
    openStatPopover(columnId: string, anchor: HTMLElement, rows: readonly DatabaseRow[]): void;
    openFilterPopover(anchor: HTMLElement | FloatingAnchor): void;
    openGroupPopover(anchor: HTMLElement): void;
    openAddPropertyMenu(anchor: HTMLElement): void;
    openMultiSelectPopover(columnId: string, rowId: string, anchor: HTMLElement): void;
    openFilesPopover(columnId: string, rowId: string, anchor: HTMLElement): void;
    openImagePopover(columnId: string, rowId: string, anchor: HTMLElement): void;
    openPeoplePopover(columnId: string, rowId: string, anchor: HTMLElement): void;
    openComputed(columnId: string, anchor: HTMLElement | FloatingAnchor, rowId?: string): Promise<void>;
    openColumnPopover(columnId: string, anchor: HTMLElement | FloatingAnchor): void;
    openRowPopover(rowId: string, anchor: HTMLElement | FloatingAnchor): void;
    openSelectPopover(columnId: string, rowId: string, anchor: HTMLElement): void;
}
export {};
