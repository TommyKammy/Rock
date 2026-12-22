import type { DatabaseView } from './database-view.js';
import type { DatabaseRow, DatabaseView as DatabaseViewConfig } from "../core/index.js";
type DatabaseBoardContext = Pick<DatabaseView, 'host' | 't' | 'element' | 'readonly' | 'data' | 'query' | 'richText' | 'popovers' | 'instanceId' | 'getContentSignal' | 'getSyncedData' | 'getScrollElement' | 'clearSelectedRow' | 'setPendingBoardFocus' | 'openDetailPanel' | 'currentCell' | 'commitCell' | 'commitDeletedRows' | 'history' | 'render'>;
/** Manages Kanban board rendering, card drag-reorder, group actions, and value sync. */
export declare class DatabaseBoardController {
    #private;
    constructor(ctx: DatabaseBoardContext);
    isEditingGroupTitle(view: DatabaseViewConfig): boolean;
    destroy(): void;
    render(view: DatabaseViewConfig): HTMLElement;
    clearDropIndicators(): void;
    syncValues(force?: boolean): void;
    addCard(view: DatabaseViewConfig, groupKey: string | undefined, position: 'start' | 'end'): void;
    openGroupMenu(anchor: HTMLElement, view: DatabaseViewConfig, groupKey: string, rows: readonly DatabaseRow[]): void;
    moveCard(rowId: string, targetGroupKey: string, targetRowId?: string, before?: boolean, sourceGroupKey?: string): void;
}
export {};
