import { createDatabaseRow, databaseCellDisplay, databaseSorts, } from "../core/index.js";
import { handleHistoryKey, placeCaret } from './dom.js';
import { pointAnchor } from './floating.js';
import { iconSpan } from './icons.js';
import { TYPE_ICON, btn, copyCells, cellForGroupValue, el, formatDatabaseNumber, iconBtn, mergeOrder, parseProgressValue, seedGroupSettings, withText, isComputedColumn, } from './database-dom.js';
/** Manages Kanban board rendering, card drag-reorder, group actions, and value sync. */
export class DatabaseBoardController {
    #ctx;
    #boardTitleEditing = null;
    #boardBlurTimer = null;
    constructor(ctx) {
        this.#ctx = ctx;
    }
    isEditingGroupTitle(view) {
        return Boolean(this.#boardTitleEditing &&
            view.type === 'board' &&
            view.groupBy === this.#boardTitleEditing.columnId);
    }
    destroy() {
        if (this.#boardBlurTimer !== null) {
            window.clearTimeout(this.#boardBlurTimer);
            this.#boardBlurTimer = null;
        }
        this.#boardTitleEditing = null;
    }
    render(view) {
        const readonly = this.#ctx.readonly;
        const data = this.#ctx.data;
        const signal = this.#ctx.getContentSignal();
        const board = el('div', 'nb-db-board');
        const groups = this.#ctx.query.groupsFor(view).filter(group => !group.hidden);
        const columns = this.#ctx.query.visibleColumns(view);
        const titleColumn = this.#ctx.query.titleColumn(view) ?? columns[0];
        for (const group of groups) {
            const column = el('section', 'nb-db-board-column');
            column.dataset.group = group.key;
            if (!readonly && view.groupBy) {
                column.addEventListener('dragover', event => {
                    event.preventDefault();
                    column.classList.add('is-drop-target');
                }, { signal });
                column.addEventListener('dragleave', event => {
                    if (column.contains(event.relatedTarget))
                        return;
                    column.classList.remove('is-drop-target');
                }, { signal });
                column.addEventListener('drop', event => {
                    event.preventDefault();
                    this.clearDropIndicators();
                    if (event.dataTransfer?.getData('text/nobita-db') !== this.#ctx.instanceId) {
                        return;
                    }
                    const rowId = event.dataTransfer?.getData('text/nobita-row');
                    if (rowId) {
                        this.moveCard(rowId, group.key, undefined, false, event.dataTransfer?.getData('text/nobita-group'));
                    }
                }, { signal });
            }
            const heading = el('div', 'nb-db-board-heading');
            const titleWrap = el('div', 'nb-db-board-group-title');
            const groupColumn = view.groupBy
                ? data.columns.find(item => item.id === view.groupBy)
                : undefined;
            const groupIcon = iconSpan(groupColumn
                ? TYPE_ICON[groupColumn.type] ?? 'text'
                : 'database', 'nb-db-board-group-icon');
            const label = el('span', 'nb-db-board-group-label', group.label);
            const count = el('span', 'nb-db-board-count', String(group.rows.length));
            titleWrap.append(groupIcon, label, count);
            heading.append(titleWrap);
            if (!readonly) {
                const ops = el('div', 'nb-db-board-group-ops');
                const add = iconBtn('nb-db-board-group-op', 'plus', this.#ctx.t('Add card'));
                add.addEventListener('click', event => {
                    event.stopPropagation();
                    this.addCard(view, view.groupBy ? group.key : undefined, 'start');
                }, { signal });
                const more = iconBtn('nb-db-board-group-op', 'more', this.#ctx.t('Group actions'));
                more.addEventListener('click', event => {
                    event.stopPropagation();
                    this.openGroupMenu(more, view, group.key, group.rows);
                }, { signal });
                ops.append(add, more);
                heading.append(ops);
            }
            column.append(heading);
            const cards = el('div', 'nb-db-board-cards');
            for (const row of group.rows) {
                cards.append(this.#renderCard(row, titleColumn, view, columns));
            }
            if (group.rows.length === 0) {
                cards.append(el('div', 'nb-db-board-empty', this.#ctx.t('No cards')));
            }
            if (!readonly) {
                const add = btn('nb-db-board-add', { icon: 'plus', label: this.#ctx.t('Add') });
                add.addEventListener('click', () => {
                    this.addCard(view, view.groupBy ? group.key : undefined, 'end');
                }, { signal });
                cards.append(add);
            }
            column.append(cards);
            board.append(column);
        }
        return board;
    }
    clearDropIndicators() {
        const scope = this.#ctx.getScrollElement() ?? this.#ctx.element;
        for (const node of scope.querySelectorAll('.is-drop-target, .is-drop-before, .is-drop-after')) {
            node.classList.remove('is-drop-target', 'is-drop-before', 'is-drop-after');
        }
    }
    #coverSrc(row, view) {
        const coverId = view.coverColumnId;
        if (!coverId)
            return null;
        if (!this.#ctx
            .data
            .columns.some(column => column.id === coverId && column.type === 'image')) {
            return null;
        }
        return this.#ctx.host.mediaUrl(row.cells[coverId]?.text, 'image');
    }
    #renderCover(src) {
        const cover = el('div', 'nb-db-card-cover');
        const img = document.createElement('img');
        img.src = src;
        img.alt = '';
        img.loading = 'lazy';
        img.draggable = false;
        cover.append(img);
        return cover;
    }
    #renderCard(row, titleColumn, view, columns) {
        const readonly = this.#ctx.readonly;
        const signal = this.#ctx.getContentSignal();
        const card = el('article', 'nb-db-card');
        card.dataset.rowId = row.id;
        if (!readonly && view.groupBy) {
            card.draggable = true;
            card.addEventListener('dragstart', event => {
                event.dataTransfer?.setData('text/nobita-db', this.#ctx.instanceId);
                event.dataTransfer?.setData('text/nobita-row', row.id);
                event.dataTransfer?.setData('text/nobita-group', card.closest('.nb-db-board-column')?.dataset.group ?? '');
                event.dataTransfer?.setData('text/plain', row.id);
                card.classList.add('is-dragging');
            }, { signal });
            card.addEventListener('dragend', () => {
                card.classList.remove('is-dragging');
                this.clearDropIndicators();
            }, { signal });
            card.addEventListener('dragover', event => {
                event.preventDefault();
                event.stopPropagation();
                const rect = card.getBoundingClientRect();
                const before = event.clientY < rect.top + rect.height / 2;
                card.classList.toggle('is-drop-before', before);
                card.classList.toggle('is-drop-after', !before);
            }, { signal });
            card.addEventListener('dragleave', event => {
                if (card.contains(event.relatedTarget))
                    return;
                card.classList.remove('is-drop-before', 'is-drop-after');
            }, { signal });
            card.addEventListener('drop', event => {
                event.preventDefault();
                event.stopPropagation();
                this.clearDropIndicators();
                if (event.dataTransfer?.getData('text/nobita-db') !== this.#ctx.instanceId) {
                    return;
                }
                const sourceId = event.dataTransfer?.getData('text/nobita-row');
                if (!sourceId || sourceId === row.id)
                    return;
                const rect = card.getBoundingClientRect();
                const before = event.clientY < rect.top + rect.height / 2;
                const targetGroup = card.closest('.nb-db-board-column')?.dataset.group;
                if (targetGroup !== undefined) {
                    this.moveCard(sourceId, targetGroup, row.id, before, event.dataTransfer?.getData('text/nobita-group'));
                }
            }, { signal });
        }
        card.addEventListener('click', event => {
            const target = event.target;
            if (target.closest('.nb-db-card-title, .nb-db-card-ops'))
                return;
            this.#ctx.openDetailPanel(row.id);
        }, { signal });
        card.addEventListener('contextmenu', event => {
            if (readonly || event.shiftKey)
                return;
            event.preventDefault();
            event.stopPropagation();
            this.#ctx.popovers.openRowPopover(row.id, pointAnchor(event.clientX, event.clientY));
        }, { signal });
        const coverSrc = this.#coverSrc(row, view);
        if (coverSrc) {
            card.classList.add('has-cover');
            card.append(this.#renderCover(coverSrc));
        }
        const title = el('div', 'nb-db-card-title');
        const cell = titleColumn ? row.cells[titleColumn.id] : undefined;
        const value = titleColumn
            ? titleColumn.type === 'number'
                ? formatDatabaseNumber(cell?.text ?? '', titleColumn)
                : databaseCellDisplay(cell, titleColumn.type)
            : '';
        const editable = titleColumn !== undefined &&
            !readonly &&
            (titleColumn.type === 'text' ||
                titleColumn.type === 'number' ||
                titleColumn.type === 'date' ||
                titleColumn.type === 'url');
        title.dataset.placeholder = this.#ctx.t('Untitled');
        title.textContent = value || (editable ? '' : this.#ctx.t('Untitled'));
        if (titleColumn && editable) {
            title.contentEditable = 'true';
            title.spellcheck = false;
            title.setAttribute('role', 'textbox');
            title.setAttribute('aria-label', titleColumn.name);
            title.addEventListener('focus', () => {
                if (this.#boardBlurTimer !== null) {
                    window.clearTimeout(this.#boardBlurTimer);
                    this.#boardBlurTimer = null;
                }
                if (titleColumn.type === 'number') {
                    title.textContent =
                        this.#ctx.currentCell(row.id, titleColumn.id)?.text ?? '';
                    placeCaret(title, 'end');
                }
                if (view.groupBy === titleColumn.id) {
                    this.#boardTitleEditing = { rowId: row.id, columnId: titleColumn.id };
                }
            }, { signal });
            title.addEventListener('blur', () => {
                const editing = this.#boardTitleEditing;
                if (editing?.rowId === row.id && editing.columnId === titleColumn.id) {
                    this.#boardTitleEditing = null;
                    if (this.#boardBlurTimer !== null) {
                        window.clearTimeout(this.#boardBlurTimer);
                    }
                    this.#boardBlurTimer = window.setTimeout(() => {
                        this.#boardBlurTimer = null;
                        this.#ctx.render();
                    }, 0);
                }
                else if (titleColumn.type === 'number') {
                    title.textContent = formatDatabaseNumber(this.#ctx.currentCell(row.id, titleColumn.id)?.text ?? '', titleColumn);
                }
            }, { signal });
            const cleanTitle = (raw) => {
                const single = raw.replace(/\r?\n/gu, ' ');
                return titleColumn.type === 'number'
                    ? single.replace(/[^0-9eE+.-]/gu, '')
                    : single;
            };
            const commitTitle = () => {
                const nextVal = cleanTitle(title.textContent ?? '');
                const current = this.#ctx.currentCell(row.id, titleColumn.id);
                if ((current?.text ?? '') === nextVal)
                    return;
                this.#ctx.commitCell(row.id, titleColumn.id, withText(current, nextVal), `db:${row.id}:${titleColumn.id}`);
            };
            this.#ctx.richText.attachCompositionHandlers(title, commitTitle, signal);
            title.addEventListener('input', event => {
                if (this.#ctx.richText.isComposing(title) || event.isComposing) {
                    return;
                }
                commitTitle();
            }, { signal });
            title.addEventListener('keydown', event => {
                if (this.#ctx.richText.isComposingKey(event, title))
                    return;
                if (handleHistoryKey(event, redo => this.#ctx.history(redo)))
                    return;
                if (event.key === 'Enter') {
                    event.preventDefault();
                    title.blur();
                }
            }, { signal });
            title.addEventListener('paste', event => {
                event.preventDefault();
                const nextVal = cleanTitle(event.clipboardData?.getData('text/plain') ?? '');
                if (!nextVal)
                    return;
                this.#ctx.richText.pastePlainText(title, nextVal);
            }, { signal });
        }
        card.append(title);
        const fields = this.#boardFields(row, titleColumn, view, columns);
        if (fields)
            card.append(fields);
        if (!readonly) {
            const ops = el('div', 'nb-db-card-ops');
            const expand = iconBtn('nb-db-card-op', 'expand', this.#ctx.t('Open record'));
            expand.addEventListener('click', event => {
                event.stopPropagation();
                this.#ctx.openDetailPanel(row.id);
            }, { signal });
            const more = iconBtn('nb-db-card-op', 'more', this.#ctx.t('Card actions'));
            more.addEventListener('click', event => {
                event.stopPropagation();
                this.#ctx.popovers.openRowPopover(row.id, more);
            }, { signal });
            ops.append(expand, more);
            card.append(ops);
        }
        return card;
    }
    #boardFields(row, titleColumn, view, columns) {
        const fields = el('div', 'nb-db-card-fields');
        for (const column of columns) {
            if (column.id === titleColumn?.id || column.id === view.groupBy)
                continue;
            if (column.id === view.coverColumnId && column.type === 'image')
                continue;
            if (column.type === 'progress') {
                const pct = parseProgressValue(row.cells[column.id]?.text);
                if (pct === null)
                    continue;
                const field = el('span', 'nb-db-card-field nb-db-card-progress');
                field.title = `${column.name}: ${pct}%`;
                const bar = el('span', 'nb-db-mini-bar');
                const fill = document.createElement('span');
                fill.style.width = `${pct}%`;
                bar.append(fill);
                field.append(bar, el('span', undefined, `${pct}%`));
                fields.append(field);
                continue;
            }
            if (column.type === 'image') {
                const src = this.#ctx.host.mediaUrl(row.cells[column.id]?.text, 'image');
                if (!src)
                    continue;
                const field = el('span', 'nb-db-card-field nb-db-card-image');
                field.title = column.name;
                const thumb = el('img', 'nb-db-card-thumb');
                thumb.src = src;
                thumb.alt = '';
                thumb.loading = 'lazy';
                thumb.draggable = false;
                field.append(thumb, el('span', undefined, column.name));
                fields.append(field);
                continue;
            }
            const display = column.type === 'number'
                ? formatDatabaseNumber(row.cells[column.id]?.text ?? '', column)
                : databaseCellDisplay(row.cells[column.id], column.type);
            if (!display)
                continue;
            const field = el('span', 'nb-db-card-field');
            field.title = `${column.name}: ${display}`;
            const fieldIcon = iconSpan(TYPE_ICON[column.type] ?? 'text', 'nb-db-card-field-icon');
            field.append(fieldIcon, el('span', undefined, display));
            fields.append(field);
        }
        return fields.childElementCount > 0 ? fields : null;
    }
    syncValues(force = false) {
        const view = this.#ctx.query.activeView;
        if (view.type !== 'board')
            return;
        const data = this.#ctx.data;
        const root = this.#ctx.element.getRootNode();
        const activeElement = root.activeElement;
        const columns = this.#ctx.query.visibleColumns(view);
        const titleColumn = this.#ctx.query.titleColumn(view) ?? columns[0];
        const rowById = new Map(data.rows.map(row => [row.id, row]));
        const prev = this.#ctx.getSyncedData();
        const prevColumnsSame = prev !== null && prev.columns === data.columns;
        const prevRowById = !force && prev ? new Map(prev.rows.map(row => [row.id, row])) : null;
        for (const card of this.#ctx.element.querySelectorAll('.nb-db-card[data-row-id]')) {
            const rowId = card.dataset.rowId;
            if (!rowId)
                continue;
            const row = rowById.get(rowId);
            if (!row)
                continue;
            if (!force && prevColumnsSame && prevRowById?.get(rowId) === row)
                continue;
            const nextCover = this.#coverSrc(row, view);
            const existingCover = card.querySelector('.nb-db-card-cover');
            if (nextCover) {
                if (existingCover) {
                    const img = existingCover.querySelector('img');
                    if (img && img.getAttribute('src') !== nextCover)
                        img.src = nextCover;
                }
                else {
                    card.prepend(this.#renderCover(nextCover));
                    card.classList.add('has-cover');
                }
            }
            else if (existingCover) {
                existingCover.remove();
                card.classList.remove('has-cover');
            }
            const title = card.querySelector('.nb-db-card-title');
            if (title &&
                !this.#ctx.richText.isComposing(title) &&
                (force || activeElement !== title)) {
                const raw = titleColumn ? row.cells[titleColumn.id]?.text ?? '' : '';
                const editing = activeElement === title;
                const value = titleColumn
                    ? titleColumn.type === 'number'
                        ? editing
                            ? raw
                            : formatDatabaseNumber(raw, titleColumn)
                        : databaseCellDisplay(row.cells[titleColumn.id], titleColumn.type)
                    : '';
                const nextText = value || (title.contentEditable === 'true' ? '' : this.#ctx.t('Untitled'));
                if (title.textContent !== nextText)
                    title.textContent = nextText;
            }
            const previous = card.querySelector('.nb-db-card-fields');
            const next = this.#boardFields(row, titleColumn, view, columns);
            if (previous && next)
                previous.replaceWith(next);
            else if (previous)
                previous.remove();
            else if (next)
                card.append(next);
        }
    }
    addCard(view, groupKey, position) {
        if (this.#ctx.readonly)
            return;
        const data = this.#ctx.data;
        const viewId = this.#ctx.query.activeView.id;
        const row = createDatabaseRow();
        const groupColumn = view.groupBy
            ? data.columns.find(column => column.id === view.groupBy)
            : undefined;
        if (groupColumn && groupKey !== undefined) {
            row.cells[groupColumn.id] = cellForGroupValue(groupColumn, undefined, groupKey);
        }
        const rows = [...data.rows, row];
        let views = this.#ctx.query.views;
        if (groupColumn &&
            groupKey !== undefined &&
            databaseSorts(view).length === 0) {
            const groups = this.#ctx.query.groupsFor(view);
            const group = groups.find(item => item.key === groupKey);
            const visible = group?.rows.map(item => item.id) ?? [];
            const order = position === 'start' ? [row.id, ...visible] : [...visible, row.id];
            const settings = seedGroupSettings(view.groupProperties ?? [], groups.map(item => item.key));
            const groupProperties = settings.map(setting => setting.key === groupKey
                ? {
                    ...setting,
                    manuallyCardSort: mergeOrder(setting.manuallyCardSort ?? [], order),
                }
                : setting);
            views = views.map(item => item.id === viewId ? { ...item, groupProperties } : item);
        }
        this.#ctx.setPendingBoardFocus(row.id);
        this.#ctx.host.commit({
            ...data,
            rows,
            views,
            activeViewId: viewId,
        });
    }
    openGroupMenu(anchor, view, groupKey, rows) {
        const content = el('div', 'nb-db-pop-actions nb-db-board-group-menu');
        const add = btn(undefined, { text: this.#ctx.t('Add card') });
        add.addEventListener('click', () => {
            this.#ctx.popovers.closePopover();
            this.addCard(view, view.groupBy ? groupKey : undefined, 'end');
        });
        const remove = btn('danger', { text: this.#ctx.t('Delete cards') });
        remove.addEventListener('click', () => {
            this.#ctx.popovers.closePopover();
            const ids = new Set(rows.map(row => row.id));
            for (const id of ids)
                this.#ctx.clearSelectedRow(id);
            this.#ctx.commitDeletedRows(ids);
        });
        content.append(add, remove);
        this.#ctx.popovers.showPopover(anchor, content);
    }
    moveCard(rowId, targetGroupKey, targetRowId, before = false, sourceGroupKey) {
        const view = this.#ctx.query.activeView;
        const data = this.#ctx.data;
        if (view.type !== 'board' || !view.groupBy)
            return;
        const groupColumn = data.columns.find(column => column.id === view.groupBy);
        const row = data.rows.find(item => item.id === rowId);
        if (!groupColumn || !row)
            return;
        const groups = this.#ctx.query.groupsFor(view);
        const sourceGroup = (sourceGroupKey !== undefined
            ? groups.find(group => group.key === sourceGroupKey)
            : undefined) ??
            groups.find(group => group.rows.some(item => item.id === rowId));
        if (!sourceGroup)
            return;
        const sorts = databaseSorts(view).length > 0;
        const sameGroup = sourceGroup.key === targetGroupKey;
        if (sameGroup && sorts)
            return;
        if (sameGroup && targetRowId === rowId)
            return;
        let targetOrder = (groups.find(group => group.key === targetGroupKey)?.rows ?? []).map(item => item.id);
        targetOrder = targetOrder.filter(id => id !== rowId);
        if (targetRowId) {
            const index = targetOrder.indexOf(targetRowId);
            if (index >= 0)
                targetOrder.splice(before ? index : index + 1, 0, rowId);
            else
                targetOrder.push(rowId);
        }
        else {
            targetOrder.push(rowId);
        }
        const sourceOrder = sourceGroup.rows
            .map(item => item.id)
            .filter(id => id !== rowId);
        let rows = data.rows;
        if (!sameGroup) {
            if (isComputedColumn(groupColumn))
                return;
            const cells = copyCells(row);
            let next;
            if (groupColumn.type === 'multi-select') {
                const current = row.cells[groupColumn.id] ?? {};
                next = { ...current };
                if (!targetGroupKey) {
                    delete next.values;
                }
                else {
                    const existing = current.values ?? [];
                    const filtered = sourceGroup.key
                        ? existing.filter(value => value !== sourceGroup.key)
                        : [...existing];
                    if (!filtered.includes(targetGroupKey)) {
                        filtered.push(targetGroupKey);
                    }
                    next.values = filtered;
                }
            }
            else {
                next = cellForGroupValue(groupColumn, row.cells[groupColumn.id], targetGroupKey);
            }
            if (Object.keys(next).length > 0)
                cells[groupColumn.id] = next;
            else
                delete cells[groupColumn.id];
            rows = rows.map(item => item.id === rowId ? { ...item, cells } : item);
        }
        let views = this.#ctx.query.views;
        if (!sorts) {
            const settings = seedGroupSettings(view.groupProperties ?? [], groups.map(group => group.key));
            const groupProperties = settings.map(setting => {
                if (setting.key === targetGroupKey) {
                    return {
                        ...setting,
                        manuallyCardSort: mergeOrder((setting.manuallyCardSort ?? []).filter(id => id !== rowId), targetOrder),
                    };
                }
                if (!sameGroup && setting.key === sourceGroup.key) {
                    return {
                        ...setting,
                        manuallyCardSort: mergeOrder((setting.manuallyCardSort ?? []).filter(id => id !== rowId), sourceOrder),
                    };
                }
                return setting;
            });
            views = views.map(item => item.id === view.id ? { ...item, groupProperties } : item);
        }
        const { view: _legacyView, sort: _legacySort, ...rest } = data;
        this.#ctx.host.commit({
            ...rest,
            rows,
            views,
            activeViewId: view.id,
        });
    }
}
