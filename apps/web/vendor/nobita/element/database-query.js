import { databaseTitleColumn, databaseViewColumnStates, databaseViews, databaseVisibleColumns, filteredDatabaseRows, groupFilteredDatabaseRows, searchDatabaseRows, } from "../core/index.js";
/** Cached projections for one document snapshot, search and local view state.
 * No DOM references. Group visibility overrides are local to readonly views.
 */
export class DatabaseQuery {
    data;
    searchQuery;
    readonlyActiveViewId;
    overrides;
    t;
    views;
    activeView;
    #rowsByViewId = new Map();
    #groupsByViewId = new Map();
    #statesByViewId = new Map();
    constructor(data, searchQuery, readonlyActiveViewId, overrides, t) {
        this.data = data;
        this.searchQuery = searchQuery;
        this.readonlyActiveViewId = readonlyActiveViewId;
        this.overrides = overrides;
        this.t = t;
        const views = databaseViews(data).map((view, index) => ({
            ...view,
            id: view.id ?? (index === 0 ? 'view-default' : `view-${index}`),
            name: view.name ?? (view.type === 'board' ? 'Board' : 'Table'),
            filters: view.filters ?? [],
        }));
        this.views = views;
        this.activeView =
            (readonlyActiveViewId !== null
                ? views.find(view => view.id === readonlyActiveViewId)
                : undefined) ??
                views.find(view => view.id === data.activeViewId) ??
                views[0];
    }
    viewColumns(view = this.activeView) {
        return this.columnStates(view).map(item => {
            const column = { id: item.column.id, width: item.width };
            if (item.hide)
                column.hide = true;
            if (item.stat)
                column.stat = item.stat;
            return column;
        });
    }
    viewsWithColumn(columnId, anchorId, after, width = 180, copyFromId) {
        return this.views.map(view => {
            const columns = this.viewColumns(view);
            if (columns.some(column => column.id === columnId))
                return view;
            let index = anchorId
                ? columns.findIndex(column => column.id === anchorId)
                : columns.length;
            if (index < 0)
                index = columns.length;
            else if (after)
                index += 1;
            const template = copyFromId
                ? columns.find(column => column.id === copyFromId)
                : undefined;
            columns.splice(index, 0, {
                ...(template ?? { id: columnId, width }),
                id: columnId,
            });
            return { ...view, columns };
        });
    }
    columnStates(view = this.activeView) {
        const key = view.id ?? '';
        const cached = this.#statesByViewId.get(key);
        if (cached)
            return cached;
        const result = databaseViewColumnStates(this.data, view);
        this.#statesByViewId.set(key, result);
        return result;
    }
    visibleColumns(view = this.activeView) {
        return databaseVisibleColumns(this.data, view);
    }
    titleColumn(view = this.activeView) {
        return databaseTitleColumn(this.data, view);
    }
    #queryRows(view) {
        const key = view.id ?? '';
        const cached = this.#rowsByViewId.get(key);
        if (cached)
            return cached;
        const filtered = filteredDatabaseRows(this.data, view);
        const matched = this.searchQuery.trim().length > 0
            ? searchDatabaseRows(this.data, filtered, this.searchQuery)
            : filtered;
        const result = { filtered, matched };
        this.#rowsByViewId.set(key, result);
        return result;
    }
    rowsFor(view = this.activeView) {
        return this.#queryRows(view).matched;
    }
    groupsFor(view = this.activeView) {
        const key = view.id ?? '';
        const cached = this.#groupsByViewId.get(key);
        if (cached)
            return cached;
        const { filtered, matched } = this.#queryRows(view);
        const allowed = matched !== filtered
            ? new Set(matched.map(row => row.id))
            : null;
        const hasOverrides = this.overrides?.size;
        const baseGroups = groupFilteredDatabaseRows(this.data, view, filtered);
        const groupedColumn = this.data.columns.find(column => column.id === view.groupBy);
        for (const group of baseGroups) {
            if (!groupedColumn || groupedColumn.type === 'checkbox' || !group.key) {
                group.label = this.t(group.label);
            }
        }
        const groups = allowed || hasOverrides
            ? baseGroups.map(group => {
                const override = hasOverrides
                    ? this.overrides.get(group.key)
                    : undefined;
                return {
                    ...group,
                    ...(override?.hide !== undefined ? { hidden: override.hide } : {}),
                    ...(override?.collapsed !== undefined
                        ? { collapsed: override.collapsed }
                        : {}),
                    ...(allowed
                        ? { rows: group.rows.filter(row => allowed.has(row.id)) }
                        : {}),
                };
            })
            : baseGroups;
        const result = view.hideEmptyGroups
            ? groups.filter(group => group.rows.length > 0)
            : groups;
        this.#groupsByViewId.set(key, result);
        return result;
    }
    visibleKeyFor(view = this.activeView) {
        if (view.type === 'board' || view.groupBy) {
            return this.groupsFor(view)
                .map(group => `${group.key}:${group.rows.map(row => row.id).join(',')}`)
                .join('\u0001');
        }
        return this.rowsFor(view).map(row => row.id).join('\u0001');
    }
}
/** Structural changes require rebuilding controls even if row IDs stay stable. */
export function databaseStructureKey(data, readonly) {
    const views = data.views ?? (data.view ? [data.view] : []);
    return JSON.stringify({
        readonly,
        variant: data.variant,
        columns: data.columns.map(column => [
            column.id,
            column.name,
            column.type,
            column.options?.join('\u0001') ?? '',
            column.data ?? null,
        ]),
        rows: data.rows.map(row => row.id),
        activeViewId: data.activeViewId ?? null,
        titleColumnId: data.titleColumnId ?? null,
        views: views.map(view => ({
            id: view.id ?? null,
            name: view.name ?? null,
            type: view.type,
            filter: view.filter ?? null,
            filters: view.filters,
            filterMode: view.filterMode ?? 'and',
            groupBy: view.groupBy ?? null,
            groupProperties: view.groupProperties ?? [],
            hideEmptyGroups: view.hideEmptyGroups === true,
            sorts: view.sorts ?? (view.sort ? [view.sort] : []),
            columns: view.columns ?? [],
            hiddenColumns: view.hiddenColumns ?? [],
            stats: view.stats ?? {},
            header: view.header ?? null,
            coverColumnId: view.coverColumnId ?? null,
        })),
        sort: data.sort ?? null,
    });
}
