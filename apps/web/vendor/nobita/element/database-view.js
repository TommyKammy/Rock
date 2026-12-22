import { checkboxField, pickerField, textField, updateButton, updateTextField, valueField, } from './database-fields.js';
import { DatabaseQuery, databaseStructureKey } from './database-query.js';
import { windowThreshold, ViewList } from './virtualizer.js';
export { styles } from './database-styles.js';
import { clearDatabaseColumnCells, cloneDatabaseCell as cloneCell, DatabaseEvalContext, cloneRuns, createDatabaseColumn, createDatabaseRow, createDatabaseView, createId, DATABASE_STAT_LABELS, databaseCellText, databaseFilterGroup, databaseSorts, databaseStatValue, databaseView, databaseViewColumnStates, groupFilteredDatabaseRows, MAX_DATABASE_COLUMN_WIDTH, MIN_DATABASE_COLUMN_WIDTH, parseInlineRuns, plainText, safeImageSrc, } from "../core/index.js";
import { handleHistoryKey, imeKey, nativeSelection, placeCaret } from './dom.js';
import { beginWindowDrag, pointAnchor, resizeKeys } from './floating.js';
import { iconSpan } from './icons.js';
import { parseTsv, tsvCell } from './tsv.js';
import { DATABASE_ROWS_MIME, FILTER_LABELS, TYPE_ICON, applyProgressState, btn, copyCells, caretAtBoundary, cellForGroupValue, cellKey, convertCell, defaultFilterForColumn, el, formatDatabaseNumber, iconBtn, mergeOrder, parseProgressValue, pruneRowIdsFromViews, removeColumnFromView, seedGroupSettings, shortcutTag, withText, } from './database-dom.js';
import { DatabaseBoardController } from './database-board.js';
import { DatabaseDetailController } from './database-detail.js';
import { DatabasePopoversController } from './database-popovers.js';
import { DatabaseRichTextController } from './database-rich-text.js';
export class DatabaseView {
    viewport;
    element;
    #host;
    #source;
    #evaluation;
    #unobserve;
    #data;
    #readonly;
    #structureKey = '';
    #cells = new Map();
    #active = null;
    #range = null;
    #rangeCells = new Set();
    #selectedRows = new Set();
    #selectedTds = new Set();
    #activeTds = new Set();
    #syncedData = null;
    #pendingFocus = null;
    #pendingBoardFocus = null;
    #titleInput = null;
    #countElement = null;
    #scrollElement = null;
    #events = new AbortController();
    #contentEvents = new AbortController();
    #rowViews;
    #globalEvents = new AbortController();
    #readonlyActiveViewId = null;
    #groupOverrides = new Map();
    #queryCache = null;
    #filterBarOpen = new Set();
    #dragSelect = null;
    #fillHandle = null;
    #fillHandleRaf = null;
    #visibleKey = '';
    #suppressClick = false;
    instanceId = createId('db');
    #searchQuery = '';
    #searchOpen = false;
    #narrowSearchMedia = null;
    #headResizeObserver = null;
    #isNarrowSearch = false;
    #richText;
    #board;
    #detail;
    #popovers;
    #clearNarrowSearch = () => {
        this.#searchOpen = false;
        const wrap = this.element.querySelector('.nb-db-search-wrap');
        if (wrap) {
            wrap.dataset.open = 'false';
            wrap
                .querySelector('.nb-db-search-toggle')
                ?.setAttribute('aria-expanded', 'false');
            const clear = wrap.querySelector('.nb-db-search-clear');
            if (clear)
                clear.tabIndex = -1;
        }
        const input = this.element.querySelector('.nb-db-search');
        if (input)
            input.value = '';
        if (!this.#searchQuery)
            return;
        this.#searchQuery = '';
        this.#renderContent();
    };
    #onNarrowSearchMedia = (event) => {
        if (!event.matches)
            return;
        this.#clearNarrowSearch();
    };
    // Pass the view itself to the internal controllers. Each controller sees
    // only its own Pick of live state and commands, with no forwarding closures.
    get host() { return this.#host; }
    get t() { return this.#host.t; }
    get query() { return this.#query; }
    get popovers() { return this.#popovers; }
    get richText() { return this.#richText; }
    get data() { return this.#data; }
    get readonly() { return this.#readonly; }
    getEventsSignal() { return this.#events.signal; }
    getContentSignal() { return this.#contentEvents.signal; }
    getSyncedData() { return this.#syncedData; }
    getScrollElement() { return this.#scrollElement; }
    clearSelectedRow(id) { this.#selectedRows.delete(id); }
    setPendingBoardFocus(id) { this.#pendingBoardFocus = id; }
    openDetailPanel(id) { this.#detail.open(id); }
    get localState() {
        return { query: this.#searchQuery, open: this.#searchOpen, view: this.#readonlyActiveViewId,
            groups: this.#groupOverrides, filters: this.#filterBarOpen };
    }
    constructor(host, data, state, viewport) {
        this.viewport = viewport;
        if (state) {
            this.#searchQuery = state.query;
            this.#searchOpen = state.open;
            this.#filterBarOpen = state.filters;
            if (host.readonly) {
                this.#readonlyActiveViewId = state.view;
                this.#groupOverrides = state.groups;
            }
        }
        this.#host = host;
        this.#source = data;
        this.#evaluation = new DatabaseEvalContext(host.resolveDatabase);
        this.#data = this.#evaluation.project(data);
        this.#unobserve = host.observeDatabases(() => this.update(this.#source));
        this.#readonly = host.readonly;
        this.element = el('div', 'nb-db');
        this.element.contentEditable = 'false';
        this.element.tabIndex = -1;
        this.element.dataset.readonly = String(this.#readonly);
        this.#richText = new DatabaseRichTextController({
            t: host.t,
            rootElement: this.element,
            getDetailElement: () => this.#detail.element,
            isReadonly: () => this.#readonly,
            getSignal: () => this.#events.signal,
            resolvePage: pageId => host.resolvePage?.(pageId) ?? null,
        });
        this.#popovers = new DatabasePopoversController(this);
        this.#detail = new DatabaseDetailController(this);
        this.#board = new DatabaseBoardController(this);
        this.element.addEventListener('copy', this.#onCopy, true);
        this.element.addEventListener('cut', this.#onCut, true);
        this.element.addEventListener('paste', this.#onPaste, true);
        this.element.addEventListener('click', this.#onClickCapture, true);
        this.element.addEventListener('keydown', this.#onDatabaseKeyDown, true);
        const view = this.element.ownerDocument.defaultView;
        if (typeof ResizeObserver !== 'undefined') {
            this.#headResizeObserver = new ResizeObserver(entries => {
                const entry = entries[entries.length - 1];
                if (!entry)
                    return;
                const width = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width;
                if (!(width > 0))
                    return;
                const narrow = width <= 560;
                const becameNarrow = narrow && !this.#isNarrowSearch;
                this.#isNarrowSearch = narrow;
                if (becameNarrow)
                    this.#clearNarrowSearch();
            });
        }
        else {
            this.#narrowSearchMedia = view?.matchMedia('(max-width: 560px)') ?? null;
            this.#narrowSearchMedia?.addEventListener('change', this.#onNarrowSearchMedia);
        }
        const doc = this.element.ownerDocument;
        doc.addEventListener('selectionchange', () => this.#richText.handleSelectionChange(), { signal: this.#globalEvents.signal });
        view?.addEventListener('scroll', this.#richText.hideToolbar, {
            capture: true,
            passive: true,
            signal: this.#globalEvents.signal,
        });
        this.render();
    }
    update(data) {
        this.#source = data;
        data = this.#evaluation.project(data);
        if (data === this.#data)
            return;
        const prev = this.#data;
        this.#data = data;
        const view = databaseView(data);
        if (this.#board.isEditingGroupTitle(view)) {
            this.#updateCount(view);
            return;
        }
        const sameStructure = this.#structureKey !== '' &&
            prev.variant === data.variant &&
            prev.columns === data.columns &&
            prev.views === data.views &&
            prev.view === data.view &&
            prev.activeViewId === data.activeViewId &&
            prev.titleColumnId === data.titleColumnId &&
            prev.sort === data.sort &&
            prev.rows.length === data.rows.length &&
            prev.rows.every((row, index) => row.id === data.rows[index]?.id);
        if (sameStructure) {
            const activeView = this.#query.activeView;
            const plainTableOrder = activeView.type === 'table' &&
                !activeView.groupBy &&
                !this.#searchQuery.trim() &&
                databaseFilterGroup(activeView).conditions.length === 0 &&
                databaseSorts(activeView).length === 0 &&
                !data.sort;
            if (plainTableOrder) {
                this.#syncValues();
                return;
            }
            const visibleKey = this.#query.visibleKeyFor();
            if (visibleKey !== this.#visibleKey) {
                this.render();
            }
            else {
                this.#syncValues();
            }
            return;
        }
        const nextKey = databaseStructureKey(data, this.#readonly);
        const visibleKey = this.#query.visibleKeyFor();
        if (nextKey !== this.#structureKey || visibleKey !== this.#visibleKey) {
            this.render();
        }
        else {
            this.#syncValues();
        }
    }
    setReadonly(readonly) {
        if (readonly === this.#readonly)
            return;
        this.#readonly = readonly;
        if (!readonly) {
            this.#readonlyActiveViewId = null;
            if (this.#groupOverrides.size > 0) {
                this.#groupOverrides.clear();
                this.#queryCache = null;
            }
        }
        if (readonly)
            this.#detail.close({ restoreFocus: false });
        this.element.dataset.readonly = String(readonly);
        this.render();
    }
    focusFirstCell() {
        const rows = this.#query.rowsFor();
        const row = rows[0];
        const column = this.#query.visibleColumns()[0];
        if (!row || !column) {
            if (this.#readonly)
                return;
            if (this.#data.columns.length === 0)
                this.#addColumn();
            else
                this.#addRow();
            return;
        }
        this.focusCell(row.id, column.id, 'start');
    }
    focusCell(rowId, columnId, at = 'end') {
        this.#rowViews?.reveal(rowId);
        const nodes = this.#cells.get(cellKey(rowId, columnId))?.[0];
        if (!nodes)
            return;
        const target = this.#readonly ? nodes.td : nodes.text ?? nodes.input ?? nodes.button ?? nodes.progress;
        if (!target)
            return;
        target.focus();
        if (nodes.text)
            placeCaret(nodes.text, at);
        const groupKey = nodes.td.closest('.nb-db-group')?.dataset.group;
        this.#active = {
            rowId,
            columnId,
            ...(groupKey !== undefined ? { groupKey } : {}),
        };
        this.#syncSelectionVisuals();
    }
    destroy() {
        this.#unobserve();
        this.#cancelFillHandleFrame();
        this.#contentEvents.abort();
        this.#events.abort();
        this.#globalEvents.abort();
        this.#headResizeObserver?.disconnect();
        this.#headResizeObserver = null;
        this.#narrowSearchMedia?.removeEventListener('change', this.#onNarrowSearchMedia);
        this.#narrowSearchMedia = null;
        this.#selectedTds.clear();
        this.#activeTds.clear();
        this.#syncedData = null;
        this.#queryCache = null;
        this.#scrollElement = null;
        this.#board.destroy();
        this.#richText.destroy();
        this.#popovers.destroy();
        this.#detail.destroy();
        this.element.remove();
    }
    /** ---- query & view state ---- */
    get #query() {
        const overrides = this.#readonly ? this.#groupOverrides : null;
        const current = this.#queryCache;
        if (current && current.data === this.#data && current.searchQuery === this.#searchQuery &&
            current.readonlyActiveViewId === this.#readonlyActiveViewId && current.overrides === overrides) {
            return current;
        }
        this.#queryCache = new DatabaseQuery(this.#data, this.#searchQuery, this.#readonlyActiveViewId, overrides, this.#host.t);
        return this.#queryCache;
    }
    updateActiveView(patch) {
        const active = this.#query.activeView;
        const views = this.#query.views.map(view => {
            if (view.id !== active.id)
                return view;
            const next = {
                ...view,
                ...patch,
                id: active.id,
                name: patch.name ?? view.name,
            };
            if ('coverColumnId' in patch && !patch.coverColumnId) {
                delete next.coverColumnId;
            }
            return next;
        });
        const { view: _legacyView, sort: _legacySort, ...rest } = this.#data;
        this.#host.commit({ ...rest, views, activeViewId: active.id });
    }
    #setActiveView(id) {
        if (id === this.#query.activeView.id)
            return;
        if (this.#readonly) {
            this.#readonlyActiveViewId = id;
            this.render();
            return;
        }
        const { view: _legacyView, sort: _legacySort, ...rest } = this.#data;
        this.#host.commit({ ...rest, views: this.#query.views, activeViewId: id });
    }
    patchViewColumn(columnId, patch, options = {}) {
        const view = this.#query.activeView;
        const columns = this.#query.viewColumns(view);
        const index = columns.findIndex(column => column.id === columnId);
        if (index < 0)
            return;
        const current = columns[index];
        if (current) {
            columns[index] = {
                ...current,
                ...patch,
                id: current.id,
            };
        }
        if (options.move) {
            const target = index + options.move;
            if (target >= 0 && target < columns.length) {
                const [column] = columns.splice(index, 1);
                if (column)
                    columns.splice(target, 0, column);
            }
        }
        const hiddenColumns = columns.filter(column => column.hide).map(column => column.id);
        this.updateActiveView({
            columns,
            hiddenColumns,
        });
    }
    setFilterTree(filter) {
        const flat = filter.conditions.filter((item) => item.type !== 'group');
        const view = this.#query.activeView;
        if (filter.conditions.length > 0)
            this.#filterBarOpen.add(view.id);
        else
            this.#filterBarOpen.delete(view.id);
        this.updateActiveView({
            filter,
            filters: flat,
            filterMode: filter.op,
        });
    }
    setGroupProperty(key, patch) {
        if (this.#readonly) {
            this.#groupOverrides.set(key, {
                ...(this.#groupOverrides.get(key) ?? {}),
                ...patch,
            });
            this.#queryCache = null;
            this.render();
            return;
        }
        const view = this.#query.activeView;
        const groups = seedGroupSettings(view.groupProperties ?? [], this.#query.groupsFor(view).map(group => group.key));
        if (!groups.some(group => group.key === key))
            groups.push({ key });
        const index = groups.findIndex(group => group.key === key);
        if (index >= 0) {
            const current = groups[index];
            if (current)
                groups[index] = { ...current, ...patch };
        }
        this.updateActiveView({ groupProperties: groups });
    }
    /** ---- rendering ---- */
    render() {
        const detailRowId = this.#detail.rowId;
        if (detailRowId && !this.#data.rows.some(row => row.id === detailRowId)) {
            this.#detail.close();
        }
        this.#board.destroy();
        this.#cancelFillHandleFrame();
        this.#contentEvents.abort();
        this.#contentEvents = new AbortController();
        this.#events.abort();
        this.#events = new AbortController();
        this.#popovers.closePopover();
        this.#richText.clearPendingMarks();
        const focused = this.element.getRootNode().activeElement;
        const hadFocus = this.element.contains(focused);
        const view = this.#query.activeView;
        this.#structureKey = databaseStructureKey(this.#data, this.#readonly);
        this.#visibleKey = this.#query.visibleKeyFor(view);
        this.element.dataset.readonly = String(this.#readonly);
        this.element.dataset.view = view.type;
        this.element.replaceChildren();
        this.#richText.resetToolbar();
        this.#scrollElement = null;
        const head = el('div', 'nb-db-head');
        const headTop = el('div', 'nb-db-head-top');
        const title = el('span', 'nb-db-title');
        const titleIcon = iconSpan(this.#data.variant === 'table' ? 'table' : 'database');
        const titleInput = el('input', 'nb-db-title-input');
        titleInput.value = this.#data.title ?? '';
        titleInput.placeholder = this.#data.variant === 'table' ? this.#host.t('Untitled table') : this.#host.t('Untitled database');
        titleInput.disabled = this.#readonly;
        titleInput.setAttribute('aria-label', this.#host.t('Database title'));
        titleInput.addEventListener('input', () => {
            const value = titleInput.value.replace(/\r?\n/gu, ' ').slice(0, 200);
            if ((this.#data.title ?? '') === value)
                return;
            this.#host.commit({ ...this.#data, title: value }, { mergeKey: 'db:title' });
        }, { signal: this.#events.signal });
        this.#titleInput = titleInput;
        title.append(titleIcon, titleInput);
        const count = el('span', 'nb-db-count');
        this.#countElement = count;
        const tools = el('div', 'nb-db-tools');
        this.#renderToolButtons(view, tools);
        if (!this.#readonly) {
            const addRecord = btn('nb-db-btn nb-db-new-record-toolbar', {
                icon: 'plus', label: this.#host.t('New Record'),
                title: this.#host.t('Add record'),
            });
            addRecord.addEventListener('click', () => {
                const rowId = this.#addRow();
                if (rowId) {
                    requestAnimationFrame(() => this.#detail.open(rowId));
                }
            }, { signal: this.#events.signal });
            tools.append(addRecord);
        }
        headTop.append(title, count);
        const bar = el('div', 'nb-db-bar');
        const scroll = el('div', 'nb-db-scroll');
        scroll.id = this.instanceId + '-panel';
        scroll.setAttribute('role', 'tabpanel');
        bar.append(this.#renderViewBar(view, scroll), tools);
        head.append(headTop, bar);
        scroll.dataset.view = view.type;
        this.#scrollElement = scroll;
        const fillHandle = el('div', 'nb-db-fill-handle');
        fillHandle.dataset.visible = 'false';
        fillHandle.setAttribute('role', 'button');
        fillHandle.setAttribute('aria-label', this.#host.t('Fill selected cells'));
        fillHandle.addEventListener('pointerdown', event => {
            event.preventDefault();
            event.stopPropagation();
            this.#beginFillDrag();
        }, { signal: this.#events.signal });
        this.element.append(fillHandle);
        this.#fillHandle = fillHandle;
        scroll.addEventListener('scroll', () => this.#scheduleFillHandlePosition(), {
            signal: this.#events.signal,
            passive: true,
        });
        window.addEventListener('scroll', () => this.#scheduleFillHandlePosition(), {
            signal: this.#events.signal,
            passive: true,
        });
        const filterBar = this.#renderFilterBar(view);
        this.element.append(head);
        if (this.#headResizeObserver) {
            this.#headResizeObserver.disconnect();
            this.#headResizeObserver.observe(head);
        }
        if (filterBar)
            this.element.append(filterBar);
        this.element.append(scroll);
        this.#renderContent();
        // A tab switch rebuilds the entire bar. Restore its focus before any
        // previously active cell, without moving focus from another control.
        if (hadFocus && focused?.getAttribute('role') === 'tab') {
            bar.querySelector('[aria-selected=true]')?.focus();
        }
        else if (view.type === 'table' && this.#pendingFocus) {
            const pending = this.#pendingFocus;
            this.#pendingFocus = null;
            this.focusCell(pending.rowId, pending.columnId, pending.at);
        }
        else if (view.type === 'table' && hadFocus && this.#active) {
            this.focusCell(this.#active.rowId, this.#active.columnId, 'end');
        }
        else if (view.type === 'board' && this.#pendingBoardFocus) {
            const rowId = this.#pendingBoardFocus;
            this.#pendingBoardFocus = null;
            requestAnimationFrame(() => {
                const cardTitle = this.element.querySelector(`.nb-db-card[data-row-id="${CSS.escape(rowId)}"] .nb-db-card-title`);
                if (!cardTitle || cardTitle.contentEditable !== 'true')
                    return;
                cardTitle.focus();
                placeCaret(cardTitle, 'end');
            });
        }
        this.#syncedData = this.#data;
    }
    #renderContent() {
        const scroll = this.#scrollElement;
        if (!scroll)
            return;
        const view = this.#query.activeView;
        this.#board.destroy();
        this.#cancelFillHandleFrame();
        this.#contentEvents.abort();
        this.#contentEvents = new AbortController();
        this.#popovers.closePopover();
        this.#richText.clearPendingMarks(scroll);
        this.#cells.clear();
        this.#selectedTds.clear();
        this.#activeTds.clear();
        this.#clearRange();
        this.#visibleKey = this.#query.visibleKeyFor(view);
        scroll.dataset.view = view.type;
        scroll.replaceChildren(view.type === 'board' ? this.#board.render(view) : this.#renderTable(view));
        this.#updateCount(view);
        this.#detail.sync();
        this.#syncRowSelection();
        this.#syncedData = this.#data;
    }
    #renderFilterBar(view) {
        const group = databaseFilterGroup(view);
        if (group.conditions.length === 0)
            return null;
        const viewId = this.#query.activeView.id;
        if (!this.#readonly && !this.#filterBarOpen.has(viewId))
            return null;
        const bar = el('div', 'nb-db-filter-bar');
        bar.id = `${this.instanceId}-filters`;
        bar.setAttribute('role', 'region');
        bar.setAttribute('aria-label', this.#host.t('Active filters'));
        for (const condition of group.conditions) {
            let text;
            if (condition.type === 'group') {
                const count = condition.conditions.length;
                text = this.#host.t(count === 1 ? '{count} rule' : '{count} rules', count);
            }
            else {
                const column = this.#data.columns.find(item => item.id === condition.columnId);
                if (!column)
                    continue;
                const operator = this.#host.t(FILTER_LABELS[condition.operator] ?? condition.operator);
                text = `${column.name} ${operator}${condition.value ? ` ${condition.value}` : ''}`;
            }
            const chip = btn('nb-db-filter-chip', { text });
            chip.addEventListener('click', () => this.#popovers.openFilterPopover(chip), {
                signal: this.#events.signal,
            });
            bar.append(chip);
        }
        if (!this.#readonly) {
            const add = btn('nb-db-filter-add-chip', { text: this.#host.t('+ Add filter') });
            add.addEventListener('click', () => this.#popovers.openFilterPopover(add), {
                signal: this.#events.signal,
            });
            bar.append(add);
        }
        return bar;
    }
    #renderViewBar(view, panel) {
        const bar = el('div', 'nb-db-viewbar');
        const tabs = el('div', 'nb-db-tabs');
        tabs.setAttribute('role', 'tablist');
        tabs.setAttribute('aria-label', this.#host.t('Database views'));
        bar.append(tabs);
        // Arrows only move focus. Native Enter/Space clicks activate the view.
        tabs.addEventListener('keydown', event => {
            if (imeKey(event) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
                return;
            const tab = event.target;
            let next;
            switch (event.key) {
                case 'Home':
                    next = tabs.firstElementChild;
                    break;
                case 'End':
                    next = tabs.lastElementChild;
                    break;
                case 'ArrowLeft':
                    next = tab.previousElementSibling ?? tabs.lastElementChild;
                    break;
                case 'ArrowRight':
                    next = tab.nextElementSibling ?? tabs.firstElementChild;
                    break;
                default: return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (next instanceof HTMLElement)
                next.focus();
        }, { signal: this.#events.signal });
        let selected;
        for (const item of this.#query.views) {
            const active = item === view;
            const button = btn('nb-db-viewtab', {
                title: item.name,
                dataset: { active: String(active) },
            });
            button.setAttribute('role', 'tab');
            button.setAttribute('aria-selected', String(active));
            button.setAttribute('aria-controls', panel.id);
            button.id = this.instanceId + '-tab-' + tabs.childElementCount;
            if (active) {
                selected = button;
                panel.setAttribute('aria-labelledby', button.id);
            }
            else {
                // Tab exits the list even when an unselected tab has focus.
                button.tabIndex = -1;
                button.onfocus = () => { selected.tabIndex = -1; button.tabIndex = 0; };
                button.onblur = () => { button.tabIndex = -1; selected.tabIndex = 0; };
            }
            const typeIcon = iconSpan(item.type === 'board' ? 'database' : 'table', 'nb-db-viewtab-icon');
            button.append(typeIcon, el('span', undefined, item.name));
            button.addEventListener('click', () => {
                if (active)
                    this.#popovers.openViewMenu(button);
                else
                    this.#setActiveView(item.id);
            }, { signal: this.#events.signal });
            tabs.append(button);
        }
        if (!this.#readonly) {
            const add = btn('nb-db-viewtab nb-db-viewadd', {
                text: '+',
                title: this.#host.t('Add view'),
                ariaLabel: this.#host.t('Add view'),
            });
            add.addEventListener('click', () => this.#popovers.openAddViewMenu(add), {
                signal: this.#events.signal,
            });
            bar.append(add);
        }
        return bar;
    }
    #renderToolButtons(view, tools) {
        if (!this.#readonly) {
            const viewId = this.#query.activeView.id;
            const activeFilterCount = databaseFilterGroup(view).conditions.length;
            const filter = btn('nb-db-btn', {
                icon: 'filter',
                labelClass: 'nb-db-btn-label',
                label: activeFilterCount > 0 ? this.#host.t('Filter ({count})', activeFilterCount) : this.#host.t('Filter'),
                title: this.#host.t('Filter rows'),
                ariaLabel: activeFilterCount > 0 ? this.#host.t('Filter, {count} active', activeFilterCount) : this.#host.t('Filter rows'),
                dataset: {
                    active: String(activeFilterCount > 0),
                    filterToggle: 'true',
                },
            });
            if (activeFilterCount > 0) {
                const open = this.#filterBarOpen.has(viewId);
                filter.setAttribute('aria-expanded', String(open));
                if (open)
                    filter.setAttribute('aria-controls', `${this.instanceId}-filters`);
                else
                    filter.removeAttribute('aria-controls');
            }
            filter.addEventListener('click', () => {
                if (databaseFilterGroup(view).conditions.length === 0) {
                    this.#popovers.openFilterPopover(filter);
                    return;
                }
                if (this.#filterBarOpen.has(viewId))
                    this.#filterBarOpen.delete(viewId);
                else
                    this.#filterBarOpen.add(viewId);
                this.render();
                requestAnimationFrame(() => {
                    if (!this.element.isConnected)
                        return;
                    this.element
                        .querySelector('[data-filter-toggle="true"]')
                        ?.focus();
                });
            }, { signal: this.#events.signal });
            tools.append(filter);
        }
        this.#renderSearch(tools);
        if (this.#readonly)
            return;
        const options = iconBtn('nb-db-btn nb-db-viewmore', 'more', this.#host.t('View settings'));
        options.addEventListener('click', () => this.#popovers.openViewMenu(options), {
            signal: this.#events.signal,
        });
        tools.append(options);
    }
    #renderSearch(tools) {
        const wrap = el('div', 'nb-db-search-wrap');
        const toggle = iconBtn('nb-db-search-toggle', 'search', this.#host.t('Search'), {
            title: this.#host.t('Search rows'),
        });
        const search = el('input', 'nb-db-search');
        search.type = 'search';
        search.placeholder = this.#host.t('Search');
        search.value = this.#searchQuery;
        search.setAttribute('aria-label', this.#host.t('Search rows'));
        const clear = iconBtn('nb-db-search-clear', 'x', this.#host.t('Clear search'));
        const setOpen = (open) => {
            this.#searchOpen = open;
            wrap.dataset.open = String(open);
            toggle.setAttribute('aria-expanded', String(open));
            clear.tabIndex = open ? 0 : -1;
        };
        setOpen(this.#searchOpen || this.#searchQuery.length > 0);
        let composing = false;
        const applySearch = () => {
            setOpen(true);
            this.#searchQuery = search.value;
            this.#renderContent();
        };
        const clearSearch = () => {
            composing = false;
            search.value = '';
            this.#searchQuery = '';
            setOpen(true);
            search.focus();
            this.#renderContent();
        };
        toggle.addEventListener('click', () => {
            setOpen(true);
            search.focus();
        }, { signal: this.#events.signal });
        search.addEventListener('focus', () => setOpen(true), { signal: this.#events.signal });
        search.addEventListener('blur', () => {
            if (!wrap.isConnected || search.value)
                return;
            setOpen(false);
        }, { signal: this.#events.signal });
        search.addEventListener('compositionstart', () => {
            composing = true;
        }, { signal: this.#events.signal });
        search.addEventListener('compositionend', () => {
            composing = false;
            applySearch();
        }, { signal: this.#events.signal });
        search.addEventListener('input', event => {
            if (composing || event.isComposing)
                return;
            applySearch();
        }, { signal: this.#events.signal });
        search.addEventListener('keydown', event => {
            if (composing || this.#richText.isComposingKey(event, search))
                return;
            if (event.key !== 'Escape')
                return;
            event.preventDefault();
            event.stopPropagation();
            if (search.value) {
                clearSearch();
                return;
            }
            setOpen(false);
            search.blur();
            toggle.focus();
        }, { signal: this.#events.signal });
        clear.addEventListener('mousedown', event => event.preventDefault(), {
            signal: this.#events.signal,
        });
        clear.addEventListener('click', () => {
            if (!search.value && !this.#searchQuery) {
                setOpen(false);
                search.blur();
                toggle.focus();
                return;
            }
            clearSearch();
        }, { signal: this.#events.signal });
        wrap.append(toggle, search, clear);
        tools.append(wrap);
    }
    #nextViewName(type) {
        const base = type === 'board' ? 'Board' : 'Table';
        const names = new Set(this.#query.views.map(view => view.name));
        if (!names.has(base))
            return base;
        let count = 2;
        while (names.has(`${base} ${count}`))
            count += 1;
        return `${base} ${count}`;
    }
    addView(type) {
        if (this.#query.views.length >= 100)
            return;
        const view = createDatabaseView(type, this.#nextViewName(type));
        view.columns = this.#query.viewColumns().map(column => ({
            id: column.id,
            ...(column.width !== undefined ? { width: column.width } : {}),
        }));
        if (type === 'board') {
            const groupBy = this.defaultGroupColumn();
            if (groupBy)
                view.groupBy = groupBy;
        }
        const views = [...this.#query.views, view];
        const { view: _legacyView, sort: _legacySort, ...rest } = this.#data;
        this.#host.commit({ ...rest, views, activeViewId: view.id });
    }
    moveView(direction) {
        const views = this.#query.views;
        const active = this.#query.activeView;
        const index = views.findIndex(view => view.id === active.id);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= views.length)
            return;
        const next = [...views];
        const [view] = next.splice(index, 1);
        if (!view)
            return;
        next.splice(target, 0, view);
        const { view: _legacyView, sort: _legacySort, ...rest } = this.#data;
        this.#host.commit({ ...rest, views: next, activeViewId: view.id });
    }
    /** ---- table rendering ---- */
    #renderTable(view) {
        const wrapper = el('div', 'nb-db-table-area');
        const columns = this.#query.visibleColumns(view);
        if (view.groupBy) {
            const groups = this.#query.groupsFor(view);
            if (groups.length === 0) {
                wrapper.append(el('div', 'nb-db-empty', this.#host.t('No groups')));
                return wrapper;
            }
            const visibleGroups = groups.filter(group => !group.hidden);
            if (visibleGroups.length === 0) {
                wrapper.append(el('div', 'nb-db-empty', this.#host.t('All groups are hidden')));
                return wrapper;
            }
            for (const group of visibleGroups) {
                const section = el('section', 'nb-db-group');
                section.dataset.group = group.key;
                const heading = el('div', 'nb-db-group-head');
                const collapsed = Boolean(group.collapsed);
                const toggle = btn('nb-db-group-toggle', {
                    ariaLabel: collapsed ? this.#host.t('Expand group') : this.#host.t('Collapse group'),
                });
                toggle.setAttribute('aria-expanded', String(!collapsed));
                toggle.append(el('span', 'nb-db-group-chevron', collapsed ? '▸' : '▾'));
                toggle.addEventListener('click', event => {
                    event.stopPropagation();
                    this.setGroupProperty(group.key, { collapsed: !collapsed });
                }, { signal: this.#contentEvents.signal });
                const addRow = iconBtn('nb-db-group-add', 'plus', this.#host.t('Add row to {name}', group.label || this.#host.t('group')), { title: this.#host.t('Add row to group'), disabled: this.#readonly });
                addRow.addEventListener('click', event => {
                    event.stopPropagation();
                    this.#addRow(undefined, group.key);
                }, { signal: this.#contentEvents.signal });
                heading.append(toggle, el('span', 'nb-db-group-label', group.label || this.#host.t('No value')), el('span', 'nb-db-group-count', String(group.rows.length)), addRow);
                heading.addEventListener('click', () => {
                    this.setGroupProperty(group.key, { collapsed: !collapsed });
                }, { signal: this.#contentEvents.signal });
                section.append(heading);
                if (!collapsed) {
                    section.append(this.#renderTableGrid(view, columns, group.rows, group.key));
                }
                wrapper.append(section);
            }
            return wrapper;
        }
        wrapper.append(this.#renderTableGrid(view, columns, this.#query.rowsFor(view)));
        return wrapper;
    }
    #renderTableGrid(view, columns, rows, groupKey) {
        const table = el('table', 'nb-db-table');
        table.setAttribute('aria-label', this.#data.title?.trim() || this.#host.t('Database'));
        const states = this.#query.columnStates(view).filter(state => columns.some(column => column.id === state.column.id));
        const titleColumn = this.#query.titleColumn(view);
        const opsColumnId = titleColumn && columns.some(column => column.id === titleColumn.id)
            ? titleColumn.id
            : columns[0]?.id;
        table.append(this.#renderTableColgroup(states), this.#renderTableHead(view, states), this.#renderTableBody(columns, rows, opsColumnId, groupKey), this.#renderTableFoot(columns, rows, states, groupKey));
        if (this.#rowViews) {
            const count = rows.length + 1;
            const foot = table.tFoot.rows;
            table.setAttribute('aria-rowcount', String(count + foot.length));
            for (let i = 0; i < foot.length; i++)
                foot[i].setAttribute('aria-rowindex', String(count + i + 1));
        }
        return table;
    }
    #renderTableColgroup(states) {
        const colgroup = document.createElement('colgroup');
        const handleCol = document.createElement('col');
        handleCol.style.width = '24px';
        colgroup.append(handleCol);
        for (const state of states) {
            const col = document.createElement('col');
            col.style.width = `${state.width}px`;
            col.dataset.columnId = state.column.id;
            colgroup.append(col);
        }
        // Absorb leftover width so the 24px gutter and 40px add-column stay fixed.
        colgroup.append(document.createElement('col'));
        const addCol = document.createElement('col');
        addCol.style.width = '40px';
        colgroup.append(addCol);
        return colgroup;
    }
    #renderTableHead(view, states) {
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        headRow.append(el('th', 'nb-db-handle nb-db-corner'));
        const sorts = databaseSorts(view);
        const colById = new Map(states.map(state => [state.column.id, state.column]));
        for (const state of states) {
            const column = state.column;
            const th = el('th', 'nb-db-th');
            th.scope = 'col';
            th.dataset.columnId = column.id;
            const button = btn('nb-db-col-head', {
                ariaLabel: this.#host.t('Edit column {name}', column.name),
                disabled: this.#readonly,
            });
            const typeIcon = iconSpan(TYPE_ICON[column.type] ?? 'text', 'nb-db-typeicon');
            button.append(typeIcon, el('span', 'nb-db-colname', column.name));
            const sortIndex = sorts.findIndex(sort => sort.columnId === column.id);
            if (sortIndex >= 0) {
                const direction = sorts[sortIndex]?.direction === 'desc' ? '↓' : '↑';
                button.append(el('span', 'nb-db-sort', sorts.length > 1 ? `${sortIndex + 1}${direction}` : direction));
            }
            const chevron = iconSpan('chevron', 'nb-db-colhead-chevron');
            button.append(chevron);
            if (!this.#readonly)
                resizeKeys(button, '.nb-db-col-head', delta => this.#commitColumnWidth(column.id, state.width + delta));
            const resizer = el('span', 'nb-db-resizer');
            resizer.setAttribute('role', 'separator');
            resizer.setAttribute('aria-orientation', 'vertical');
            resizer.setAttribute('aria-label', this.#host.t('Resize {name}', column.name));
            th.append(button, resizer);
            headRow.append(th);
        }
        const spacerHead = el('th', 'nb-db-spacer');
        spacerHead.setAttribute('aria-hidden', 'true');
        headRow.append(spacerHead);
        const addHead = el('th', 'nb-db-add-column-head');
        if (!this.#readonly) {
            addHead.append(iconBtn('nb-db-add-column', 'plus', this.#host.t('Add column')));
        }
        headRow.append(addHead);
        thead.append(headRow);
        const signal = this.#contentEvents.signal;
        thead.addEventListener('click', event => {
            const target = event.target;
            if (!target)
                return;
            if (target.closest('.nb-db-add-column')) {
                this.#addColumn();
                return;
            }
            const colHead = target.closest('.nb-db-col-head');
            const columnId = colHead?.closest('th.nb-db-th')?.dataset.columnId;
            if (colHead && columnId) {
                this.#popovers.openColumnPopover(columnId, colHead);
            }
        }, { signal });
        thead.addEventListener('contextmenu', event => {
            if (this.#readonly || event.shiftKey)
                return;
            const th = event.target?.closest('th.nb-db-th[data-column-id]');
            if (!th?.dataset.columnId)
                return;
            event.preventDefault();
            event.stopPropagation();
            this.#popovers.openColumnPopover(th.dataset.columnId, pointAnchor(event.clientX, event.clientY));
        }, { signal });
        thead.addEventListener('pointerdown', event => {
            const target = event.target;
            if (!target)
                return;
            const th = target.closest('th.nb-db-th[data-column-id]');
            const columnId = th?.dataset.columnId;
            if (!columnId)
                return;
            if (target.closest('.nb-db-resizer')) {
                const column = colById.get(columnId);
                if (column)
                    this.#startColumnResize(event, column);
                return;
            }
            this.#beginColumnDrag(event, columnId);
        }, { signal });
        return thead;
    }
    #renderTableBody(columns, rows, opsColumnId, groupKey) {
        const tbody = document.createElement('tbody');
        if (groupKey === undefined && rows.length >= windowThreshold(this.viewport, 150)) {
            const views = this.#rowViews = new ViewList();
            this.#contentEvents.signal.addEventListener('abort', () => {
                views.destroy();
                this.#rowViews = undefined;
            });
            // Changes to order or membership rebuild the table. Value-only edits
            // preserve the window, so read the current projection on each mount.
            views.sync(tbody, rows, this.viewport, (index, existing) => {
                if (existing)
                    return existing;
                const row = this.#query.rowsFor()[index];
                const events = new AbortController();
                const element = this.#renderTableRow(row, columns, opsColumnId, events.signal);
                element.setAttribute('aria-rowindex', String(index + 2));
                return {
                    element,
                    destroy: () => {
                        events.abort();
                        element.remove();
                        for (const column of columns)
                            this.#cells.delete(cellKey(row.id, column.id));
                    },
                };
            }, true, () => [this.#active?.rowId,
                this.element.getRootNode().activeElement?.closest('tr')?.dataset.rowId], () => this.#syncSelectionVisuals());
        }
        else {
            for (const row of rows)
                tbody.append(this.#renderTableRow(row, columns, opsColumnId));
        }
        if (rows.length === 0) {
            const empty = el('tr', 'nb-db-empty-row');
            const td = el('td', 'nb-db-empty', this.#readonly ? this.#host.t('No rows') : this.#host.t('No rows yet. Add one below.'));
            td.colSpan = Math.max(1, columns.length + 3);
            empty.append(td);
            tbody.append(empty);
        }
        const signal = this.#contentEvents.signal;
        tbody.addEventListener('pointerdown', event => {
            const target = event.target;
            if (!target)
                return;
            const grip = target.closest('.nb-db-row-grip');
            if (grip) {
                const rowId = grip.closest('tr[data-row-id]')?.dataset.rowId;
                if (rowId)
                    this.#beginRowDrag(event, rowId, groupKey);
                return;
            }
            if (target.closest('.nb-db-row-ops'))
                return;
            const cell = target.closest('td.nb-db-cell[data-row-id][data-column-id]');
            if (cell?.dataset.rowId && cell.dataset.columnId) {
                this.#onCellPointerDown(event, cell, cell.dataset.rowId, cell.dataset.columnId);
            }
        }, { signal });
        tbody.addEventListener('click', event => {
            const target = event.target;
            if (!target)
                return;
            const expand = target.closest('.nb-db-row-expand');
            if (expand) {
                event.stopPropagation();
                const rowId = expand.closest('tr[data-row-id]')?.dataset.rowId;
                if (rowId)
                    this.#detail.open(rowId);
                return;
            }
            const menu = target.closest('.nb-db-rowmenu');
            if (menu) {
                event.stopPropagation();
                const rowId = menu.closest('tr[data-row-id]')?.dataset.rowId;
                if (rowId)
                    this.#popovers.openRowPopover(rowId, menu);
                return;
            }
            const check = target.closest('.nb-db-row-check');
            if (check) {
                event.preventDefault();
                const rowId = check.closest('tr[data-row-id]')?.dataset.rowId;
                if (rowId)
                    this.#toggleRowSelection(rowId);
                return;
            }
            const grip = target.closest('.nb-db-row-grip');
            if (grip) {
                const rowId = grip.closest('tr[data-row-id]')?.dataset.rowId;
                if (rowId)
                    this.#toggleRowSelection(rowId);
            }
        }, { signal });
        tbody.addEventListener('contextmenu', event => {
            if (this.#readonly || event.shiftKey)
                return;
            const tr = event.target?.closest('tr[data-row-id]');
            if (!tr?.dataset.rowId)
                return;
            event.preventDefault();
            event.stopPropagation();
            this.#richText.hideToolbar();
            this.#popovers.openRowPopover(tr.dataset.rowId, pointAnchor(event.clientX, event.clientY));
        }, { signal });
        return tbody;
    }
    #renderTableRow(row, columns, opsColumnId, signal = this.#contentEvents.signal) {
        const tr = document.createElement('tr');
        tr.dataset.rowId = row.id;
        tr.classList.toggle('is-row-selected', this.#selectedRows.has(row.id));
        const handle = el('td', 'nb-db-handle');
        if (!this.#readonly) {
            const grip = iconBtn('nb-db-row-grip', 'more', this.#host.t('Select row'));
            const check = iconBtn('nb-db-row-check', 'checkboxSquare', this.#host.t('Select row'), {
                dataset: { rowId: row.id },
            });
            check.setAttribute('role', 'checkbox');
            check.setAttribute('aria-checked', String(this.#selectedRows.has(row.id)));
            handle.append(grip, check);
        }
        tr.append(handle);
        for (const column of columns) {
            const td = this.#createCell(row, column, signal);
            if (column.id === opsColumnId) {
                td.classList.add('has-row-ops');
                td.append(this.#renderRowOperations());
            }
            tr.append(td);
        }
        tr.append(el('td', 'nb-db-spacer'), el('td', 'nb-db-add-cell'));
        return tr;
    }
    #renderRowOperations() {
        const ops = el('div', 'nb-db-row-ops');
        ops.append(iconBtn('nb-db-row-expand', 'expand', this.#host.t('Expand row')));
        if (!this.#readonly) {
            ops.append(iconBtn('nb-db-rowmenu', 'more', this.#host.t('Row actions')));
        }
        return ops;
    }
    #renderTableFoot(columns, rows, states, groupKey) {
        const tfoot = document.createElement('tfoot');
        if (states.length > 0) {
            const footRow = document.createElement('tr');
            footRow.append(el('td', 'nb-db-handle nb-db-foot-handle'));
            for (const state of states) {
                const td = el('td', 'nb-db-foot');
                const stat = state.stat;
                const button = btn('nb-db-stat', {
                    text: stat
                        ? `${this.#host.t(DATABASE_STAT_LABELS[stat])}: ${databaseStatValue(rows, state.column, stat)}`
                        : this.#host.t('Calculate'),
                    disabled: this.#readonly,
                    dataset: {
                        statColumn: state.column.id,
                        calculated: String(Boolean(stat)),
                    },
                });
                button.addEventListener('click', () => this.#popovers.openStatPopover(state.column.id, button, rows), { signal: this.#contentEvents.signal });
                td.append(button);
                footRow.append(td);
            }
            footRow.append(el('td', 'nb-db-spacer'), el('td', 'nb-db-foot nb-db-add-cell'));
            tfoot.append(footRow);
        }
        if (!this.#readonly) {
            const addRowRow = el('tr', 'nb-db-new-record-row');
            const addRowCell = document.createElement('td');
            addRowCell.colSpan = Math.max(1, columns.length + 3);
            const addRow = btn('nb-db-new-record');
            const addRowLabel = iconSpan('plus', 'nb-db-new-record-label');
            addRowLabel.append(el('span', undefined, this.#host.t('New Record')));
            addRow.append(addRowLabel);
            addRow.addEventListener('click', () => this.#addRow(undefined, groupKey), {
                signal: this.#contentEvents.signal,
            });
            addRowCell.append(addRow);
            addRowRow.append(addRowCell);
            tfoot.append(addRowRow);
        }
        return tfoot;
    }
    /** ---- table drag, resize, selection & sync ---- */
    history(redo) {
        if (this.#readonly)
            return;
        if (redo)
            this.#host.redo();
        else
            this.#host.undo();
        this.#board.syncValues(true);
    }
    defaultGroupColumn() {
        const columns = this.#query.visibleColumns();
        return (columns.find(column => ['select', 'multi-select', 'checkbox'].includes(column.type))?.id ?? columns[0]?.id);
    }
    #startColumnResize(event, column) {
        if (this.#readonly)
            return;
        const col = event.target.closest('table')?.querySelector('col[data-column-id="' + CSS.escape(column.id) + '"]');
        if (!col)
            return;
        const original = col.style.width;
        event.preventDefault();
        event.stopPropagation();
        const startX = event.clientX;
        const startWidth = col.getBoundingClientRect().width;
        beginWindowDrag(this.#contentEvents.signal, moveEvent => {
            const width = Math.max(MIN_DATABASE_COLUMN_WIDTH, Math.min(MAX_DATABASE_COLUMN_WIDTH, Math.round(startWidth + moveEvent.clientX - startX)));
            col.style.width = `${width}px`;
        }, end => {
            if (end.type === 'pointercancel') {
                col.style.width = original;
                return;
            }
            const width = Number.parseFloat(col.style.width);
            if (Number.isFinite(width))
                this.#commitColumnWidth(column.id, width);
        });
    }
    moveGroup(key, direction) {
        const view = this.#query.activeView;
        if (!view.groupBy)
            return;
        const groups = this.#query.groupsFor(view);
        const index = groups.findIndex(group => group.key === key);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= groups.length)
            return;
        const keys = groups.map(group => group.key);
        const [keyValue] = keys.splice(index, 1);
        if (keyValue === undefined)
            return;
        keys.splice(target, 0, keyValue);
        const settings = view.groupProperties ?? [];
        const byKey = new Map(settings.map(group => [group.key, group]));
        const order = mergeOrder(settings.map(group => group.key), keys);
        this.updateActiveView({
            groupProperties: order.map(groupKey => byKey.get(groupKey) ?? { key: groupKey }),
        });
    }
    #toggleRowSelection(rowId) {
        if (this.#readonly)
            return;
        if (this.#selectedRows.has(rowId))
            this.#selectedRows.delete(rowId);
        else
            this.#selectedRows.add(rowId);
        this.#syncRowSelection();
        this.element.focus({ preventScroll: true });
    }
    #syncRowSelection() {
        for (const tr of this.element.querySelectorAll('.nb-db-table tbody tr[data-row-id]')) {
            const selected = tr.dataset.rowId ? this.#selectedRows.has(tr.dataset.rowId) : false;
            tr.classList.toggle('is-row-selected', selected);
            tr.querySelector('.nb-db-row-check')?.setAttribute('aria-checked', String(selected));
        }
        this.#syncSelectionVisuals();
    }
    #deleteSelectedRows() {
        const selected = this.#selectedVisibleRows();
        if (selected.length === 0)
            return;
        const ids = new Set(selected.map(row => row.id));
        for (const id of ids)
            this.#selectedRows.delete(id);
        this.commitDeletedRows(ids);
    }
    #selectedVisibleRows() {
        if (this.#selectedRows.size === 0)
            return [];
        const seen = new Set();
        const rows = [];
        for (const row of this.#renderedRows(this.#query.activeView)) {
            if (!this.#selectedRows.has(row.id) || seen.has(row.id))
                continue;
            seen.add(row.id);
            rows.push(row);
        }
        return rows;
    }
    addFilterForColumn(columnId) {
        const column = this.#data.columns.find(item => item.id === columnId);
        if (!column)
            return;
        const group = databaseFilterGroup(this.#query.activeView);
        this.setFilterTree({
            ...group,
            conditions: [...group.conditions, defaultFilterForColumn(column)],
        });
    }
    moveColumn(columnId, direction) {
        this.patchViewColumn(columnId, {}, { move: direction });
    }
    #beginThresholdDrag(event, onDrop) {
        const startX = event.clientX;
        const startY = event.clientY;
        let moved = false;
        beginWindowDrag(this.#contentEvents.signal, moveEvent => {
            if (Math.abs(moveEvent.clientX - startX) < 6 &&
                Math.abs(moveEvent.clientY - startY) < 6) {
                return;
            }
            moved = true;
        }, endEvent => {
            if (!moved || endEvent.type === 'pointercancel')
                return;
            this.#suppressClick = true;
            window.setTimeout(() => {
                this.#suppressClick = false;
            }, 0);
            onDrop(endEvent);
        });
    }
    #beginColumnDrag(event, columnId) {
        if (this.#readonly || event.button !== 0)
            return;
        if (event.target?.closest('.nb-db-resizer'))
            return;
        this.#beginThresholdDrag(event, endEvent => {
            const target = this.#headerColumnFromEvent(endEvent);
            if (target && target !== columnId)
                this.#moveColumnTo(columnId, target);
        });
    }
    #headerColumnFromEvent(event) {
        for (const node of event.composedPath()) {
            if (node instanceof HTMLElement && node.classList.contains('nb-db-th')) {
                return node.dataset.columnId;
            }
        }
        return undefined;
    }
    #moveColumnTo(columnId, targetId) {
        const view = this.#query.activeView;
        const columns = this.#query.viewColumns(view);
        const from = columns.findIndex(column => column.id === columnId);
        const to = columns.findIndex(column => column.id === targetId);
        if (from < 0 || to < 0 || from === to)
            return;
        const [column] = columns.splice(from, 1);
        if (!column)
            return;
        columns.splice(to, 0, column);
        this.updateActiveView({ columns });
    }
    #beginRowDrag(event, rowId, groupKey) {
        if (this.#readonly || event.button !== 0)
            return;
        this.#beginThresholdDrag(event, endEvent => {
            const target = this.#rowFromEvent(endEvent);
            if (target && target !== rowId)
                this.#moveRowTo(rowId, target, groupKey);
        });
    }
    #rowFromEvent(event) {
        for (const node of event.composedPath()) {
            if (node instanceof HTMLTableRowElement)
                return node.dataset.rowId;
        }
        return undefined;
    }
    rowMoves(id, key) {
        const view = this.#query.activeView;
        const groups = view.groupBy ? this.#query.groupsFor(view) : [];
        const source = groups.find(group => key === undefined
            ? group.rows.some(row => row.id === id)
            : group.key === key);
        const rows = source?.rows ?? this.#query.rowsFor(view);
        const index = rows.findIndex(row => row.id === id);
        const moves = [];
        const board = view.type === 'board';
        if (index >= 0 && !databaseSorts(view).length) {
            for (const delta of [-1, 1]) {
                const target = rows[index + delta];
                if (target)
                    moves.push({
                        label: delta < 0 ? 'Move up' : 'Move down',
                        action: () => board && source
                            ? this.#board.moveCard(id, source.key, target.id, delta < 0, source.key)
                            : this.#moveRowTo(id, target.id, source?.key),
                    });
            }
        }
        if (board && source) {
            for (const group of groups) {
                if (group !== source)
                    moves.push({
                        label: '→ ' + (group.label || this.#host.t('No value')),
                        action: () => this.#board.moveCard(id, group.key, undefined, false, source.key),
                    });
            }
        }
        return moves;
    }
    #moveRowTo(rowId, targetId, groupKey) {
        const view = this.#query.activeView;
        if (view.type === 'table' && view.groupBy) {
            if (databaseSorts(view).length > 0)
                return;
            const groups = this.#query.groupsFor(view);
            const group = groupKey !== undefined
                ? groups.find(item => item.key === groupKey)
                : groups.find(item => item.rows.some(entry => entry.id === rowId));
            if (!group?.rows.some(entry => entry.id === targetId))
                return;
            const ordered = [...group.rows];
            const groupFrom = ordered.findIndex(entry => entry.id === rowId);
            const groupTo = ordered.findIndex(entry => entry.id === targetId);
            if (groupFrom < 0 || groupTo < 0 || groupFrom === groupTo)
                return;
            const [moved] = ordered.splice(groupFrom, 1);
            if (!moved)
                return;
            ordered.splice(groupTo, 0, moved);
            const settings = seedGroupSettings(view.groupProperties ?? [], groups.map(item => item.key));
            const savedOrder = settings.find(item => item.key === group.key)?.manuallyCardSort ?? [];
            const order = mergeOrder(savedOrder, ordered.map(entry => entry.id));
            const groupProperties = settings.map(setting => setting.key === group.key
                ? { ...setting, manuallyCardSort: order }
                : setting);
            const views = this.#query.views.map(item => item.id === view.id ? { ...item, groupProperties } : item);
            this.#host.commit({ ...this.#data, views });
            return;
        }
        const rows = [...this.#data.rows];
        const from = rows.findIndex(row => row.id === rowId);
        const to = rows.findIndex(row => row.id === targetId);
        if (from < 0 || to < 0 || from === to)
            return;
        const [row] = rows.splice(from, 1);
        if (!row)
            return;
        rows.splice(to, 0, row);
        this.#host.commit({ ...this.#data, rows });
    }
    #commitColumnWidth(columnId, width) {
        const value = Math.max(MIN_DATABASE_COLUMN_WIDTH, Math.min(MAX_DATABASE_COLUMN_WIDTH, Math.round(width)));
        const view = this.#query.activeView;
        const views = this.#query.views.map(item => {
            const columns = this.#query.viewColumns(item).map(column => item.id === view.id && column.id === columnId
                ? { ...column, width: value }
                : column);
            return { ...item, columns };
        });
        this.#host.commit({
            ...this.#data,
            columns: this.#data.columns.map(item => item.id === columnId ? { ...item, width: value } : item),
            views,
            activeViewId: view.id,
        });
    }
    duplicateColumn(columnId) {
        if (this.#data.columns.length >= 200)
            return;
        const source = this.#data.columns.find(column => column.id === columnId);
        if (!source)
            return;
        const index = this.#data.columns.findIndex(column => column.id === columnId);
        const column = createDatabaseColumn(`${source.name} copy`, source.type, source.options ?? [], source.data);
        if (source.formula)
            column.formula = { ...source.formula };
        if (source.relation) {
            const { syncedColumnId: _reverse, ...relation } = source.relation;
            column.relation = relation;
        }
        const columns = [...this.#data.columns];
        columns.splice(index + 1, 0, column);
        const rows = this.#data.rows.map(row => {
            const cell = row.cells[source.id];
            if (!cell)
                return row;
            return {
                ...row,
                cells: { ...row.cells, [column.id]: cloneCell(cell) },
            };
        });
        const view = this.#query.activeView;
        const views = this.#query.viewsWithColumn(column.id, columnId, true, 180, columnId);
        this.#host.commit({
            ...this.#data,
            columns,
            rows,
            views,
            activeViewId: view.id,
        });
    }
    #updateCount(view = this.#query.activeView) {
        if (!this.#countElement)
            return;
        const total = this.#data.rows.length;
        const shown = this.#query.rowsFor(view).length;
        const { t } = this.#host;
        const rowText = shown === total ? String(total)
            : t('{shown} of {total}').replaceAll('{shown}', String(shown)).replaceAll('{total}', String(total));
        const columnCount = this.#data.columns.length;
        const rows = t(shown === 1 && total === 1 ? '{count} row' : '{count} rows', rowText);
        const columns = t(columnCount === 1 ? '{count} column' : '{count} columns', columnCount);
        this.#countElement.textContent = `${rows} · ${columns}`;
    }
    #registerCell(key, nodes) {
        const list = this.#cells.get(key);
        if (list)
            list.push(nodes);
        else
            this.#cells.set(key, [nodes]);
    }
    currentCell(rowId, columnId) {
        return this.#data.rows.find(row => row.id === rowId)?.cells[columnId];
    }
    #activateCellInput(element, rowId, columnId) {
        const groupKey = element.closest('.nb-db-group')?.dataset.group;
        this.#active = {
            rowId,
            columnId,
            ...(groupKey !== undefined ? { groupKey } : {}),
        };
    }
    #syncTitle() {
        const input = this.#titleInput;
        if (!input)
            return;
        const value = this.#data.title ?? '';
        if (input.value !== value)
            input.value = value;
    }
    #syncValues() {
        const prev = this.#syncedData;
        const prevColumnsSame = prev !== null && prev.columns === this.#data.columns;
        const prevRowById = prev
            ? new Map(prev.rows.map(row => [row.id, row]))
            : null;
        const prevColById = prev && !prevColumnsSame
            ? new Map(prev.columns.map(column => [column.id, column]))
            : null;
        for (const row of this.#data.rows) {
            const prevRow = prevRowById?.get(row.id);
            if (prevRow === row && prevColumnsSame)
                continue;
            for (const column of this.#data.columns) {
                const cell = row.cells[column.id];
                if (prevRow) {
                    const prevCol = prevColumnsSame ? column : prevColById?.get(column.id);
                    if (prevCol === column && prevRow.cells[column.id] === cell)
                        continue;
                }
                const copies = this.#cells.get(cellKey(row.id, column.id));
                if (!copies)
                    continue;
                const value = column.type === 'checkbox' ? '' : cell?.text ?? '';
                for (const nodes of copies) {
                    if (nodes.text)
                        updateTextField(this, nodes.text, cell, 'grid');
                    if (nodes.input) {
                        const inputValue = column.type === 'number' && !nodes.input.matches(':focus')
                            ? formatDatabaseNumber(value, column)
                            : value;
                        if (nodes.input.value !== inputValue)
                            nodes.input.value = inputValue;
                    }
                    if (nodes.button) {
                        updateButton(this, nodes.button, column, cell, 'grid');
                    }
                    if (nodes.progress && column.type === 'progress') {
                        applyProgressState(nodes.progress, value, column.name);
                    }
                }
            }
        }
        this.#syncTitle();
        this.#board.syncValues();
        this.#syncStats();
        this.#detail.sync();
        this.#updateCount(this.#query.activeView);
        this.#syncedData = this.#data;
    }
    #syncStats() {
        const view = this.#query.activeView;
        const states = this.#query.columnStates(view);
        const stateByColId = new Map();
        let hasAnyStat = false;
        for (const state of states) {
            stateByColId.set(state.column.id, state);
            if (!state.hide && state.stat)
                hasAnyStat = true;
        }
        if (!hasAnyStat) {
            for (const button of this.element.querySelectorAll('.nb-db-table .nb-db-stat[data-stat-column]')) {
                if (button.dataset.calculated !== 'false') {
                    button.dataset.calculated = 'false';
                    button.textContent = this.#host.t('Calculate');
                }
            }
            return;
        }
        let groups = null;
        for (const table of this.element.querySelectorAll('.nb-db-table')) {
            const groupKey = table.closest('.nb-db-group')?.dataset.group;
            let rows = null;
            for (const button of table.querySelectorAll('.nb-db-stat[data-stat-column]')) {
                const columnId = button.dataset.statColumn;
                const state = columnId ? stateByColId.get(columnId) : undefined;
                if (!state)
                    continue;
                const stat = state.stat;
                if (!stat) {
                    if (button.dataset.calculated !== 'false') {
                        button.dataset.calculated = 'false';
                        button.textContent = this.#host.t('Calculate');
                    }
                    continue;
                }
                if (!rows) {
                    if (groupKey === undefined) {
                        rows = this.#query.rowsFor(view);
                    }
                    else {
                        groups ??= this.#query.groupsFor(view);
                        rows = groups.find(group => group.key === groupKey)?.rows ?? [];
                    }
                }
                button.dataset.calculated = 'true';
                button.textContent = `${this.#host.t(DATABASE_STAT_LABELS[stat])}: ${databaseStatValue(rows, state.column, stat)}`;
            }
        }
    }
    /** ---- table cells ---- */
    #createCell(row, column, signal) {
        const td = el('td', `nb-db-cell nb-db-cell-${column.type}`);
        td.dataset.rowId = row.id;
        td.dataset.columnId = column.id;
        const cell = row.cells[column.id];
        const key = cellKey(row.id, column.id);
        const nodes = { td };
        if (this.#readonly) {
            td.tabIndex = 0;
            td.onkeydown = event => {
                if (event.key === 'Tab' && event.target === td)
                    this.#moveHorizontal(row.id, column.id, event.shiftKey ? -1 : 1, event);
            };
        }
        if (column.type === 'progress') {
            this.#createProgressCell(td, nodes, row, column, cell, signal);
        }
        else {
            let control;
            let open;
            if (column.type === 'checkbox') {
                control = nodes.button = checkboxField(this, row, column, signal, 'grid');
            }
            else if (column.type === 'number' || column.type === 'date') {
                control = nodes.input = valueField(this, row, column, signal, 'grid', input => this.#activateCellInput(input, row.id, column.id));
            }
            else if (column.type === 'text' || column.type === 'url') {
                const text = textField(this, row, column, signal, 'grid');
                control = nodes.text = text;
                if (!this.#readonly)
                    text.addEventListener('focus', () => this.#activateCellInput(text, row.id, column.id), { signal });
            }
            else {
                const picker = pickerField(this, row, column, signal, 'grid');
                control = nodes.button = picker.button;
                open = picker.open;
            }
            if (!nodes.text || !this.#readonly)
                control.addEventListener('keydown', event => {
                    if (open && !(event.metaKey || event.ctrlKey || event.shiftKey) && event.key === 'Enter') {
                        event.preventDefault();
                        open();
                        return;
                    }
                    this.#onCellKeyDown(event, row.id, column.id, nodes.text ? 'text' : column.type);
                }, { signal });
            td.append(control);
        }
        this.#registerCell(key, nodes);
        return td;
    }
    #createProgressCell(td, nodes, row, column, cell, signal) {
        const control = el('div', 'nb-db-progress');
        control.setAttribute('role', 'slider');
        control.setAttribute('aria-valuemin', '0');
        control.setAttribute('aria-valuemax', '100');
        control.tabIndex = this.#readonly ? -1 : 0;
        if (this.#readonly)
            control.setAttribute('aria-disabled', 'true');
        const track = el('div', 'nb-db-progress-track');
        track.append(el('div', 'nb-db-progress-fill'));
        const label = el('span', 'nb-db-progress-label');
        control.append(track, label);
        applyProgressState(control, cell?.text, column.name);
        control.addEventListener('focus', () => {
            this.#activateCellInput(control, row.id, column.id);
            this.#syncSelectionVisuals();
        }, { signal });
        if (!this.#readonly) {
            const mergeKey = `db:${row.id}:${column.id}`;
            control.addEventListener('pointerdown', event => {
                if (event.button !== 0 || event.shiftKey)
                    return;
                event.preventDefault();
                event.stopPropagation();
                if (this.#selectedRows.size > 0) {
                    this.#selectedRows.clear();
                    this.#syncRowSelection();
                }
                this.#suppressClick = false;
                if (this.#range) {
                    this.#clearRange();
                    this.#renderRange();
                }
                control.focus();
                this.#activateCellInput(control, row.id, column.id);
                this.#syncSelectionVisuals();
                const initialRect = track.getBoundingClientRect();
                const percentAt = (clientX) => {
                    const rect = track.isConnected ? track.getBoundingClientRect() : initialRect;
                    if (rect.width <= 0)
                        return null;
                    return Math.max(0, Math.min(100, Math.round(((clientX - rect.left) / rect.width) * 100)));
                };
                const initial = percentAt(event.clientX);
                let lastPct = initial;
                if (initial !== null) {
                    applyProgressState(control, String(initial), column.name);
                }
                beginWindowDrag(this.#contentEvents.signal, moveEvent => {
                    const nextPct = percentAt(moveEvent.clientX);
                    if (nextPct === null || nextPct === lastPct)
                        return;
                    lastPct = nextPct;
                    applyProgressState(control, String(nextPct), column.name);
                }, finishEvent => {
                    if (finishEvent.type === 'pointercancel') {
                        applyProgressState(control, this.currentCell(row.id, column.id)?.text, column.name);
                        return;
                    }
                    if (lastPct === null)
                        return;
                    const nextValue = String(lastPct);
                    if ((this.currentCell(row.id, column.id)?.text ?? '') === nextValue) {
                        return;
                    }
                    this.commitCell(row.id, column.id, { text: nextValue }, mergeKey);
                });
            }, { signal });
            control.addEventListener('keydown', event => {
                const { key } = event;
                let change;
                if (!event.metaKey && !event.ctrlKey && !event.altKey) {
                    if (key === 'Backspace' || key === 'Delete') {
                        change = {};
                    }
                    else if (key === 'Home' || key === 'End') {
                        change = { text: key === 'Home' ? '0' : '100' };
                    }
                    else if (key === 'ArrowRight' || key === 'ArrowLeft') {
                        const current = parseProgressValue(this.currentCell(row.id, column.id)?.text) ?? 0;
                        const step = event.shiftKey ? 1 : 5;
                        const next = current + (key === 'ArrowRight' ? step : -step);
                        change = { text: String(Math.max(0, Math.min(100, next))) };
                    }
                }
                if (change) {
                    event.preventDefault();
                    event.stopPropagation();
                    this.commitCell(row.id, column.id, change, mergeKey);
                    return;
                }
                this.#onCellKeyDown(event, row.id, column.id, 'progress');
            }, { signal });
        }
        else {
            control.addEventListener('keydown', event => this.#onCellKeyDown(event, row.id, column.id, 'progress'), { signal });
        }
        td.append(control);
        nodes.progress = control;
    }
    /** ---- data mutations ---- */
    commitTextRuns(rowId, columnId, runs, mergeKey) {
        const current = this.currentCell(rowId, columnId);
        const cell = { ...(current ?? {}) };
        const text = plainText(runs);
        if (text)
            cell.text = text;
        else
            delete cell.text;
        if (runs.some(run => run.marks))
            cell.runs = cloneRuns(runs);
        else
            delete cell.runs;
        this.commitCell(rowId, columnId, cell, mergeKey);
    }
    commitRowPage(rowId, runs, mergeKey) {
        const rows = this.#data.rows.map(row => {
            if (row.id !== rowId)
                return row;
            if (runs.length === 0) {
                const { page: _page, ...rest } = row;
                return rest;
            }
            return { ...row, page: { content: cloneRuns(runs) } };
        });
        this.#host.commit({ ...this.#data, rows }, mergeKey ? { mergeKey } : undefined);
    }
    commitCell(rowId, columnId, cell, mergeKey) {
        if (this.#data.columns.find(c => c.id === columnId)?.type === 'formula')
            return;
        const rows = this.#data.rows.map(row => {
            if (row.id !== rowId)
                return row;
            const cells = copyCells(row);
            const empty = !cell.text &&
                !cell.checked &&
                !(cell.values?.length) &&
                !(cell.files?.length) &&
                !(cell.people?.length) && !(cell.relations?.length);
            if (!empty)
                cells[columnId] = cell;
            else
                delete cells[columnId];
            return { ...row, cells };
        });
        this.#host.commit({ ...this.#data, rows }, mergeKey ? { mergeKey } : undefined);
    }
    #addRow(columnId = this.#data.columns[0]?.id ?? '', groupKey) {
        if (this.#readonly)
            return null;
        const row = createDatabaseRow();
        const view = this.#query.activeView;
        const groupColumn = groupKey !== undefined && view.groupBy
            ? this.#data.columns.find(column => column.id === view.groupBy)
            : undefined;
        if (groupColumn) {
            row.cells[groupColumn.id] = cellForGroupValue(groupColumn, undefined, groupKey);
        }
        this.#pendingFocus = {
            rowId: row.id,
            columnId: columnId || this.#query.titleColumn()?.id || '',
            at: 'start',
        };
        this.#host.commit({ ...this.#data, rows: [...this.#data.rows, row] });
        return row.id;
    }
    #addColumn() {
        this.addColumnOfType('text');
    }
    addColumnOfType(type, openSettings = true) {
        if (this.#readonly)
            return;
        this.#insertColumn(type, null, false, openSettings);
    }
    insertColumn(anchorId, after) {
        this.#insertColumn('text', anchorId, after, true);
    }
    #insertColumn(type, anchorId, after, openSettings) {
        const column = createDatabaseColumn(`Column ${this.#data.columns.length + 1}`, type);
        const columns = [...this.#data.columns];
        const index = anchorId === null ? -1 : columns.findIndex(item => item.id === anchorId);
        columns.splice(index < 0 ? columns.length : after ? index + 1 : index, 0, column);
        this.#host.commit({
            ...this.#data,
            columns,
            views: this.#query.viewsWithColumn(column.id, anchorId, after),
            activeViewId: this.#query.activeView.id,
        });
        if (!openSettings)
            return;
        queueMicrotask(() => {
            const button = this.element.querySelector(`th[data-column-id="${CSS.escape(column.id)}"] .nb-db-col-head`);
            if (button)
                this.#popovers.openColumnPopover(column.id, button);
        });
    }
    commitDeletedRows(deletedIds) {
        const views = this.#data.views
            ? pruneRowIdsFromViews(this.#data.views, deletedIds)
            : undefined;
        const view = this.#data.view
            ? pruneRowIdsFromViews([this.#data.view], deletedIds)[0]
            : undefined;
        this.#host.commit({
            ...this.#data,
            rows: this.#data.rows.filter(row => !deletedIds.has(row.id)),
            ...(views ? { views } : {}),
            ...(view ? { view } : {}),
        });
    }
    deleteRow(rowId) {
        this.commitDeletedRows(new Set([rowId]));
        if (this.#active?.rowId === rowId)
            this.#active = null;
    }
    insertRow(anchorId, after) {
        const row = createDatabaseRow();
        const index = anchorId ? this.#data.rows.findIndex(item => item.id === anchorId) : -1;
        const rows = [...this.#data.rows];
        if (index < 0)
            rows.push(row);
        else
            rows.splice(after ? index + 1 : index, 0, row);
        this.#pendingFocus = {
            rowId: row.id,
            columnId: this.#data.columns[0]?.id ?? '',
            at: 'start',
        };
        this.#host.commit({ ...this.#data, rows });
    }
    duplicateRow(rowId) {
        const row = this.#data.rows.find(item => item.id === rowId);
        if (!row)
            return;
        const copy = {
            id: createDatabaseRow().id,
            cells: Object.fromEntries(Object.entries(row.cells).map(([key, cell]) => [key, cloneCell(cell)])),
            ...(row.page ? { page: { content: cloneRuns(row.page.content) } } : {}),
        };
        const index = this.#data.rows.findIndex(item => item.id === rowId);
        const rows = [...this.#data.rows];
        rows.splice(index + 1, 0, copy);
        this.#pendingFocus = {
            rowId: copy.id,
            columnId: this.#data.columns[0]?.id ?? '',
            at: 'start',
        };
        this.#host.commit({ ...this.#data, rows });
    }
    #patchColumn(columnId, patch) {
        return this.#data.columns.map(column => {
            if (column.id !== columnId)
                return column;
            const type = patch.type ?? column.type;
            const next = {
                id: column.id,
                name: patch.name ?? column.name,
                type,
                ...(type === 'formula' && column.formula ? { formula: column.formula } : {}),
                ...(type === 'relation' && column.relation ? { relation: column.relation } : {}),
                ...(column.width ? { width: column.width } : {}),
                ...((patch.data ?? column.data)
                    ? { data: { ...(patch.data ?? column.data) } }
                    : {}),
            };
            if (type === 'select' || type === 'multi-select') {
                const options = patch.options ?? column.options;
                if (options && options.length > 0)
                    next.options = options;
            }
            return next;
        });
    }
    deleteColumn(columnId) {
        if (this.#data.columns.length <= 1)
            return;
        const columns = this.#data.columns.filter(column => column.id !== columnId);
        const rows = clearDatabaseColumnCells(this.#data.rows, columnId);
        const next = {
            ...this.#data,
            columns,
            rows,
            ...(this.#data.titleColumnId === columnId && columns[0]
                ? { titleColumnId: columns[0].id }
                : {}),
        };
        if (this.#data.sort?.columnId === columnId)
            delete next.sort;
        if (this.#data.views) {
            next.views = this.#data.views.map(view => removeColumnFromView(view, columnId));
        }
        if (this.#data.view) {
            next.view = removeColumnFromView(this.#data.view, columnId);
        }
        if (this.#detail.element?.querySelector(`[data-column-id="${CSS.escape(columnId)}"]`)) {
            this.#detail.close();
        }
        this.#host.commit(next);
    }
    commitColumnFields(columnId, name, type, optionsText, extra) {
        const previous = this.#data.columns.find(item => item.id === columnId);
        const options = optionsText
            .split(',')
            .map(option => option.trim())
            .filter(Boolean);
        const columns = this.#patchColumn(columnId, {
            name: name.trim() || 'Column',
            type,
            ...((type === 'select' || type === 'multi-select') && options.length > 0
                ? { options }
                : {}),
        });
        const nextData = {
            ...this.#data,
            columns: extra ? extra(columns) : columns,
        };
        if (previous?.type === 'image' && type !== 'image') {
            const stripCover = (view) => {
                if (view.coverColumnId !== columnId)
                    return view;
                const { coverColumnId: _removed, ...rest } = view;
                return rest;
            };
            if (this.#data.views)
                nextData.views = this.#data.views.map(stripCover);
            if (this.#data.view)
                nextData.view = stripCover(this.#data.view);
        }
        this.#host.commit(nextData);
    }
    /** ---- navigation ---- */
    #rows() {
        return this.navigationRows(this.#query.activeView);
    }
    #renderedRows(view = this.#query.activeView) {
        if (view.type === 'table' && view.groupBy) {
            return this.#query.groupsFor(view).flatMap(group => group.collapsed || group.hidden ? [] : group.rows);
        }
        return this.#query.rowsFor(view);
    }
    navigationRows(view = this.#query.activeView) {
        const seen = new Set();
        const rows = [];
        for (const row of this.#renderedRows(view)) {
            if (seen.has(row.id))
                continue;
            seen.add(row.id);
            rows.push(row);
        }
        return rows;
    }
    #moveVertical(rowId, columnId, direction, insert = false) {
        const rows = this.#rows();
        const index = rows.findIndex(row => row.id === rowId);
        if (index < 0)
            return;
        const next = rows[index + direction];
        if (!next) {
            if (insert && !this.#readonly)
                this.#addRow(columnId);
            return;
        }
        this.focusCell(next.id, columnId, direction > 0 ? 'start' : 'end');
    }
    #moveHorizontal(rowId, columnId, direction, tab) {
        const rows = this.#rows();
        const columns = this.#query.visibleColumns();
        const r = rows.findIndex(row => row.id === rowId);
        const c = columns.findIndex(column => column.id === columnId);
        if (r < 0 || c < 0)
            return;
        const index = r * columns.length + c + direction;
        const row = rows[Math.floor(index / columns.length)];
        if (row) {
            tab?.preventDefault();
            this.focusCell(row.id, columns[index % columns.length].id, (tab || direction < 0) ? 'end' : 'start');
        }
        else if (tab && this.#host.leaveGrid(direction < 0))
            tab.preventDefault();
    }
    #onCellKeyDown(event, rowId, columnId, kind) {
        if (this.#richText.isComposingKey(event, event.target instanceof HTMLElement ? event.target : null)) {
            return;
        }
        const mod = event.metaKey || event.ctrlKey;
        if (handleHistoryKey(event, redo => (redo ? this.#host.redo() : this.#host.undo()))) {
            return;
        }
        if (mod && kind === 'text') {
            const tag = shortcutTag(event);
            if (tag) {
                event.preventDefault();
                this.#richText.toggleInlineTag(tag);
                return;
            }
        }
        if (mod && ['b', 'i', 'u', 'e', 'k'].includes(event.key.toLowerCase())) {
            event.preventDefault();
            return;
        }
        const text = kind === 'text' ? event.currentTarget : null;
        if (event.key === 'Tab') {
            this.#moveHorizontal(rowId, columnId, event.shiftKey ? -1 : 1, event);
            return;
        }
        if (mod && event.key === 'Enter') {
            event.preventDefault();
            this.#detail.open(rowId);
            return;
        }
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            this.#moveVertical(rowId, columnId, 1, true);
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            this.#popovers.closePopover();
            this.#host.focusAfter();
            return;
        }
        if (kind === 'date' || kind === 'number')
            return;
        const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp';
        if (!vertical && !(text && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')))
            return;
        const dir = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
        if (text && !caretAtBoundary(text, dir > 0 ? 'end' : 'start'))
            return;
        event.preventDefault();
        if (vertical)
            this.#moveVertical(rowId, columnId, dir);
        else
            this.#moveHorizontal(rowId, columnId, dir);
    }
    /** ---- range selection, fill handle & clipboard ---- */
    #onCellPointerDown(event, cellEl, rowId, columnId) {
        if (this.#readonly || event.button !== 0)
            return;
        const previous = this.#active;
        const groupKey = cellEl.closest('.nb-db-group')?.dataset.group;
        this.#active = {
            rowId,
            columnId,
            ...(groupKey !== undefined ? { groupKey } : {}),
        };
        this.#selectedRows.clear();
        this.#syncRowSelection();
        if (!event.shiftKey) {
            this.#suppressClick = false;
            if (this.#range) {
                this.#clearRange();
                this.#renderRange();
            }
        }
        else {
            const startRowId = previous?.rowId ?? rowId;
            const startColumnId = previous?.columnId ?? columnId;
            const rangeGroupKey = previous?.groupKey ?? groupKey;
            this.#range = {
                startRowId,
                startColumnId,
                endRowId: rowId,
                endColumnId: columnId,
                ...(rangeGroupKey !== undefined ? { groupKey: rangeGroupKey } : {}),
            };
            this.#suppressClick = true;
            this.#renderRange();
            event.preventDefault();
            return;
        }
        const drag = {
            anchorRowId: rowId,
            anchorColumnId: columnId,
            moved: false,
        };
        this.#dragSelect = drag;
        const root = this.element.getRootNode();
        beginWindowDrag(this.#contentEvents.signal, moveEvent => {
            if (this.#dragSelect !== drag)
                return;
            const cell = this.#cellFromEvent(moveEvent);
            const targetRowId = cell?.dataset.rowId;
            const targetColumnId = cell?.dataset.columnId;
            if (!cell || !targetRowId || !targetColumnId)
                return;
            if (!drag.moved &&
                targetRowId === drag.anchorRowId &&
                targetColumnId === drag.anchorColumnId) {
                return;
            }
            drag.moved = true;
            this.#range = {
                startRowId: drag.anchorRowId,
                startColumnId: drag.anchorColumnId,
                endRowId: targetRowId,
                endColumnId: targetColumnId,
                ...(groupKey !== undefined ? { groupKey } : {}),
            };
            nativeSelection(root)?.removeAllRanges();
            moveEvent.preventDefault();
            this.#renderRange();
        }, () => {
            if (this.#dragSelect !== drag)
                return;
            this.#dragSelect = null;
            if (drag.moved) {
                this.#suppressClick = true;
                window.setTimeout(() => {
                    this.#suppressClick = false;
                }, 0);
                this.#renderRange();
            }
        }, () => {
            if (this.#dragSelect === drag)
                this.#dragSelect = null;
        });
    }
    #cellFromEvent(event) {
        for (const node of event.composedPath()) {
            if (node instanceof HTMLElement && node.classList.contains('nb-db-cell')) {
                return node;
            }
        }
        return null;
    }
    #rangeBounds() {
        if (!this.#range)
            return null;
        const view = this.#query.activeView;
        const groupKey = this.#range.groupKey;
        const rows = groupKey !== undefined
            ? this.#query.groupsFor(view).find(group => group.key === groupKey)?.rows ?? []
            : this.#renderedRows(view);
        const columns = this.#query.visibleColumns(view);
        const startRow = rows.findIndex(row => row.id === this.#range?.startRowId);
        const endRow = rows.findIndex(row => row.id === this.#range?.endRowId);
        const startColumn = columns.findIndex(column => column.id === this.#range?.startColumnId);
        const endColumn = columns.findIndex(column => column.id === this.#range?.endColumnId);
        if (startRow < 0 || endRow < 0 || startColumn < 0 || endColumn < 0)
            return null;
        return {
            rows,
            columns,
            startRow: Math.min(startRow, endRow),
            endRow: Math.max(startRow, endRow),
            startColumn: Math.min(startColumn, endColumn),
            endColumn: Math.max(startColumn, endColumn),
        };
    }
    #renderRange() {
        this.#rangeCells.clear();
        const bounds = this.#rangeBounds();
        if (bounds) {
            for (let row = bounds.startRow; row <= bounds.endRow; row += 1) {
                const dataRow = bounds.rows[row];
                if (!dataRow)
                    continue;
                for (let column = bounds.startColumn; column <= bounds.endColumn; column += 1) {
                    const dataColumn = bounds.columns[column];
                    if (dataColumn)
                        this.#rangeCells.add(cellKey(dataRow.id, dataColumn.id));
                }
            }
        }
        this.#syncSelectionVisuals();
    }
    #clearRange() {
        this.#range = null;
        this.#rangeCells.clear();
        this.#syncSelectionVisuals();
    }
    #syncSelectionVisuals() {
        const nextSelected = new Set();
        for (const key of this.#rangeCells) {
            const copies = this.#cells.get(key);
            if (!copies)
                continue;
            for (const nodes of copies)
                nextSelected.add(nodes.td);
        }
        const nextActive = new Set();
        const activeState = this.#active;
        if (activeState) {
            const copies = this.#cells.get(cellKey(activeState.rowId, activeState.columnId));
            if (copies) {
                for (const nodes of copies) {
                    if (activeState.groupKey === undefined ||
                        nodes.td.closest('.nb-db-group')?.dataset.group ===
                            activeState.groupKey) {
                        nextActive.add(nodes.td);
                    }
                }
            }
        }
        for (const td of this.#selectedTds) {
            if (!nextSelected.has(td)) {
                td.classList.remove('is-selected');
                td.setAttribute('aria-selected', 'false');
            }
        }
        for (const td of nextSelected) {
            if (!this.#selectedTds.has(td)) {
                td.classList.add('is-selected');
                td.setAttribute('aria-selected', 'true');
            }
        }
        for (const td of this.#activeTds) {
            if (!nextActive.has(td))
                td.classList.remove('is-active');
        }
        for (const td of nextActive) {
            if (!this.#activeTds.has(td))
                td.classList.add('is-active');
        }
        this.#selectedTds = nextSelected;
        this.#activeTds = nextActive;
        this.#positionFillHandle();
    }
    #cancelFillHandleFrame() {
        if (this.#fillHandleRaf !== null) {
            cancelAnimationFrame(this.#fillHandleRaf);
            this.#fillHandleRaf = null;
        }
    }
    #scheduleFillHandlePosition() {
        if (this.#fillHandleRaf !== null)
            return;
        this.#fillHandleRaf = requestAnimationFrame(() => {
            this.#fillHandleRaf = null;
            this.#positionFillHandle();
        });
    }
    #positionFillHandle() {
        const handle = this.#fillHandle;
        if (!handle)
            return;
        const active = this.#active;
        if (!active ||
            (this.#range && this.#range.startColumnId !== this.#range.endColumnId)) {
            handle.dataset.visible = 'false';
            return;
        }
        const copies = this.#cells.get(cellKey(active.rowId, active.columnId)) ?? [];
        const cell = copies.find(copy => {
            if (active.groupKey === undefined)
                return true;
            return (copy.td.closest('.nb-db-group')?.dataset.group ===
                active.groupKey);
        }) ?? copies[0];
        const td = cell?.td;
        if (!td || !td.isConnected) {
            handle.dataset.visible = 'false';
            return;
        }
        const rect = td.getBoundingClientRect();
        handle.style.left = `${Math.round(rect.right - 1)}px`;
        handle.style.top = `${Math.round(rect.bottom - 1)}px`;
        handle.dataset.visible = 'true';
    }
    #beginFillDrag() {
        if (this.#readonly)
            return;
        const active = this.#active;
        if (!active)
            return;
        const view = this.#query.activeView;
        const visibleRows = this.#renderedRows(view);
        const sourceRowIndex = visibleRows.findIndex(row => row.id === active.rowId);
        const column = this.#data.columns.find(item => item.id === active.columnId);
        if (sourceRowIndex < 0 || !column)
            return;
        const source = visibleRows[sourceRowIndex];
        if (!source)
            return;
        const groupKey = active.groupKey;
        const previous = this.#range;
        let moved = false;
        beginWindowDrag(this.#contentEvents.signal, moveEvent => {
            const target = this.#cellFromEvent(moveEvent);
            if (!target || target.dataset.columnId !== active.columnId)
                return;
            const targetRowId = target.dataset.rowId;
            const targetIndex = visibleRows.findIndex(row => row.id === targetRowId);
            if (targetIndex < 0)
                return;
            moved = true;
            const start = Math.min(sourceRowIndex, targetIndex);
            const end = Math.max(sourceRowIndex, targetIndex);
            const firstRow = visibleRows[start];
            const lastRow = visibleRows[end];
            if (!firstRow || !lastRow)
                return;
            this.#range = {
                startRowId: firstRow.id,
                startColumnId: active.columnId,
                endRowId: lastRow.id,
                endColumnId: active.columnId,
                ...(groupKey !== undefined ? { groupKey } : {}),
            };
            this.#renderRange();
        }, end => {
            if (!moved)
                return;
            if (end.type === 'pointercancel') {
                this.#range = previous;
                this.#renderRange();
                return;
            }
            const current = this.#rangeBounds();
            if (!current)
                return;
            const sourceCell = source.cells[column.id];
            const updated = new Map();
            for (let index = current.startRow; index <= current.endRow; index += 1) {
                const row = current.rows[index];
                if (!row || row.id === active.rowId)
                    continue;
                const cells = copyCells(row);
                if (sourceCell)
                    cells[column.id] = cloneCell(sourceCell);
                else
                    delete cells[column.id];
                updated.set(row.id, { ...row, cells });
            }
            if (updated.size > 0) {
                this.#host.commit({
                    ...this.#data,
                    rows: this.#data.rows.map(item => updated.get(item.id) ?? item),
                });
            }
        });
    }
    #rangeText() {
        const bounds = this.#rangeBounds();
        if (!bounds)
            return '';
        const lines = [];
        for (let row = bounds.startRow; row <= bounds.endRow; row += 1) {
            const dataRow = bounds.rows[row];
            if (!dataRow)
                continue;
            const cells = [];
            for (let column = bounds.startColumn; column <= bounds.endColumn; column += 1) {
                const dataColumn = bounds.columns[column];
                if (!dataColumn)
                    continue;
                cells.push(tsvCell(databaseCellText(dataRow.cells[dataColumn.id], dataColumn.type)));
            }
            lines.push(cells.join('\t'));
        }
        return lines.join('\n');
    }
    #clearRangeContents() {
        const bounds = this.#rangeBounds();
        if (!bounds)
            return;
        const { rows, columns, startRow, endRow, startColumn, endColumn } = bounds;
        const selected = new Set(rows.slice(startRow, endRow + 1).map(row => row.id));
        const editable = columns.slice(startColumn, endColumn + 1).filter(column => column.type !== 'formula');
        this.#host.commit({
            ...this.#data,
            rows: this.#data.rows.map(row => {
                if (!selected.has(row.id))
                    return row;
                const cells = copyCells(row);
                for (const column of editable) {
                    if (column.type === 'checkbox')
                        cells[column.id] = { ...cells[column.id], checked: false };
                    else
                        delete cells[column.id];
                }
                return { ...row, cells };
            }),
        });
        if (editable[0]) {
            this.#pendingFocus = { rowId: rows[startRow].id, columnId: editable[0].id, at: 'start' };
        }
        this.#clearRange();
    }
    #applyGrid(startRowId, startColumnId, grid, groupKey) {
        const view = this.#query.activeView;
        const group = groupKey !== undefined
            ? this.#query.groupsFor(view).find(item => item.key === groupKey)
            : undefined;
        const rows = group ? group.rows : this.#renderedRows(view);
        const groupColumn = group && view.groupBy
            ? this.#data.columns.find(column => column.id === view.groupBy)
            : undefined;
        const visibleColumns = this.#query.visibleColumns(view);
        const startRow = rows.findIndex(row => row.id === startRowId);
        const startColumn = visibleColumns.findIndex(column => column.id === startColumnId);
        if (startRow < 0 || startColumn < 0)
            return;
        const columns = [...visibleColumns];
        const width = Math.max(0, ...grid.map(line => line.length));
        while (columns.length < startColumn + width) {
            columns.push(createDatabaseColumn(`Column ${columns.length + 1}`));
        }
        const newColumns = columns.slice(visibleColumns.length);
        const byId = new Map(this.#data.rows.map(row => [row.id, row]));
        const added = [];
        let firstRowId = null;
        let firstColumnId = null;
        grid.forEach((values, rowOffset) => {
            let target = rows[startRow + rowOffset];
            if (!target) {
                target = createDatabaseRow();
                if (group && groupColumn) {
                    const cells = copyCells(target);
                    const groupCell = cellForGroupValue(groupColumn, undefined, group.key);
                    if (Object.keys(groupCell).length > 0)
                        cells[groupColumn.id] = groupCell;
                    target = { ...target, cells };
                }
                added.push(target);
            }
            const current = byId.get(target.id) ?? target;
            const cells = copyCells(current);
            values.forEach((value, columnOffset) => {
                const column = columns[startColumn + columnOffset];
                if (!column)
                    return;
                const cell = cells[column.id];
                if (column.type === 'checkbox') {
                    const checked = /^(true|1|yes|✓)$/iu.test(value.trim());
                    cells[column.id] = { ...(cell ?? {}), checked };
                }
                else if (column.type === 'multi-select') {
                    const next = value
                        .split(/[,;]/u)
                        .map(item => item.trim())
                        .filter(Boolean);
                    if (next.length > 0)
                        cells[column.id] = { ...(cell ?? {}), values: next };
                    else
                        delete cells[column.id];
                }
                else if (column.type === 'progress') {
                    const n = parseProgressValue(value);
                    if (n !== null)
                        cells[column.id] = withText(cell, String(n));
                    else
                        delete cells[column.id];
                }
                else if (column.type === 'image') {
                    const src = safeImageSrc(value);
                    if (src)
                        cells[column.id] = withText(cell, src);
                    else
                        delete cells[column.id];
                }
                else if (column.type === 'formula')
                    return;
                else if (column.type === 'files' || column.type === 'people' || column.type === 'relation') {
                    // Plain text cannot replace a structured reference.
                }
                else if (value) {
                    cells[column.id] = withText(cell, value);
                }
                else {
                    delete cells[column.id];
                }
                if (!firstRowId) {
                    firstRowId = target.id;
                    firstColumnId = column.id;
                }
            });
            byId.set(target.id, { ...current, cells });
        });
        this.#host.commit({
            ...this.#data,
            columns: [...this.#data.columns, ...newColumns],
            rows: [
                ...this.#data.rows.map(row => byId.get(row.id) ?? row),
                ...added.map(row => byId.get(row.id) ?? row),
            ],
        });
        if (firstRowId && firstColumnId) {
            this.#pendingFocus = {
                rowId: firstRowId,
                columnId: firstColumnId,
                at: 'start',
            };
        }
        this.#clearRange();
    }
    #onClickCapture = (event) => {
        if (!this.#suppressClick)
            return;
        this.#suppressClick = false;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
    };
    #onDatabaseKeyDown = (event) => {
        if (this.#readonly)
            return;
        const target = event.target;
        if (target === this.element &&
            handleHistoryKey(event, redo => this.history(redo), true)) {
            return;
        }
        const editing = target instanceof HTMLInputElement ||
            target instanceof HTMLTextAreaElement ||
            (target instanceof HTMLElement &&
                (target.matches('[contenteditable="true"]') ||
                    target.matches('.nb-db-progress[role="slider"]') ||
                    Boolean(target.closest('.nb-db-text[contenteditable="true"]'))));
        const editingCell = target instanceof HTMLElement && Boolean(target.closest('.nb-db-cell'));
        const rangeDelete = (event.key === 'Delete' || event.key === 'Backspace') &&
            !event.metaKey &&
            !event.ctrlKey &&
            this.#selectedRows.size === 0 &&
            this.#range !== null &&
            this.#rangeCells.size > 1 &&
            (!editing || editingCell);
        if (editing && !rangeDelete)
            return;
        if (!editing && this.#selectedRows.size > 0) {
            if (event.key === 'Escape') {
                event.preventDefault();
                this.#selectedRows.clear();
                this.#syncRowSelection();
                return;
            }
            if (event.key === 'Delete' || event.key === 'Backspace') {
                event.preventDefault();
                this.#deleteSelectedRows();
                return;
            }
        }
        if (rangeDelete) {
            event.preventDefault();
            this.#clearRangeContents();
        }
    };
    #selectedRowsText() {
        if (this.#selectedRows.size === 0)
            return '';
        const view = this.#query.activeView;
        const columns = this.#query.visibleColumns(view);
        return this.#selectedVisibleRows()
            .map(row => columns
            .map(column => tsvCell(databaseCellText(row.cells[column.id], column.type)))
            .join('\t'))
            .join('\n');
    }
    #selectedRowsPayload() {
        return JSON.stringify({
            columns: this.#data.columns.map(column => ({
                id: column.id,
                name: column.name,
                type: column.type,
                relation: column.relation,
            })),
            rows: this.#selectedVisibleRows().map(row => ({
                cells: row.cells,
                ...(row.page ? { page: row.page } : {}),
            })),
        });
    }
    #isNonCellTarget(target, skipSelector) {
        if (target?.closest(skipSelector))
            return true;
        return ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) &&
            !target.closest('.nb-db-cell'));
    }
    #writeRowsClipboard(event, rowText) {
        event.clipboardData?.setData('text/plain', rowText);
        event.clipboardData?.setData(DATABASE_ROWS_MIME, this.#selectedRowsPayload());
        event.preventDefault();
    }
    #onCopy = (event) => {
        const target = event.target;
        if (this.#isNonCellTarget(target, '.nb-db-popover, .nb-db-detail'))
            return;
        const rowText = this.#selectedRowsText();
        if (rowText) {
            this.#writeRowsClipboard(event, rowText);
            return;
        }
        const text = this.#rangeCells.size > 1 ? this.#rangeText() : '';
        if (!text)
            return;
        event.clipboardData?.setData('text/plain', text);
        event.preventDefault();
    };
    #onCut = (event) => {
        if (this.#readonly)
            return;
        const target = event.target;
        if (this.#isNonCellTarget(target, '.nb-db-popover, .nb-db-detail'))
            return;
        const rowText = this.#selectedRowsText();
        if (rowText) {
            this.#writeRowsClipboard(event, rowText);
            this.#deleteSelectedRows();
            return;
        }
        if (this.#rangeCells.size <= 1)
            return;
        const text = this.#rangeText();
        if (!text)
            return;
        event.clipboardData?.setData('text/plain', text);
        event.preventDefault();
        this.#clearRangeContents();
    };
    #onPaste = (event) => {
        if (this.#readonly)
            return;
        const target = event.target;
        if (this.#isNonCellTarget(target, '.nb-db-popover, .nb-db-card-title'))
            return;
        const typed = event.clipboardData?.getData(DATABASE_ROWS_MIME) ?? '';
        if (typed) {
            try {
                const parsed = JSON.parse(typed);
                const sourceColumns = Array.isArray(parsed.columns) ? parsed.columns : [];
                const columnMap = new Map();
                if (sourceColumns.length > 0) {
                    const used = new Set();
                    for (const source of sourceColumns) {
                        if (!source || typeof source.id !== 'string')
                            continue;
                        const name = typeof source.name === 'string' ? source.name : '';
                        const type = typeof source.type === 'string' ? source.type : '';
                        const targetColumn = this.#data.columns.find(column => column.id === source.id && !used.has(column.id)) ??
                            this.#data.columns.find(column => column.name === name &&
                                (!type || column.type === type) &&
                                !used.has(column.id)) ??
                            this.#data.columns.find(column => column.name === name && !used.has(column.id));
                        if (targetColumn?.type === 'relation' && (!source.relation ||
                            source.relation.databaseId !== targetColumn.relation?.databaseId ||
                            source.relation.pageId !== targetColumn.relation?.pageId))
                            continue;
                        if (targetColumn) {
                            used.add(targetColumn.id);
                            columnMap.set(source.id, {
                                id: targetColumn.id,
                                sourceType: (type || targetColumn.type),
                                targetType: targetColumn.type,
                            });
                        }
                    }
                }
                else {
                    for (const column of this.#data.columns) {
                        columnMap.set(column.id, {
                            id: column.id,
                            sourceType: column.type,
                            targetType: column.type,
                        });
                    }
                }
                const sourceRows = Array.isArray(parsed.rows) ? parsed.rows : [];
                const rows = sourceRows.map(item => {
                    const cells = Object.create(null);
                    for (const [sourceId, cell] of Object.entries(item.cells ?? {})) {
                        const mapping = columnMap.get(sourceId);
                        if (!mapping)
                            continue;
                        if (!cell || typeof cell !== 'object' || Array.isArray(cell))
                            continue;
                        const next = mapping.sourceType === mapping.targetType
                            ? cloneCell(cell)
                            : convertCell(cell, mapping.sourceType, mapping.targetType);
                        if (next)
                            cells[mapping.id] = next;
                    }
                    const pageContent = Array.isArray(item.page?.content)
                        ? parseInlineRuns(item.page.content)
                        : [];
                    return {
                        id: createId('r'),
                        cells,
                        ...(pageContent.length > 0 ? { page: { content: pageContent } } : {}),
                    };
                });
                if (rows.length > 0 && columnMap.size > 0) {
                    event.preventDefault();
                    event.stopPropagation();
                    const targetCell = target?.closest('.nb-db-cell[data-row-id]');
                    const targetRowId = targetCell?.dataset.rowId ?? this.#active?.rowId;
                    const index = targetRowId
                        ? this.#data.rows.findIndex(row => row.id === targetRowId)
                        : -1;
                    const next = [...this.#data.rows];
                    next.splice(index < 0 ? next.length : index + 1, 0, ...rows);
                    this.#host.commit({ ...this.#data, rows: next });
                    return;
                }
            }
            catch {
                // Fall back to TSV paste.
            }
        }
        const text = event.clipboardData?.getData('text/plain') ?? '';
        if (!text)
            return;
        const hasGrid = text.includes('\t') || text.includes('\n');
        if (!hasGrid && this.#rangeCells.size <= 1)
            return;
        const grid = parseTsv(text);
        if (grid.length === 0)
            return;
        const cell = target?.closest('.nb-db-cell[data-row-id][data-column-id]');
        const bounds = this.#rangeBounds();
        const startRowId = bounds?.rows[bounds.startRow]?.id ??
            cell?.dataset.rowId ??
            this.#active?.rowId;
        const startColumnId = bounds?.columns[bounds.startColumn]?.id ??
            cell?.dataset.columnId ??
            this.#active?.columnId;
        if (!startRowId || !startColumnId)
            return;
        const groupKey = cell?.closest('.nb-db-group')?.dataset.group;
        event.preventDefault();
        event.stopPropagation();
        this.#applyGrid(startRowId, startColumnId, grid, groupKey);
    };
}
