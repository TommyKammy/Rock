export { styles } from './table-styles.js';
import { blocksToHtml, createBlock, buildTableOccupancyGrid, clearTableRange, expandTableRange, tableSpanAt, mergeTableCells, unmergeTableCell, HIGHLIGHT_HEX, PALETTE_COLORS, clearTableColumn, clearTableRow, deleteTableColumn, deleteTableRow, duplicateTableColumn, duplicateTableRow, insertTableColumn, insertTableRow, moveTableColumn, moveTableColumnTo, moveTableRow, moveTableRowTo, plainText, runsLength, setTableCellRuns, setTableRangeText, setTableColumnColor, setTableColumnWidth, setTableRowColor, tableCellText, } from "../core/index.js";
import { btn, cellKey, el, readRichTextRuns, runsSignature, selectionOffsets, setSelectionOffsets, shortcutTag, } from './grid-dom.js';
import { DatabaseRichTextController } from './database-rich-text.js';
import { handleHistoryKey, nativeSelection, placeCaret } from './dom.js';
import { beginWindowDrag, resizeKeys, openAnchoredPopover, pointAnchor, } from './floating.js';
import { iconSpan } from './icons.js';
import { renderInlineRuns } from './inline-dom.js';
import { parseTsv, tsvCell } from './tsv.js';
const DEFAULT_COLUMN_WIDTH = 120;
const MIN_COLUMN_WIDTH = 60;
const MAX_COLUMN_WIDTH = 240;
const TABLE_COLORS = PALETTE_COLORS.map(color => ({
    name: color.charAt(0).toUpperCase() + color.slice(1),
    color: HIGHLIGHT_HEX[color],
}));
function writeCellText(element, value) {
    element.replaceChildren();
    if (!value)
        return;
    const lines = value.split('\n');
    lines.forEach((line, index) => {
        if (index > 0)
            element.append(document.createElement('br'));
        if (line)
            element.append(document.createTextNode(line));
    });
    // `readRunsFromDom` ignores a trailing root `<br>` as a browser placeholder,
    // so an explicit trailing newline needs a sentinel `<br>` after it.
    if (value.endsWith('\n')) {
        element.append(document.createElement('br'));
    }
}
function dots(vertical = false) {
    const wrap = el('span', vertical ? 'nb-table-dots nb-table-dots-vertical' : 'nb-table-dots');
    wrap.setAttribute('aria-hidden', 'true');
    for (let index = 0; index < 3; index += 1) {
        wrap.append(document.createElement('i'));
    }
    return wrap;
}
function addDragCounts(axis, dx, dy) {
    return {
        rows: axis === 'column' ? 0 : Math.max(1, Math.round(Math.abs(dy) / 39)),
        columns: axis === 'row' ? 0 : Math.max(1, Math.round(Math.abs(dx) / DEFAULT_COLUMN_WIDTH)),
    };
}
export class SimpleTableView {
    element;
    #host;
    #data;
    #readonly;
    #globalEvents = new AbortController();
    #events = new AbortController();
    #richText;
    #cells = new Map();
    #cellTds = new Map();
    #selectedTds = new Map();
    #rowHandles = new Map();
    #colHandles = new Map();
    #shownRowHandles = new Set();
    #shownColHandles = new Set();
    #addColBtn = null;
    #addRowBtn = null;
    #addCornerBtn = null;
    #syncedData = null;
    #colElements = [];
    #popover = null;
    #structureKey = '';
    #hoverRowId = null;
    #hoverColumnId = null;
    #selected = null;
    #area = null;
    #drag = null;
    #selectionOverlay = null;
    #dropLine = null;
    #activeCell = null;
    #suppressCellClick = false;
    #suppressAddClick = false;
    #suppressHandleClick = false;
    #addTip = null;
    constructor(host, data) {
        this.#host = host;
        this.#data = data;
        this.#readonly = host.readonly;
        this.element = el('div', 'nb-table');
        this.element.contentEditable = 'false';
        this.element.dataset.readonly = String(this.#readonly);
        this.#richText = new DatabaseRichTextController({
            t: host.t,
            rootElement: this.element,
            isReadonly: () => this.#readonly,
            getSignal: () => this.#events.signal,
            richTextSelector: '.nb-table-cell',
            resolvePage: pageId => this.#host.resolvePage?.(pageId) ?? null,
        });
        const doc = this.element.ownerDocument;
        doc.addEventListener('selectionchange', () => this.#richText.handleSelectionChange(), { signal: this.#globalEvents.signal });
        doc.defaultView?.addEventListener('scroll', this.#richText.hideToolbar, {
            capture: true,
            passive: true,
            signal: this.#globalEvents.signal,
        });
        this.element.addEventListener('mouseleave', () => {
            this.#hoverRowId = null;
            this.#hoverColumnId = null;
            this.#syncHover();
        });
        this.element.addEventListener('copy', this.#onCopy, true);
        this.element.addEventListener('cut', this.#onCut, true);
        this.element.addEventListener('paste', this.#onPaste, true);
        this.element.addEventListener('click', this.#onClickCapture, true);
        this.element.addEventListener('contextmenu', this.#onContextMenu, {
            signal: this.#globalEvents.signal,
        });
        this.render();
    }
    update(data) {
        if (data === this.#data)
            return;
        this.#data = data;
        if (this.#structuralKey() !== this.#structureKey) {
            this.render();
        }
        else {
            this.#syncValues();
            this.#syncSelection();
        }
    }
    setReadonly(readonly) {
        if (readonly === this.#readonly)
            return;
        this.#readonly = readonly;
        this.render();
    }
    focusFirstCell() {
        const row = this.#data.rows[0];
        const column = this.#data.columns[0];
        if (row && column)
            this.focusCell(row.id, column.id, 'start');
    }
    focusCell(rowId, columnId, at = 'end') {
        const cell = this.#cellTds.get(cellKey(rowId, columnId))?.querySelector('.nb-table-cell');
        if (!cell)
            return;
        this.#clearAreaSelection();
        cell.focus();
        placeCaret(cell, at);
    }
    #resetRefs() {
        this.#cells.clear();
        this.#cellTds.clear();
        this.#selectedTds.clear();
        this.#rowHandles.clear();
        this.#colHandles.clear();
        this.#shownRowHandles.clear();
        this.#shownColHandles.clear();
        this.#addColBtn = null;
        this.#addRowBtn = null;
        this.#addCornerBtn = null;
    }
    destroy() {
        this.#globalEvents.abort();
        this.#events.abort();
        this.#richText.destroy();
        this.#closePopover();
        this.#removeAddTip();
        this.#resetRefs();
        this.#syncedData = null;
        this.element.remove();
    }
    #structuralKey() {
        return JSON.stringify({
            spans: buildTableOccupancyGrid(this.#data).spans,
            readonly: this.#readonly,
            columns: this.#data.columns.map(column => [
                column.id,
                column.width ?? null,
                column.backgroundColor ?? null,
            ]),
            rows: this.#data.rows.map(row => [row.id, row.backgroundColor ?? null]),
        });
    }
    #renderCellContent(cell, tableCell) {
        if (tableCell?.runs && tableCell.runs.length > 0) {
            cell.dataset.runs = runsSignature(tableCell.runs);
            renderInlineRuns(cell, tableCell.runs, this.#host.resolvePage);
        }
        else {
            cell.dataset.runs = '';
            writeCellText(cell, tableCell?.text ?? '');
        }
    }
    render() {
        this.#events.abort();
        this.#events = new AbortController();
        this.#richText.clearPendingMarks();
        this.#richText.resetToolbar();
        this.#closePopover();
        const active = this.element.getRootNode().activeElement;
        const focusedHandle = active instanceof HTMLButtonElement && this.element.contains(active)
            ? active.dataset : undefined;
        this.#resetRefs();
        this.#colElements = [];
        this.#selectionOverlay = null;
        this.#dropLine = null;
        this.#structureKey = this.#structuralKey();
        this.element.dataset.readonly = String(this.#readonly);
        this.element.replaceChildren();
        const scroll = el('div', 'nb-table-scroll');
        const canvas = el('div', 'nb-table-canvas');
        const table = el('table', 'nb-table-grid');
        const colgroup = document.createElement('colgroup');
        for (const column of this.#data.columns) {
            const col = document.createElement('col');
            col.dataset.columnId = column.id;
            col.style.width = `${column.width ?? DEFAULT_COLUMN_WIDTH}px`;
            this.#colElements.push(col);
            colgroup.append(col);
        }
        table.append(colgroup);
        const body = document.createElement('tbody');
        const alignHandles = { row: new Map(), column: new Map() };
        this.#data.rows.forEach((row, rowIndex) => {
            const tr = document.createElement('tr');
            tr.dataset.rowId = row.id;
            for (const [columnIndex, column] of this.#data.columns.entries()) {
                const span = tableSpanAt(this.#data, rowIndex, columnIndex);
                if (span && (span.rowStart !== rowIndex || span.columnStart !== columnIndex)) {
                    const owner = cellKey(this.#data.rows[span.rowStart].id, this.#data.columns[span.columnStart].id);
                    this.#cellTds.set(cellKey(row.id, column.id), this.#cellTds.get(owner));
                    continue;
                }
                const td = el('td', 'nb-table-cell-wrap');
                if (span) {
                    td.rowSpan = span.rowEnd - rowIndex + 1;
                    td.colSpan = span.columnEnd - columnIndex + 1;
                }
                td.dataset.rowId = row.id;
                td.dataset.columnId = column.id;
                td.setAttribute('aria-selected', 'false');
                const color = column.backgroundColor ?? row.backgroundColor;
                if (color) {
                    td.dataset.background = 'true';
                    td.style.setProperty('--nb-cell-bg', color);
                }
                const cell = el('div', 'nb-table-cell');
                cell.contentEditable = this.#readonly ? 'false' : 'true';
                cell.tabIndex = rowIndex || columnIndex ? -1 : 0;
                cell.spellcheck = false;
                cell.dataset.rowId = row.id;
                cell.dataset.columnId = column.id;
                cell.dataset.multiline = 'true';
                cell.dataset.richText = 'true';
                cell.setAttribute('role', 'textbox');
                cell.setAttribute('aria-label', this.#host.t('Row {row}, column {column}').replaceAll('{row}', String(rowIndex + 1)).replaceAll('{column}', String(columnIndex + 1)));
                this.#renderCellContent(cell, row.cells[column.id]);
                if (!this.#readonly) {
                    this.#richText.attachRichTextHandlers(cell, this.#events.signal);
                    this.#richText.attachCompositionHandlers(cell, () => this.#commitCell(row.id, column.id, cell), this.#events.signal, true);
                }
                td.append(cell);
                const makeHandle = (axis, id, label, vertical, index, map) => {
                    const handle = btn(`nb-table-${axis}-handle`, { ariaLabel: label });
                    handle.dataset[`${axis}Id`] = id;
                    handle.dataset.visible = 'false';
                    handle.dataset.active = 'false';
                    handle.append(dots(vertical));
                    if (!vertical)
                        resizeKeys(handle, '.nb-table-column-handle', delta => {
                            const width = this.#data.columns[index]?.width ?? DEFAULT_COLUMN_WIDTH;
                            this.#host.commit(setTableColumnWidth(this.#data, id, width + delta));
                        });
                    if ((vertical ? td.rowSpan : td.colSpan) > 1) {
                        const align = () => {
                            const track = vertical ? body.rows[index] : this.#colElements[index];
                            if (!track)
                                return;
                            const bounds = td.getBoundingClientRect();
                            const rect = track.getBoundingClientRect();
                            if (vertical)
                                handle.style.top = `${rect.top - bounds.top + rect.height / 2}px`;
                            else
                                handle.style.left = `${rect.left - bounds.left + rect.width / 2}px`;
                        };
                        alignHandles[axis].set(id, align);
                        handle.addEventListener('focus', align, { signal: this.#events.signal });
                    }
                    handle.addEventListener('pointerdown', event => this.#beginAxisDrag(event, axis, id), { signal: this.#events.signal });
                    handle.addEventListener('click', event => {
                        event.preventDefault();
                        event.stopPropagation();
                        if (this.#suppressHandleClick) {
                            this.#suppressHandleClick = false;
                            return;
                        }
                        this.#openAxisMenu(axis, id, handle);
                    }, { signal: this.#events.signal });
                    map.set(id, handle);
                    return handle;
                };
                if (!this.#readonly && rowIndex === 0) {
                    for (let c = columnIndex; c <= (span?.columnEnd ?? columnIndex); c++) {
                        const id = this.#data.columns[c].id;
                        td.append(makeHandle('column', id, this.#host.t('Column {count} actions', c + 1), false, c, this.#colHandles));
                    }
                }
                if (!this.#readonly && columnIndex === 0) {
                    for (let r = rowIndex; r <= (span?.rowEnd ?? rowIndex); r++) {
                        const id = this.#data.rows[r].id;
                        td.append(makeHandle('row', id, this.#host.t('Row {count} actions', r + 1), true, r, this.#rowHandles));
                    }
                }
                this.#createCellResizer(td, this.#data.columns[span?.columnEnd ?? columnIndex].id);
                tr.append(td);
                const key = cellKey(row.id, column.id);
                this.#cells.set(key, cell);
                this.#cellTds.set(key, td);
            }
            body.append(tr);
        });
        const onCell = (type, handle) => {
            body.addEventListener(type, event => {
                const cell = event.target instanceof Element
                    ? event.target.closest('.nb-table-cell') : null;
                if (!cell)
                    return;
                const { rowId, columnId } = cell.dataset;
                if (rowId && columnId)
                    handle(event, rowId, columnId, cell);
            }, { signal: this.#events.signal });
        };
        onCell('input', (event, rowId, columnId, cell) => {
            if (this.#richText.isComposing(cell) || event.isComposing)
                return;
            this.#clearAreaSelection();
            this.#commitCell(rowId, columnId, cell);
        });
        onCell('focusin', (_, rowId, columnId) => {
            this.#activeCell = { rowId, columnId };
        });
        onCell('pointerdown', (event, rowId, columnId) => this.#beginCellRange(event, rowId, columnId));
        onCell('keydown', (event, rowId, columnId) => this.#onCellKeyDown(event, rowId, columnId));
        body.addEventListener('mousemove', event => {
            const td = event.target.closest('td');
            if (!td)
                return;
            let { rowId, columnId } = td.dataset;
            if (td.colSpan > 1 || td.rowSpan > 1) {
                const trackAt = (tracks, coordinate, horizontal) => {
                    let start = 0, end = tracks.length - 1;
                    while (start < end) {
                        const middle = Math.floor((start + end) / 2);
                        const box = tracks[middle].getBoundingClientRect();
                        if (coordinate >= (horizontal ? box.right : box.bottom))
                            start = middle + 1;
                        else
                            end = middle;
                    }
                    return tracks[start];
                };
                const col = trackAt(this.#colElements, event.clientX, true);
                const tr = trackAt(body.rows, event.clientY, false);
                columnId = col.dataset.columnId;
                rowId = tr.dataset.rowId;
            }
            if (!rowId || !columnId)
                return;
            if (this.#hoverRowId === rowId && this.#hoverColumnId === columnId)
                return;
            alignHandles.row.get(rowId)?.();
            alignHandles.column.get(columnId)?.();
            this.#hoverRowId = rowId;
            this.#hoverColumnId = columnId;
            this.#syncHover();
        }, { signal: this.#events.signal });
        table.append(body);
        canvas.append(table);
        const selection = el('div', 'nb-table-selection');
        selection.dataset.visible = 'false';
        canvas.append(selection);
        this.#selectionOverlay = selection;
        const dropLine = el('div', 'nb-table-drop-line');
        dropLine.dataset.visible = 'false';
        canvas.append(dropLine);
        this.#dropLine = dropLine;
        window.addEventListener('resize', () => this.#syncSelection(), {
            signal: this.#events.signal,
        });
        if (!this.#readonly) {
            const makeAddBtn = (className, ariaLabel, axis, onClick) => {
                const button = btn(className, { icon: 'plus', ariaLabel });
                button.addEventListener('pointerdown', event => this.#beginAddDrag(event, axis), { signal: this.#events.signal });
                button.addEventListener('click', event => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (this.#suppressAddClick) {
                        this.#suppressAddClick = false;
                        return;
                    }
                    onClick();
                }, { signal: this.#events.signal });
                return button;
            };
            const addColumn = makeAddBtn('nb-table-add-column', this.#host.t('Add column'), 'column', () => this.#addCounts(0, 1));
            const addRow = makeAddBtn('nb-table-add-row', this.#host.t('Add row'), 'row', () => this.#addCounts(1, 0));
            const addCorner = makeAddBtn('nb-table-add-corner', this.#host.t('Add row and column'), 'corner', () => this.#addCounts(1, 1, true));
            this.#addColBtn = addColumn;
            this.#addRowBtn = addRow;
            this.#addCornerBtn = addCorner;
            canvas.append(addColumn, addRow, addCorner);
        }
        scroll.append(canvas);
        this.element.append(scroll);
        this.#syncedData = this.#data;
        this.#syncHover();
        this.#syncSelection();
        if (focusedHandle?.rowId) {
            (this.#rowHandles.get(focusedHandle.rowId) ?? this.#rowHandles.values().next().value)?.focus();
        }
        else if (focusedHandle?.columnId) {
            (this.#colHandles.get(focusedHandle.columnId) ?? this.#colHandles.values().next().value)?.focus();
        }
    }
    #syncValues() {
        const root = this.element.getRootNode();
        const prev = this.#syncedData;
        const prevRowById = prev
            ? new Map(prev.rows.map(row => [row.id, row]))
            : null;
        for (const row of this.#data.rows) {
            const prevRow = prevRowById?.get(row.id);
            if (prevRow === row)
                continue;
            for (const column of this.#data.columns) {
                const tableCell = row.cells[column.id];
                if (prevRow && prevRow.cells[column.id] === tableCell)
                    continue;
                const cell = this.#cells.get(cellKey(row.id, column.id));
                if (!cell || this.#richText.isComposing(cell))
                    continue;
                const expectedSig = tableCell?.runs && tableCell.runs.length > 0 ? runsSignature(tableCell.runs) : '';
                const expectedText = tableCell?.text ?? (tableCell?.runs ? plainText(tableCell.runs) : '');
                const currentSig = cell.dataset.runs ?? '';
                const currentText = plainText(readRichTextRuns(cell));
                if (currentSig === expectedSig && currentText === expectedText)
                    continue;
                const focused = root.activeElement === cell;
                const saved = focused ? selectionOffsets(cell) : null;
                this.#renderCellContent(cell, tableCell);
                if (focused) {
                    const maxLen = tableCell?.runs ? runsLength(tableCell.runs) : expectedText.length;
                    if (saved) {
                        setSelectionOffsets(cell, Math.min(saved.start, maxLen), Math.min(saved.end, maxLen));
                    }
                    else {
                        placeCaret(cell, 'end');
                    }
                }
            }
        }
        this.#syncedData = this.#data;
    }
    #syncHover() {
        const syncHandles = (shown, handles, hoverId, selectedId, attr) => {
            const next = new Set();
            if (hoverId) {
                const handle = handles.get(hoverId);
                if (handle)
                    next.add(handle);
            }
            if (selectedId) {
                const handle = handles.get(selectedId);
                if (handle)
                    next.add(handle);
            }
            for (const handle of shown) {
                if (next.has(handle))
                    continue;
                handle.dataset.visible = 'false';
                handle.dataset.active = 'false';
            }
            for (const handle of next) {
                handle.dataset.visible = 'true';
                handle.dataset.active = String(selectedId !== null && handle.dataset[attr] === selectedId);
            }
            return next;
        };
        this.#shownRowHandles = syncHandles(this.#shownRowHandles, this.#rowHandles, this.#hoverRowId, this.#selected?.type === 'row' ? this.#selected.id : null, 'rowId');
        this.#shownColHandles = syncHandles(this.#shownColHandles, this.#colHandles, this.#hoverColumnId, this.#selected?.type === 'column' ? this.#selected.id : null, 'columnId');
        const lastRow = this.#data.rows[this.#data.rows.length - 1];
        const lastColumn = this.#data.columns[this.#data.columns.length - 1];
        const atLastRow = Boolean(lastRow && this.#hoverRowId === lastRow.id);
        const atLastColumn = Boolean(lastColumn && this.#hoverColumnId === lastColumn.id);
        if (this.#addColBtn)
            this.#addColBtn.dataset.visible = String(atLastColumn);
        if (this.#addRowBtn)
            this.#addRowBtn.dataset.visible = String(atLastRow);
        if (this.#addCornerBtn)
            this.#addCornerBtn.dataset.visible = String(atLastRow && atLastColumn);
    }
    #areaBounds() {
        const area = this.#area;
        if (!area)
            return null;
        const anchorRow = this.#data.rows.findIndex(row => row.id === area.anchorRowId);
        const anchorColumn = this.#data.columns.findIndex(column => column.id === area.anchorColumnId);
        const focusRow = this.#data.rows.findIndex(row => row.id === area.focusRowId);
        const focusColumn = this.#data.columns.findIndex(column => column.id === area.focusColumnId);
        if (anchorRow < 0 || anchorColumn < 0 || focusRow < 0 || focusColumn < 0) {
            this.#area = null;
            return null;
        }
        return expandTableRange(this.#data, {
            rowStart: Math.min(anchorRow, focusRow),
            rowEnd: Math.max(anchorRow, focusRow),
            columnStart: Math.min(anchorColumn, focusColumn),
            columnEnd: Math.max(anchorColumn, focusColumn),
        });
    }
    #syncSelection() {
        const bounds = this.#areaBounds();
        const next = new Map();
        const setFlag = (td, flag) => {
            if (td)
                next.set(td, (next.get(td) ?? 0) | flag);
        };
        if (this.#selected?.type === 'row') {
            for (const column of this.#data.columns) {
                setFlag(this.#cellTds.get(cellKey(this.#selected.id, column.id)), 1);
            }
        }
        else if (this.#selected?.type === 'column') {
            for (const row of this.#data.rows) {
                setFlag(this.#cellTds.get(cellKey(row.id, this.#selected.id)), 2);
            }
        }
        if (bounds) {
            for (let rowIndex = bounds.rowStart; rowIndex <= bounds.rowEnd; rowIndex += 1) {
                const row = this.#data.rows[rowIndex];
                if (!row)
                    continue;
                for (let columnIndex = bounds.columnStart; columnIndex <= bounds.columnEnd; columnIndex += 1) {
                    const column = this.#data.columns[columnIndex];
                    if (column)
                        setFlag(this.#cellTds.get(cellKey(row.id, column.id)), 4);
                }
            }
        }
        for (const [td] of this.#selectedTds) {
            if (next.has(td))
                continue;
            td.classList.remove('is-row-selected', 'is-column-selected', 'is-area-selected');
            td.setAttribute('aria-selected', 'false');
        }
        for (const [td, mask] of next) {
            if (this.#selectedTds.get(td) === mask)
                continue;
            td.classList.toggle('is-row-selected', (mask & 1) !== 0);
            td.classList.toggle('is-column-selected', (mask & 2) !== 0);
            td.classList.toggle('is-area-selected', (mask & 4) !== 0);
            td.setAttribute('aria-selected', 'true');
        }
        this.#selectedTds = next;
        this.#positionSelectionOverlay(bounds);
    }
    #positionSelectionOverlay(bounds) {
        const overlay = this.#selectionOverlay;
        if (!overlay)
            return;
        if (!bounds) {
            overlay.dataset.visible = 'false';
            return;
        }
        const firstRow = this.#data.rows[bounds.rowStart];
        const lastRow = this.#data.rows[bounds.rowEnd];
        const firstColumn = this.#data.columns[bounds.columnStart];
        const lastColumn = this.#data.columns[bounds.columnEnd];
        if (!firstRow || !lastRow || !firstColumn || !lastColumn) {
            overlay.dataset.visible = 'false';
            return;
        }
        const firstCell = this.#cellTds.get(cellKey(firstRow.id, firstColumn.id));
        const lastCell = this.#cellTds.get(cellKey(lastRow.id, lastColumn.id));
        const canvas = overlay.parentElement;
        if (!firstCell || !lastCell || !canvas) {
            overlay.dataset.visible = 'false';
            return;
        }
        const canvasRect = canvas.getBoundingClientRect();
        const firstRect = firstCell.getBoundingClientRect();
        const lastRect = lastCell.getBoundingClientRect();
        const left = Math.min(firstRect.left, lastRect.left) - canvasRect.left;
        const top = Math.min(firstRect.top, lastRect.top) - canvasRect.top;
        const right = Math.max(firstRect.right, lastRect.right) - canvasRect.left;
        const bottom = Math.max(firstRect.bottom, lastRect.bottom) - canvasRect.top;
        overlay.style.left = `${left}px`;
        overlay.style.top = `${top}px`;
        overlay.style.width = `${Math.max(0, right - left)}px`;
        overlay.style.height = `${Math.max(0, bottom - top)}px`;
        overlay.dataset.visible = 'true';
    }
    #clearAreaSelection() {
        if (!this.#area)
            return;
        this.#area = null;
        this.#syncSelection();
    }
    #beginCellRange(event, rowId, columnId) {
        if (this.#readonly || event.button !== 0 || !event.isPrimary)
            return;
        if (event.shiftKey && this.#activeCell) {
            event.preventDefault();
            this.#area = {
                anchorRowId: this.#area?.anchorRowId ?? this.#activeCell.rowId,
                anchorColumnId: this.#area?.anchorColumnId ?? this.#activeCell.columnId,
                focusRowId: rowId, focusColumnId: columnId,
            };
            this.#syncSelection();
            return;
        }
        this.#clearAreaSelection();
        const drag = {
            anchorRowId: rowId,
            anchorColumnId: columnId,
            moved: false,
        };
        this.#drag = drag;
        const root = this.element.getRootNode();
        beginWindowDrag(this.#events.signal, moveEvent => {
            if (this.#drag !== drag)
                return;
            const target = this.#cellFromEvent(moveEvent);
            if (!target)
                return;
            const targetRowId = target.dataset.rowId;
            const targetColumnId = target.dataset.columnId;
            if (!targetRowId || !targetColumnId)
                return;
            if (!drag.moved &&
                targetRowId === drag.anchorRowId &&
                targetColumnId === drag.anchorColumnId) {
                return;
            }
            drag.moved = true;
            this.element.classList.add('is-selecting');
            this.#area = {
                anchorRowId: drag.anchorRowId,
                anchorColumnId: drag.anchorColumnId,
                focusRowId: targetRowId,
                focusColumnId: targetColumnId,
            };
            nativeSelection(root)?.removeAllRanges();
            moveEvent.preventDefault();
            this.#syncSelection();
        }, () => {
            if (this.#drag !== drag)
                return;
            this.#drag = null;
            this.element.classList.remove('is-selecting');
            if (drag.moved) {
                this.#suppressCellClick = true;
                window.setTimeout(() => {
                    this.#suppressCellClick = false;
                }, 0);
            }
            else {
                this.#area = null;
            }
            this.#syncSelection();
            if (drag.moved)
                this.#restoreActiveCaret();
        }, () => {
            if (this.#drag === drag)
                this.#drag = null;
            this.element.classList.remove('is-selecting');
        });
    }
    #cellFromEvent(event) {
        for (const node of event.composedPath()) {
            if (node instanceof HTMLElement && node.classList.contains('nb-table-cell')) {
                return node;
            }
        }
        return null;
    }
    #restoreActiveCaret() {
        const active = this.#activeCell;
        if (!active)
            return;
        const cell = this.#cells.get(cellKey(active.rowId, active.columnId));
        if (!cell)
            return;
        cell.focus();
        placeCaret(cell, 'end');
    }
    #history(redo) {
        const active = this.#activeCell;
        const rowIndex = active
            ? this.#data.rows.findIndex(row => row.id === active.rowId)
            : -1;
        const columnIndex = active
            ? this.#data.columns.findIndex(column => column.id === active.columnId)
            : -1;
        if (redo)
            this.#host.redo();
        else
            this.#host.undo();
        if (!this.element.isConnected) {
            this.#host.focusAfterHistory();
            return;
        }
        const root = this.element.getRootNode();
        const activeEl = active
            ? this.#cells.get(cellKey(active.rowId, active.columnId))
            : undefined;
        if (activeEl && root.activeElement === activeEl)
            return;
        const focus = () => this.#focusHistoryCell(active, rowIndex, columnIndex);
        focus();
        requestAnimationFrame(focus);
    }
    #focusHistoryCell(active, rowIndex, columnIndex) {
        if (this.#data.rows.length === 0 || this.#data.columns.length === 0)
            return;
        const row = (active && this.#data.rows.find(item => item.id === active.rowId)) ||
            this.#data.rows[Math.min(Math.max(rowIndex, 0), this.#data.rows.length - 1)];
        const column = (active &&
            this.#data.columns.find(item => item.id === active.columnId)) ||
            this.#data.columns[Math.min(Math.max(columnIndex, 0), this.#data.columns.length - 1)];
        if (row && column)
            this.focusCell(row.id, column.id, 'end');
    }
    #onClickCapture = (event) => {
        if (!this.#suppressCellClick)
            return;
        this.#suppressCellClick = false;
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
    };
    #rangeText() {
        const bounds = this.#areaBounds();
        if (!bounds)
            return null;
        const lines = [];
        for (let rowIndex = bounds.rowStart; rowIndex <= bounds.rowEnd; rowIndex += 1) {
            const row = this.#data.rows[rowIndex];
            if (!row)
                continue;
            const cells = [];
            for (let columnIndex = bounds.columnStart; columnIndex <= bounds.columnEnd; columnIndex += 1) {
                const column = this.#data.columns[columnIndex];
                if (column)
                    cells.push(tsvCell(tableCellText(row, column.id)));
            }
            lines.push(cells.join('\t'));
        }
        return lines.join('\n');
    }
    #clearSelectedCells() {
        const bounds = this.#areaBounds();
        if (!bounds)
            return;
        this.#area = null;
        const next = clearTableRange(this.#data, bounds);
        if (next !== this.#data)
            this.#host.commit(next);
        this.#syncSelection();
    }
    #copyRange(event, text) {
        const bounds = this.#areaBounds();
        const columns = this.#data.columns.slice(bounds.columnStart, bounds.columnEnd + 1);
        const rows = this.#data.rows.slice(bounds.rowStart, bounds.rowEnd + 1);
        event.clipboardData?.setData('text/plain', text);
        event.clipboardData?.setData('text/html', blocksToHtml([createBlock('table', { props: { table: { rows, columns } } })]));
    }
    #onCopy = (event) => {
        if (this.#readonly)
            return;
        const text = this.#rangeText();
        if (text === null)
            return;
        this.#copyRange(event, text);
        event.preventDefault();
    };
    #onCut = (event) => {
        if (this.#readonly)
            return;
        const text = this.#rangeText();
        if (text === null)
            return;
        this.#copyRange(event, text);
        event.preventDefault();
        this.#clearSelectedCells();
    };
    #onPaste = (event) => {
        if (this.#readonly)
            return;
        const bounds = this.#areaBounds();
        if (!bounds) {
            const cell = this.#cellFromEvent(event);
            if (!cell)
                return;
            const plain = event.clipboardData?.getData('text/plain') ?? '';
            if (!plain)
                return;
            event.preventDefault();
            event.stopPropagation();
            this.#richText.pasteIntoRichText(cell, plain.replace(/\r\n?/gu, '\n'));
            return;
        }
        const text = event.clipboardData?.getData('text/plain') ?? '';
        if (!text)
            return;
        const grid = parseTsv(text);
        if (grid.length === 0)
            return;
        event.preventDefault();
        event.stopPropagation();
        let data = this.#data;
        const width = grid.reduce((max, line) => Math.max(max, line.length), 0);
        const neededColumns = bounds.columnStart + width;
        while (data.columns.length < neededColumns) {
            const last = data.columns[data.columns.length - 1];
            const result = insertTableColumn(data, last?.id ?? null);
            if (!result.columnId)
                break;
            data = result.data;
        }
        const neededRows = bounds.rowStart + grid.length;
        while (data.rows.length < neededRows) {
            const last = data.rows[data.rows.length - 1];
            const result = insertTableRow(data, last?.id ?? null);
            if (!result.rowId)
                break;
            data = result.data;
        }
        data = setTableRangeText(data, bounds.rowStart, bounds.columnStart, grid);
        const lastRow = data.rows[Math.min(neededRows, data.rows.length) - 1];
        const lastColumn = data.columns[Math.min(neededColumns, data.columns.length) - 1];
        const anchorRow = data.rows[bounds.rowStart];
        const anchorColumn = data.columns[bounds.columnStart];
        if (!anchorRow || !anchorColumn)
            return;
        this.#area = {
            anchorRowId: anchorRow.id,
            anchorColumnId: anchorColumn.id,
            focusRowId: lastRow?.id ?? anchorRow.id,
            focusColumnId: lastColumn?.id ?? anchorColumn.id,
        };
        this.#host.commit(data);
        this.#syncSelection();
        requestAnimationFrame(() => {
            const cell = this.#cells.get(cellKey(anchorRow.id, anchorColumn.id));
            if (!cell)
                return;
            cell.focus();
            placeCaret(cell, 'end');
        });
    };
    #commitCell(rowId, columnId, cell) {
        const runs = readRichTextRuns(cell);
        const next = setTableCellRuns(this.#data, rowId, columnId, runs);
        const nextCell = next.rows.find(row => row.id === rowId)?.cells[columnId];
        cell.dataset.runs =
            nextCell?.runs && nextCell.runs.length > 0 ? runsSignature(nextCell.runs) : '';
        if (next === this.#data)
            return;
        this.#host.commit(next, { mergeKey: `tb:${rowId}:${columnId}` });
    }
    #beginAddDrag(event, axis) {
        if (this.#readonly || event.button !== 0)
            return;
        const startX = event.clientX;
        const startY = event.clientY;
        beginWindowDrag(this.#events.signal, moveEvent => {
            this.#syncAddTip(moveEvent.clientX, moveEvent.clientY, axis, startX, startY);
        }, upEvent => {
            this.#removeAddTip();
            if (upEvent.type === 'pointercancel')
                return;
            const dx = upEvent.clientX - startX;
            const dy = upEvent.clientY - startY;
            if (Math.abs(dx) < 6 && Math.abs(dy) < 6)
                return;
            this.#suppressAddClick = true;
            window.setTimeout(() => {
                this.#suppressAddClick = false;
            }, 0);
            const { rows, columns } = addDragCounts(axis, dx, dy);
            this.#addCounts(rows, columns);
        }, () => this.#removeAddTip());
    }
    #syncAddTip(x, y, axis, startX, startY) {
        let tip = this.#addTip;
        if (!tip) {
            tip = el('div', 'nb-table-add-tip');
            this.element.getRootNode().append(tip);
            this.#addTip = tip;
        }
        const { rows, columns } = addDragCounts(axis, x - startX, y - startY);
        const { t } = this.#host;
        tip.textContent = [
            rows && '+' + t(rows === 1 ? '{count} row' : '{count} rows', rows),
            columns && '+' + t(columns === 1 ? '{count} column' : '{count} columns', columns),
        ].filter(Boolean).join(', ');
        tip.style.left = `${x + 14}px`;
        tip.style.top = `${y + 14}px`;
    }
    #removeAddTip() {
        this.#addTip?.remove();
        this.#addTip = null;
    }
    #addCounts(rows, columns, cornerClick = false) {
        let data = this.#data;
        let focusRow = '', focusColumn = '';
        // A null anchor appends without searching for the last row or column.
        for (let i = 0; i < rows; i++) {
            const result = insertTableRow(data);
            focusRow = result.rowId;
            if (!focusRow)
                break;
            data = result.data;
        }
        for (let i = 0; i < columns; i++) {
            const result = insertTableColumn(data);
            focusColumn = result.columnId;
            if (!focusColumn)
                break;
            data = result.data;
        }
        if (data === this.#data)
            return;
        this.#host.commit(data);
        if (!focusRow && !focusColumn)
            return;
        // At the column limit the corner button can still append a row.
        const column = cornerClick ? data.columns.at(-1) : data.columns[0];
        requestAnimationFrame(() => this.focusCell(focusRow || data.rows[0]?.id || '', focusColumn || column?.id || '', 'start'));
    }
    #startColumnResize(event, columnId) {
        if (this.#readonly)
            return;
        const index = this.#data.columns.findIndex(column => column.id === columnId);
        const col = this.#colElements[index];
        if (!col)
            return;
        event.preventDefault();
        event.stopPropagation();
        const startX = event.clientX;
        const startWidth = col.getBoundingClientRect().width;
        const originalWidth = col.style.width;
        const restore = () => {
            col.style.width = originalWidth;
            this.#syncSelection();
        };
        beginWindowDrag(this.#events.signal, moveEvent => {
            const width = Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, Math.round(startWidth + moveEvent.clientX - startX)));
            col.style.width = `${width}px`;
            this.#syncSelection();
        }, endEvent => {
            if (endEvent.type === 'pointercancel') {
                restore();
                return;
            }
            const width = Number.parseFloat(col.style.width);
            if (Number.isFinite(width)) {
                this.#host.commit(setTableColumnWidth(this.#data, columnId, width));
            }
        }, restore);
    }
    #startReorderDrag(event, markSources, updateTarget, commitTarget) {
        if (this.#readonly || event.button !== 0 || !event.isPrimary)
            return;
        event.stopPropagation();
        const startX = event.clientX;
        const startY = event.clientY;
        let dragging = false;
        let hasTarget = false;
        const cleanup = () => {
            this.element.classList.remove('is-reordering');
            for (const node of this.element.querySelectorAll('.is-drag-source')) {
                node.classList.remove('is-drag-source');
            }
            if (this.#dropLine)
                this.#dropLine.dataset.visible = 'false';
        };
        beginWindowDrag(this.#events.signal, moveEvent => {
            if (!dragging) {
                if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < 5) {
                    return;
                }
                dragging = true;
                this.#closePopover();
                this.#clearAreaSelection();
                this.element.classList.add('is-reordering');
                markSources();
            }
            moveEvent.preventDefault();
            hasTarget = updateTarget(moveEvent);
        }, upEvent => {
            cleanup();
            if (!dragging)
                return;
            this.#suppressHandleClick = true;
            window.setTimeout(() => {
                this.#suppressHandleClick = false;
            }, 0);
            if (upEvent.type !== 'pointercancel' && hasTarget) {
                commitTarget();
            }
        }, cleanup);
    }
    #beginAxisDrag(event, axis, id) {
        let target = null;
        const isRow = axis === 'row';
        const escaped = CSS.escape(id);
        this.#startReorderDrag(event, () => {
            const selector = isRow
                ? `.nb-table-grid tbody tr[data-row-id="${escaped}"]`
                : `.nb-table-grid td[data-column-id="${escaped}"]`;
            for (const node of this.element.querySelectorAll(selector)) {
                node.classList.add('is-drag-source');
            }
        }, moveEvent => {
            const dropLine = this.#dropLine;
            const canvas = dropLine?.parentElement;
            const table = this.element.querySelector('.nb-table-grid');
            const nodes = this.element.querySelectorAll(isRow
                ? '.nb-table-grid tbody tr[data-row-id]'
                : '.nb-table-grid col[data-column-id]');
            if (!dropLine || !canvas || !table || nodes.length === 0)
                return false;
            const canvasRect = canvas.getBoundingClientRect();
            const tableRect = table.getBoundingClientRect();
            let chosen = null;
            for (const node of nodes) {
                const itemId = isRow ? node.dataset.rowId : node.dataset.columnId;
                if (!itemId)
                    continue;
                const rect = node.getBoundingClientRect();
                const before = isRow
                    ? moveEvent.clientY < rect.top + rect.height / 2
                    : moveEvent.clientX < rect.left + rect.width / 2;
                if (before) {
                    chosen = {
                        id: itemId,
                        position: 'before',
                        coord: (isRow ? rect.top - canvasRect.top : rect.left - canvasRect.left),
                    };
                    break;
                }
                chosen = {
                    id: itemId,
                    position: 'after',
                    coord: (isRow ? rect.bottom - canvasRect.top : rect.right - canvasRect.left),
                };
            }
            if (!chosen)
                return false;
            target = { id: chosen.id, position: chosen.position };
            dropLine.dataset.axis = axis;
            dropLine.style.left = `${isRow ? tableRect.left - canvasRect.left : chosen.coord}px`;
            dropLine.style.top = `${isRow ? chosen.coord : tableRect.top - canvasRect.top}px`;
            dropLine.style.width = isRow ? `${tableRect.width}px` : '';
            dropLine.style.height = isRow ? '' : `${tableRect.height}px`;
            dropLine.dataset.visible = 'true';
            return true;
        }, () => {
            if (!target)
                return;
            const next = isRow
                ? moveTableRowTo(this.#data, id, target.id, target.position)
                : moveTableColumnTo(this.#data, id, target.id, target.position);
            if (next !== this.#data)
                this.#host.commit(next);
        });
    }
    #onCellKeyDown(event, rowId, columnId) {
        if (this.#richText.isComposingKey(event, event.target))
            return;
        if (this.#readonly && event.key !== 'Tab')
            return;
        const formatTag = shortcutTag(event);
        if (formatTag && !this.#readonly) {
            event.preventDefault();
            this.#clearAreaSelection();
            this.#richText.toggleInlineTag(formatTag);
            return;
        }
        const mod = event.metaKey || event.ctrlKey;
        if (handleHistoryKey(event, redo => this.#history(redo)))
            return;
        if (this.#area) {
            if (event.key === 'Escape') {
                event.preventDefault();
                this.#clearAreaSelection();
                return;
            }
            if (event.key === 'Delete' || event.key === 'Backspace') {
                event.preventDefault();
                this.#clearSelectedCells();
                return;
            }
            if (!mod && !event.shiftKey &&
                (event.key.startsWith('Arrow') ||
                    event.key === 'Home' ||
                    event.key === 'End' ||
                    event.key === 'PageUp' ||
                    event.key === 'PageDown')) {
                this.#clearAreaSelection();
            }
        }
        const r = this.#data.rows.findIndex(row => row.id === rowId);
        const c = this.#data.columns.findIndex(col => col.id === columnId);
        const target = event.target;
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            event.preventDefault();
            this.#openCellContextMenu(rowId, columnId, target);
            return;
        }
        if (event.key === 'Tab') {
            const direction = event.shiftKey ? -1 : 1;
            const width = this.#data.columns.length;
            let index = r * width + c + direction;
            while (index >= 0 && index < this.#data.rows.length * width) {
                const row = this.#data.rows[Math.floor(index / width)];
                const col = this.#data.columns[index % width];
                if (this.#cells.has(cellKey(row.id, col.id))) {
                    event.preventDefault();
                    this.focusCell(row.id, col.id, 'start');
                    return;
                }
                index += direction;
            }
            if (this.#host.leaveGrid(event.shiftKey))
                event.preventDefault();
            else if (!event.shiftKey && !this.#readonly) {
                event.preventDefault();
                this.#colHandles.get(this.#data.columns[0].id)?.focus();
            }
            return;
        }
        if (event.key.startsWith('Arrow') && !mod) {
            const range = this.#area;
            const focusRow = range ? this.#data.rows.findIndex(row => row.id === range.focusRowId) : r;
            const focusCol = range ? this.#data.columns.findIndex(col => col.id === range.focusColumnId) : c;
            const span = tableSpanAt(this.#data, focusRow, focusCol);
            let y = focusRow, x = focusCol;
            if (event.key === 'ArrowDown')
                y = (span?.rowEnd ?? y) + 1;
            if (event.key === 'ArrowUp')
                y = (span?.rowStart ?? y) - 1;
            if (event.key === 'ArrowRight')
                x = (span?.columnEnd ?? x) + 1;
            if (event.key === 'ArrowLeft')
                x = (span?.columnStart ?? x) - 1;
            const row = this.#data.rows[y], col = this.#data.columns[x];
            if (!row || !col)
                return;
            const offsets = selectionOffsets(target);
            const backward = x < focusCol || y < focusRow;
            if (!range && offsets && (offsets.start !== offsets.end ||
                offsets.start !== (backward ? 0 : plainText(readRichTextRuns(target)).length)))
                return;
            event.preventDefault();
            if (event.shiftKey) {
                this.#area = { anchorRowId: range?.anchorRowId ?? rowId, anchorColumnId: range?.anchorColumnId ?? columnId,
                    focusRowId: row.id, focusColumnId: col.id };
                this.#syncSelection();
            }
            else
                this.focusCell(row.id, col.id, backward ? 'end' : 'start');
            return;
        }
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            const rowEnd = tableSpanAt(this.#data, r, c)?.rowEnd ?? r;
            const nextRow = this.#data.rows[rowEnd + 1];
            if (nextRow)
                this.focusCell(nextRow.id, columnId, 'start');
            else
                this.#addCounts(1, 0);
        }
    }
    #menuContent() {
        return el('div', 'nb-table-menu-content');
    }
    #addColors(content, current, select) {
        const section = el('div', 'nb-table-menu-colors');
        section.append(el('span', 'nb-table-menu-label', this.#host.t('Background color')));
        const colors = el('div', 'nb-table-color-list');
        const defaultButton = btn('nb-table-color nb-table-color-default', {
            title: this.#host.t('Default'),
            ariaLabel: this.#host.t('Default background'),
        });
        defaultButton.addEventListener('click', () => {
            select(undefined);
            this.#closePopover();
        });
        colors.append(defaultButton);
        for (const item of TABLE_COLORS) {
            const button = btn('nb-table-color', {
                title: this.#host.t(item.name),
                ariaLabel: this.#host.t(`${item.name} background`),
                dataset: { active: String(item.color === current) },
            });
            button.style.background = item.color;
            button.addEventListener('click', () => {
                select(item.color);
                this.#closePopover();
            });
            colors.append(button);
        }
        section.append(colors);
        content.append(section);
    }
    #addMenuItem(content, label, action, disabled = false, danger = false, iconName) {
        const text = this.#host.t(label);
        const button = btn(danger ? 'danger' : undefined, { disabled });
        if (iconName) {
            const glyph = iconSpan(iconName);
            button.append(glyph, el('span', undefined, text));
        }
        else {
            button.textContent = text;
        }
        button.addEventListener('click', () => {
            this.#closePopover();
            action();
        });
        content.append(button);
    }
    #onContextMenu = (event) => {
        if (this.#readonly || event.shiftKey)
            return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target)
            return;
        this.#richText.hideToolbar();
        const anchor = pointAnchor(event.clientX, event.clientY);
        const rowHandle = target.closest('.nb-table-row-handle[data-row-id]');
        if (rowHandle?.dataset.rowId) {
            event.preventDefault();
            event.stopPropagation();
            this.#openAxisMenu('row', rowHandle.dataset.rowId, anchor);
            return;
        }
        const colHandle = target.closest('.nb-table-column-handle[data-column-id]');
        if (colHandle?.dataset.columnId) {
            event.preventDefault();
            event.stopPropagation();
            this.#openAxisMenu('column', colHandle.dataset.columnId, anchor);
            return;
        }
        const td = target.closest('td.nb-table-cell-wrap[data-row-id][data-column-id]');
        if (td?.dataset.rowId && td.dataset.columnId) {
            event.preventDefault();
            event.stopPropagation();
            this.#openCellContextMenu(td.dataset.rowId, td.dataset.columnId, anchor);
        }
    };
    #openCellContextMenu(rowId, columnId, anchor) {
        if (this.#readonly)
            return;
        const row = this.#data.rows.find(item => item.id === rowId);
        const column = this.#data.columns.find(item => item.id === columnId);
        if (!row || !column)
            return;
        const content = this.#menuContent();
        this.#addColors(content, row.backgroundColor, color => {
            this.#host.commit(setTableRowColor(this.#data, rowId, color));
        });
        const actions = el('div', 'nb-table-menu-actions');
        const bounds = this.#areaBounds();
        const cell = row.cells[columnId];
        const focusAnchor = (r, c) => this.focusCell(this.#data.rows[r].id, this.#data.columns[c].id);
        const topLeft = bounds && tableSpanAt(this.#data, bounds.rowStart, bounds.columnStart);
        const singleAnchor = topLeft && topLeft.rowEnd === bounds.rowEnd && topLeft.columnEnd === bounds.columnEnd;
        if (bounds && !singleAnchor && (bounds.rowStart !== bounds.rowEnd || bounds.columnStart !== bounds.columnEnd)) {
            this.#addMenuItem(actions, 'Merge cells', () => {
                const next = mergeTableCells(this.#data, bounds);
                if (next === this.#data) {
                    window.alert(this.#host.t('Merged cell text exceeds the 10,000 character limit.'));
                    return;
                }
                this.#host.commit(next);
                focusAnchor(bounds.rowStart, bounds.columnStart);
            });
        }
        if (cell?.rowspan || cell?.colspan) {
            this.#addMenuItem(actions, 'Split cell', () => {
                this.#host.commit(unmergeTableCell(this.#data, rowId, columnId));
                this.focusCell(rowId, columnId);
            });
        }
        if (this.#area) {
            this.#addMenuItem(actions, 'Clear selected cells', () => this.#clearSelectedCells(), false, false, 'x');
        }
        this.#axisActions(actions, 'row', rowId);
        this.#axisActions(actions, 'column', columnId);
        content.append(actions);
        this.#showMenu(anchor, content);
    }
    #openAxisMenu(axis, id, anchor) {
        if (this.#readonly)
            return;
        const isRow = axis === 'row';
        const items = isRow ? this.#data.rows : this.#data.columns;
        const index = items.findIndex(item => item.id === id);
        const item = items[index];
        if (!item)
            return;
        this.#clearAreaSelection();
        this.#selected = { type: axis, id };
        this.#syncSelection();
        this.#syncHover();
        const content = this.#menuContent();
        this.#addColors(content, item.backgroundColor, color => {
            this.#host.commit(isRow
                ? setTableRowColor(this.#data, id, color)
                : setTableColumnColor(this.#data, id, color));
        });
        const actions = el('div', 'nb-table-menu-actions');
        this.#axisActions(actions, axis, id, index);
        content.append(actions);
        this.#showMenu(anchor, content);
    }
    // Cell menus offer both axes. Handle menus also move and focus the axis.
    #axisActions(actions, axis, id, index) {
        const row = axis === 'row';
        const handle = index !== undefined;
        const count = row ? this.#data.rows.length : this.#data.columns.length;
        const prev = row ? 'arrowUp' : 'arrowLeft';
        const next = row ? 'arrowDown' : 'arrowRight';
        const insert = (position) => {
            const result = row
                ? insertTableRow(this.#data, id, position)
                : insertTableColumn(this.#data, id, position);
            this.#host.commit(result.data);
            if (handle)
                requestAnimationFrame(() => this.focusCell('rowId' in result ? result.rowId : this.#data.rows[0]?.id ?? '', 'columnId' in result ? result.columnId : this.#data.columns[0]?.id ?? '', 'start'));
        };
        const before = handle ? (row ? 'Insert Above' : 'Insert Left') : (row ? 'Insert row above' : 'Insert column left');
        const after = handle ? (row ? 'Insert Below' : 'Insert Right') : (row ? 'Insert row below' : 'Insert column right');
        this.#addMenuItem(actions, before, () => insert('before'), false, false, prev);
        this.#addMenuItem(actions, after, () => insert('after'), false, false, next);
        if (handle) {
            const move = row ? moveTableRow : moveTableColumn;
            this.#addMenuItem(actions, row ? 'Move Up' : 'Move Left', () => this.#host.commit(move(this.#data, id, -1)), index === 0, false, prev);
            this.#addMenuItem(actions, row ? 'Move Down' : 'Move Right', () => this.#host.commit(move(this.#data, id, 1)), index === count - 1, false, next);
        }
        this.#addMenuItem(actions, handle ? 'Duplicate' : row ? 'Duplicate row' : 'Duplicate column', () => {
            const result = row ? duplicateTableRow(this.#data, id) : duplicateTableColumn(this.#data, id);
            if ('rowId' in result ? result.rowId : result.columnId)
                this.#host.commit(result.data);
        }, false, false, 'duplicate');
        if (row || handle) {
            const clear = row ? clearTableRow : clearTableColumn;
            this.#addMenuItem(actions, row ? 'Clear row contents' : 'Clear column contents', () => this.#host.commit(clear(this.#data, id)), false, false, 'x');
        }
        this.#addMenuItem(actions, handle ? 'Delete' : row ? 'Delete row' : 'Delete column', () => {
            const data = row ? deleteTableRow(this.#data, id) : deleteTableColumn(this.#data, id);
            if (data !== this.#data)
                this.#host.commit(data);
        }, count <= 1, true, 'trash');
    }
    #showMenu(anchor, content) {
        this.#closePopover();
        const root = this.element.getRootNode();
        const overlay = root.querySelector('.nb-overlay');
        const popover = openAnchoredPopover({
            host: overlay ?? root,
            anchor,
            content,
            className: 'nb-table-menu',
            onDismiss: () => this.#closePopover(),
            place: { side: 'below', gap: 6, margin: 10, fallback: 'flip' },
            dismiss: { pointerTarget: root },
        });
        if (anchor instanceof HTMLElement) {
            content.querySelector('button:not(:disabled)')?.focus();
        }
        popover.element.contentEditable = 'false';
        this.#popover = { ...popover, cleanup: () => {
                const restore = anchor instanceof HTMLElement && popover.element.matches(':focus-within');
                popover.cleanup();
                if (restore)
                    anchor.focus();
            } };
    }
    #closePopover() {
        const popover = this.#popover;
        if (!popover)
            return;
        this.#popover = null;
        const restoreFocus = popover.element.matches(':focus-within');
        const selected = this.#selected;
        popover.cleanup();
        popover.element.remove();
        if (this.#selected) {
            this.#selected = null;
            this.#syncSelection();
            this.#syncHover();
        }
        if (restoreFocus && selected) {
            const handles = selected.type === 'row' ? this.#rowHandles : this.#colHandles;
            handles.get(selected.id)?.focus();
        }
    }
    #createCellResizer(td, columnId) {
        if (this.#readonly)
            return;
        const resizer = el('span', 'nb-table-resizer');
        resizer.setAttribute('role', 'separator');
        resizer.setAttribute('aria-orientation', 'vertical');
        resizer.setAttribute('aria-label', this.#host.t('Resize column'));
        resizer.addEventListener('pointerdown', event => this.#startColumnResize(event, columnId), { signal: this.#events.signal });
        td.append(resizer);
    }
}
