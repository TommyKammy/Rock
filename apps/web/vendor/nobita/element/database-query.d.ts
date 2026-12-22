import { databaseViewColumnStates, groupFilteredDatabaseRows, type DatabaseColumn, type DatabaseData, type DatabaseRow, type DatabaseView as DatabaseViewConfig, type DatabaseViewColumn } from "../core/index.js";
import type { Translate } from './dictionary.js';
type View = DatabaseViewConfig & {
    id: string;
    name: string;
};
type Overrides = ReadonlyMap<string, {
    hide?: boolean;
    collapsed?: boolean;
}>;
/** Cached projections for one document snapshot, search and local view state.
 * No DOM references. Group visibility overrides are local to readonly views.
 */
export declare class DatabaseQuery {
    #private;
    readonly data: DatabaseData;
    readonly searchQuery: string;
    readonly readonlyActiveViewId: string | null;
    readonly overrides: Overrides | null;
    private t;
    readonly views: View[];
    readonly activeView: View;
    constructor(data: DatabaseData, searchQuery: string, readonlyActiveViewId: string | null, overrides: Overrides | null, t: Translate);
    viewColumns(view?: DatabaseViewConfig): DatabaseViewColumn[];
    viewsWithColumn(columnId: string, anchorId: string | null, after: boolean, width?: number, copyFromId?: string): DatabaseViewConfig[];
    columnStates(view?: DatabaseViewConfig): ReturnType<typeof databaseViewColumnStates>;
    visibleColumns(view?: DatabaseViewConfig): DatabaseColumn[];
    titleColumn(view?: DatabaseViewConfig): DatabaseColumn | undefined;
    rowsFor(view?: DatabaseViewConfig): DatabaseRow[];
    groupsFor(view?: DatabaseViewConfig): ReturnType<typeof groupFilteredDatabaseRows>;
    visibleKeyFor(view?: DatabaseViewConfig): string;
}
/** Structural changes require rebuilding controls even if row IDs stay stable. */
export declare function databaseStructureKey(data: DatabaseData, readonly: boolean): string;
export {};
