import { MAX_CELL_TEXT_LENGTH, buildTableOccupancyGrid, clearTableRange, withSpan, reconcileTableAxis, tableSpanAt } from './table-spans.js';
import { createId, idRecord } from './id.js';
import { cloneRuns, marksEqual, normalizeRuns, parseInlineRuns, plainText, runsLength, sliceRuns, } from './text.js';
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const MAX_TABLE_COLUMNS = 100;
const MAX_TABLE_ROWS = 1000;
const asString = (value) => typeof value === 'string' ? value.replace(/\r\n?/gu, '\n').slice(0, MAX_CELL_TEXT_LENGTH) : '';
/** Return true if any run carries an inline formatting mark, mention, or page link. */
export function hasRichMarks(runs) {
    return runs.some(run => Boolean(run.marks &&
        (run.marks.bold ||
            run.marks.italic ||
            run.marks.underline ||
            run.marks.strike ||
            run.marks.code ||
            run.marks.link ||
            run.marks.highlight ||
            run.marks.color ||
            run.marks.mention ||
            run.marks.page)));
}
function clampRuns(runs) {
    const cleaned = runs.some(run => run.text.includes('\r'))
        ? runs.map(run => run.text.includes('\r') ? { ...run, text: run.text.replace(/\r\n?/gu, '\n') } : run)
        : runs;
    const normalized = normalizeRuns(cleaned);
    return runsLength(normalized) > MAX_CELL_TEXT_LENGTH
        ? sliceRuns(normalized, 0, MAX_CELL_TEXT_LENGTH)
        : normalized;
}
function runsEqual(a, b) {
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i += 1) {
        const left = a[i];
        const right = b[i];
        if (!left || !right)
            return false;
        if (left.text !== right.text || !marksEqual(left.marks, right.marks))
            return false;
    }
    return true;
}
export function createTableColumn(init) {
    return {
        id: init?.id ?? createId('tc'),
        ...(init?.width !== undefined ? { width: init.width } : {}),
        ...(init?.backgroundColor ? { backgroundColor: init.backgroundColor } : {}),
    };
}
export function createTableRow(init) {
    return {
        id: init?.id ?? createId('tr'),
        ...(init?.backgroundColor ? { backgroundColor: init.backgroundColor } : {}),
        cells: idRecord(),
    };
}
export function createTableData(options = {}) {
    const columnCount = Math.max(1, Math.min(MAX_TABLE_COLUMNS, Math.floor(options.columns ?? 3)));
    const rowCount = Math.max(1, Math.min(MAX_TABLE_ROWS, Math.floor(options.rows ?? 3)));
    return {
        columns: Array.from({ length: columnCount }, () => createTableColumn()),
        rows: Array.from({ length: rowCount }, () => createTableRow()),
    };
}
function parseCell(value) {
    if (value.runs !== undefined) {
        const parsed = parseInlineRuns(value.runs);
        const runs = runsLength(parsed) > MAX_CELL_TEXT_LENGTH
            ? sliceRuns(parsed, 0, MAX_CELL_TEXT_LENGTH)
            : parsed;
        if (runs.length > 0) {
            const text = plainText(runs);
            return hasRichMarks(runs) ? { text, runs } : { text };
        }
    }
    return { text: asString(value.text) };
}
/** Validate untrusted table props, filling ids and defaults. */
export function normalizeTableData(value) {
    if (!isRecord(value))
        return createTableData();
    const columnIds = new Set();
    const columns = [];
    if (Array.isArray(value.columns)) {
        for (const item of value.columns.slice(0, MAX_TABLE_COLUMNS)) {
            if (!isRecord(item))
                continue;
            const rawId = typeof item.id === 'string' && item.id.length > 0 ? item.id : '';
            const id = rawId && !columnIds.has(rawId) ? rawId : createId('tc');
            columnIds.add(id);
            const width = typeof item.width === 'number' && Number.isFinite(item.width)
                ? Math.max(60, Math.min(240, item.width))
                : undefined;
            const backgroundColor = typeof item.backgroundColor === 'string' && item.backgroundColor
                ? item.backgroundColor.slice(0, 40)
                : undefined;
            columns.push({
                id,
                ...(width !== undefined ? { width } : {}),
                ...(backgroundColor ? { backgroundColor } : {}),
            });
        }
    }
    if (columns.length === 0) {
        columns.push(createTableColumn(), createTableColumn(), createTableColumn());
    }
    const rowIds = new Set();
    const rows = [];
    const occupiedUntil = new Array(columns.length).fill(0);
    const spanSize = (size, remaining) => typeof size === 'number' && Number.isInteger(size) && size > 1 ? Math.min(size, remaining) : 1;
    if (Array.isArray(value.rows)) {
        const rawRows = value.rows.slice(0, MAX_TABLE_ROWS).filter(isRecord);
        for (const item of rawRows) {
            const rawId = typeof item.id === 'string' && item.id.length > 0 ? item.id : '';
            const id = rawId && !rowIds.has(rawId) ? rawId : createId('tr');
            rowIds.add(id);
            const cells = idRecord();
            if (isRecord(item.cells)) {
                for (const [c, column] of columns.entries()) {
                    if (occupiedUntil[c] > rows.length)
                        continue;
                    const cell = item.cells[column.id];
                    if (!isRecord(cell))
                        continue;
                    const parsed = parseCell(cell);
                    const height = spanSize(cell.rowspan, rawRows.length - rows.length);
                    let width = spanSize(cell.colspan, columns.length - c);
                    for (let i = 1; i < width; i++) {
                        if (occupiedUntil[c + i] > rows.length) {
                            width = i;
                            break;
                        }
                    }
                    if (height > 1 || width > 1) {
                        cells[column.id] = withSpan(parsed, height, width);
                        occupiedUntil.fill(rows.length + height, c, c + width);
                    }
                    else if (parsed.text)
                        cells[column.id] = parsed;
                }
            }
            const backgroundColor = typeof item.backgroundColor === 'string' && item.backgroundColor
                ? item.backgroundColor.slice(0, 40)
                : undefined;
            rows.push({
                id,
                ...(backgroundColor ? { backgroundColor } : {}),
                cells,
            });
        }
    }
    if (rows.length === 0) {
        rows.push(createTableRow(), createTableRow(), createTableRow());
    }
    return { columns, rows };
}
export function tableCellText(row, columnId) {
    const cell = row?.cells[columnId];
    if (!cell)
        return '';
    return cell.text ?? (cell.runs ? plainText(cell.runs) : '');
}
function cloneTableCell(cell) {
    const text = cell.text ?? (cell.runs ? plainText(cell.runs) : '');
    return cell.runs && cell.runs.length > 0
        ? { ...cell, text, runs: cloneRuns(cell.runs) }
        : { ...cell, text };
}
function cloneCells(cells, columns) {
    const out = idRecord();
    for (const column of columns) {
        const cell = cells[column.id];
        if (cell && (cell.text || cell.colspan || cell.rowspan || cell.runs?.length)) {
            out[column.id] = cloneTableCell(cell);
        }
    }
    return out;
}
/** Deep clone preserving ids (snapshots, history). */
export function cloneTableData(data) {
    return {
        columns: data.columns.map(column => ({ ...column })),
        rows: data.rows.map(row => ({
            id: row.id,
            ...(row.backgroundColor ? { backgroundColor: row.backgroundColor } : {}),
            cells: cloneCells(row.cells, data.columns),
        })),
    };
}
/** Deep clone with fresh row and column ids (copy, duplicate, paste). */
export function duplicateTableData(data) {
    const columnMap = new Map();
    const columns = data.columns.map(column => {
        const id = createId('tc');
        columnMap.set(column.id, id);
        return {
            ...column,
            id,
        };
    });
    const rows = data.rows.map(row => {
        const cells = idRecord();
        for (const [oldId, cell] of Object.entries(row.cells)) {
            const nextId = columnMap.get(oldId);
            if (nextId && (cell.text || cell.colspan || cell.rowspan || cell.runs?.length)) {
                cells[nextId] = cloneTableCell(cell);
            }
        }
        return {
            id: createId('tr'),
            ...(row.backgroundColor ? { backgroundColor: row.backgroundColor } : {}),
            cells,
        };
    });
    return { columns, rows };
}
export function setTableCellText(data, rowId, columnId, text) {
    [rowId, columnId] = anchorIds(data, rowId, columnId);
    const rowIndex = data.rows.findIndex(row => row.id === rowId);
    if (rowIndex < 0)
        return data;
    const row = data.rows[rowIndex];
    const cells = updatePlainCell(row.cells, row.cells, columnId, text);
    if (cells === row.cells)
        return data;
    const rows = data.rows.slice();
    rows[rowIndex] = { ...row, cells };
    return { ...data, rows };
}
function anchorIds(data, rowId, columnId) {
    if (!buildTableOccupancyGrid(data).spans.length)
        return [rowId, columnId];
    const r = data.rows.findIndex(row => row.id === rowId);
    const c = data.columns.findIndex(col => col.id === columnId);
    const span = r >= 0 && c >= 0 ? tableSpanAt(data, r, c) : undefined;
    return span ? [data.rows[span.rowStart].id, data.columns[span.columnStart].id] : [rowId, columnId];
}
function updatePlainCell(original, cells, columnId, text) {
    const value = asString(text);
    const current = cells[columnId];
    if ((current?.text ?? '') === value && !current?.runs)
        return cells;
    if (cells === original)
        cells = idRecord(cells);
    if (value || current?.rowspan || current?.colspan)
        cells[columnId] = withSpan({ text: value }, current?.rowspan ?? 1, current?.colspan ?? 1);
    else
        delete cells[columnId];
    return cells;
}
/** Write a rectangular or ragged grid into existing cells with one copy per changed row. */
export function setTableRangeText(data, rowStart, columnStart, grid) {
    let rows = data.rows;
    for (const [offset, values] of grid.entries()) {
        const index = rowStart + offset;
        const row = rows[index];
        if (!row)
            continue;
        let cells = row.cells;
        for (const [columnOffset, value] of values.entries()) {
            const column = data.columns[columnStart + columnOffset];
            const c = columnStart + columnOffset;
            const span = column && tableSpanAt(data, index, c);
            if (column && (!span || (span.rowStart === index && span.columnStart === c)))
                cells = updatePlainCell(row.cells, cells, column.id, value);
        }
        if (cells === row.cells)
            continue;
        if (rows === data.rows)
            rows = rows.slice();
        rows[index] = { ...row, cells };
    }
    return rows === data.rows ? data : { ...data, rows };
}
/** Set rich-text runs on a cell, maintaining `text` projection and omitting `runs` when plain. */
export function setTableCellRuns(data, rowId, columnId, runs) {
    [rowId, columnId] = anchorIds(data, rowId, columnId);
    const row = data.rows.find(item => item.id === rowId);
    if (!row)
        return data;
    const normalized = clampRuns(runs);
    const text = plainText(normalized);
    const current = row.cells[columnId];
    if (!text && !current?.colspan && !current?.rowspan) {
        if (!current)
            return data;
        return {
            ...data,
            rows: data.rows.map(item => {
                if (item.id !== rowId)
                    return item;
                const cells = idRecord(item.cells);
                delete cells[columnId];
                return { ...item, cells };
            }),
        };
    }
    const rich = hasRichMarks(normalized);
    if (current &&
        current.text === text &&
        (rich ? Boolean(current.runs && runsEqual(current.runs, normalized)) : !current.runs)) {
        return data;
    }
    const nextCell = rich ? { text, runs: normalized } : { text };
    return {
        ...data,
        rows: data.rows.map(item => {
            if (item.id !== rowId)
                return item;
            return {
                ...item,
                cells: { ...item.cells, [columnId]: withSpan(nextCell, current?.rowspan ?? 1, current?.colspan ?? 1) },
            };
        }),
    };
}
export function insertTableRow(data, afterRowId = null, position = 'after') {
    if (data.rows.length >= MAX_TABLE_ROWS)
        return { data, rowId: '' };
    const row = createTableRow();
    const index = afterRowId ? data.rows.findIndex(item => item.id === afterRowId) : data.rows.length - 1;
    const at = index < 0 ? data.rows.length : position === 'before' ? index : index + 1;
    const rows = data.rows.slice();
    rows.splice(at, 0, row);
    return { data: reconcileTableAxis(data, { ...data, rows }, 'rows'), rowId: row.id };
}
export function deleteTableRow(data, rowId) {
    if (data.rows.length <= 1)
        return data;
    return reconcileTableAxis(data, { ...data, rows: data.rows.filter(row => row.id !== rowId) }, 'rows');
}
export function insertTableColumn(data, afterColumnId = null, position = 'after') {
    if (data.columns.length >= MAX_TABLE_COLUMNS)
        return { data, columnId: '' };
    const column = createTableColumn();
    const index = afterColumnId
        ? data.columns.findIndex(item => item.id === afterColumnId)
        : data.columns.length - 1;
    const at = index < 0 ? data.columns.length : position === 'before' ? index : index + 1;
    const columns = data.columns.slice();
    columns.splice(at, 0, column);
    return { data: reconcileTableAxis(data, { ...data, columns }, 'columns'), columnId: column.id };
}
export function deleteTableColumn(data, columnId) {
    if (data.columns.length <= 1)
        return data;
    return reconcileTableAxis(data, {
        columns: data.columns.filter(column => column.id !== columnId),
        rows: data.rows.map(row => {
            const cells = idRecord(row.cells);
            delete cells[columnId];
            return { ...row, cells };
        }),
    }, 'columns');
}
export function setTableColumnWidth(data, columnId, width) {
    const value = Math.max(60, Math.min(240, Math.round(width)));
    return {
        ...data,
        columns: data.columns.map(column => column.id === columnId ? { ...column, width: value } : column),
    };
}
export function tsvCell(value) {
    if (value === '')
        return '""';
    return /[\t\n\r"]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value;
}
export function tableToTsv(data) {
    const rows = data.rows.map(row => data.columns
        .map(column => tableCellText(row, column.id))
        .map(tsvCell)
        .join('\t'));
    return rows.join('\n');
}
export function duplicateTableRow(data, rowId) {
    if (data.rows.length >= MAX_TABLE_ROWS)
        return { data, rowId };
    const index = data.rows.findIndex(row => row.id === rowId);
    const source = data.rows[index];
    if (!source)
        return { data, rowId };
    const row = {
        id: createId('tr'),
        ...(source.backgroundColor ? { backgroundColor: source.backgroundColor } : {}),
        cells: Object.fromEntries(Object.entries(source.cells).map(([columnId, cell]) => [columnId, cloneTableCell(cell)])),
    };
    const rows = data.rows.slice();
    rows.splice(index + 1, 0, row);
    return { data: reconcileTableAxis(data, { ...data, rows }, 'rows'), rowId: row.id };
}
export function duplicateTableColumn(data, columnId) {
    if (data.columns.length >= MAX_TABLE_COLUMNS)
        return { data, columnId };
    const index = data.columns.findIndex(column => column.id === columnId);
    const source = data.columns[index];
    if (!source)
        return { data, columnId };
    const column = {
        ...(source.width !== undefined ? { width: source.width } : {}),
        ...(source.backgroundColor ? { backgroundColor: source.backgroundColor } : {}),
        id: createId('tc'),
    };
    const columns = data.columns.slice();
    columns.splice(index + 1, 0, column);
    return {
        data: reconcileTableAxis(data, {
            columns,
            rows: data.rows.map(row => {
                const cell = row.cells[source.id];
                if (!cell)
                    return row;
                return {
                    ...row,
                    cells: { ...row.cells, [column.id]: cloneTableCell(cell) },
                };
            }),
        }, 'columns'),
        columnId: column.id,
    };
}
export function moveTableRow(data, rowId, direction) {
    const index = data.rows.findIndex(row => row.id === rowId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= data.rows.length)
        return data;
    const rows = data.rows.slice();
    const [row] = rows.splice(index, 1);
    if (!row)
        return data;
    rows.splice(target, 0, row);
    return reconcileTableAxis(data, { ...data, rows }, 'rows');
}
export function moveTableColumn(data, columnId, direction) {
    const index = data.columns.findIndex(column => column.id === columnId);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= data.columns.length)
        return data;
    const columns = data.columns.slice();
    const [column] = columns.splice(index, 1);
    if (!column)
        return data;
    columns.splice(target, 0, column);
    return reconcileTableAxis(data, { ...data, columns }, 'columns');
}
function moveItemTo(items, sourceId, targetId, position) {
    if (sourceId === targetId)
        return null;
    const sourceIndex = items.findIndex(item => item.id === sourceId);
    const targetIndex = items.findIndex(item => item.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0)
        return null;
    const adjustedTarget = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex;
    const insertIndex = position === 'before' ? adjustedTarget : adjustedTarget + 1;
    if (insertIndex === sourceIndex)
        return null;
    const next = items.slice();
    const [moved] = next.splice(sourceIndex, 1);
    if (!moved)
        return null;
    next.splice(insertIndex, 0, moved);
    return next;
}
/** Move a row immediately before or after `targetRowId` for drag reordering. */
export function moveTableRowTo(data, rowId, targetRowId, position = 'before') {
    const rows = moveItemTo(data.rows, rowId, targetRowId, position);
    return rows ? reconcileTableAxis(data, { ...data, rows }, 'rows') : data;
}
/** Move a column immediately before or after `targetColumnId` for drag reordering. */
export function moveTableColumnTo(data, columnId, targetColumnId, position = 'before') {
    const columns = moveItemTo(data.columns, columnId, targetColumnId, position);
    return columns ? reconcileTableAxis(data, { ...data, columns }, 'columns') : data;
}
export function clearTableRow(data, rowId) {
    const index = data.rows.findIndex(row => row.id === rowId);
    return clearTableRange(data, { rowStart: index, rowEnd: index, columnStart: 0, columnEnd: data.columns.length - 1 });
}
export function clearTableColumn(data, columnId) {
    const index = data.columns.findIndex(col => col.id === columnId);
    return clearTableRange(data, { rowStart: 0, rowEnd: data.rows.length - 1, columnStart: index, columnEnd: index });
}
export function setTableRowColor(data, rowId, color) {
    return {
        ...data,
        rows: data.rows.map(row => {
            if (row.id !== rowId)
                return row;
            const next = { ...row };
            if (color)
                next.backgroundColor = color;
            else
                delete next.backgroundColor;
            return next;
        }),
    };
}
export function setTableColumnColor(data, columnId, color) {
    return {
        ...data,
        columns: data.columns.map(column => {
            if (column.id !== columnId)
                return column;
            const next = { ...column };
            if (color)
                next.backgroundColor = color;
            else
                delete next.backgroundColor;
            return next;
        }),
    };
}
