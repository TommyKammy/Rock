import { databaseCellText, safeImageSrc, } from "../core/index.js";
import { el, selectionRange } from './dom.js';
import { domPointToRunsOffset } from './inline-dom.js';
export * from './grid-dom.js';
// Column IDs are opaque, including names inherited by ordinary objects.
export function copyCells(row) {
    return Object.assign(Object.create(null), row.cells);
}
export const COLUMN_TYPES = [
    { type: 'text', label: 'Text' },
    { type: 'number', label: 'Number' },
    { type: 'progress', label: 'Progress' },
    { type: 'select', label: 'Select' },
    { type: 'multi-select', label: 'Multi-select' },
    { type: 'date', label: 'Date' },
    { type: 'checkbox', label: 'Checkbox' },
    { type: 'url', label: 'URL' },
    { type: 'image', label: 'Image' },
    { type: 'files', label: 'Files' },
    { type: 'people', label: 'People' },
    { type: 'formula', label: 'Formula' }, { type: 'relation', label: 'Relation' },
];
export const TYPE_ICON = {
    text: 'text',
    number: 'hash',
    progress: 'progress',
    select: 'tag',
    'multi-select': 'tag',
    date: 'calendar',
    checkbox: 'checkboxSquare',
    url: 'link',
    image: 'image',
    files: 'file',
    people: 'user',
    formula: 'hash', relation: 'link',
};
export const FILTER_LABELS = {
    contains: 'contains',
    doesNotContain: 'does not contain',
    startsWith: 'starts with',
    endsWith: 'ends with',
    is: 'is',
    isNot: 'is not',
    isEmpty: 'is empty',
    isNotEmpty: 'is not empty',
    equal: 'equals',
    notEqual: 'does not equal',
    greaterThan: 'greater than',
    lessThan: 'less than',
    greaterThanOrEqual: 'greater than or equal',
    lessThanOrEqual: 'less than or equal',
    before: 'before',
    after: 'after',
    isChecked: 'is checked',
    isUnchecked: 'is not checked',
    isAnyOf: 'is any of',
    isNoneOf: 'is none of',
    containsAny: 'contains any of',
    containsAll: 'contains all of',
    doesNotContainAny: 'does not contain any of',
    doesNotContainAll: 'does not contain all of',
};
export const DATABASE_ROWS_MIME = 'application/x-nobita-database-rows';
export function isComputedColumn(column) {
    return column.type === 'formula' || column.type === 'relation';
}
/** Create a popover section title element. */
export function popTitle(text) {
    return el('div', 'nb-db-pop-title', text);
}
/** Populate a select element with option entries. */
export function selectEl(ariaLabel, options) {
    const select = document.createElement('select');
    select.setAttribute('aria-label', ariaLabel);
    for (const item of options) {
        const option = document.createElement('option');
        option.value = item.value;
        option.textContent = item.label;
        if (item.selected)
            option.selected = true;
        select.append(option);
    }
    return select;
}
export function filterOperators(type) {
    const empty = ['isEmpty', 'isNotEmpty'];
    if (type === 'checkbox')
        return ['isChecked', 'isUnchecked', 'is', 'isNot'];
    if (type === 'number' || type === 'progress' || type === 'formula') {
        return [
            'equal',
            'notEqual',
            'greaterThan',
            'lessThan',
            'greaterThanOrEqual',
            'lessThanOrEqual',
            ...(type === 'formula' ? ['contains', 'is', 'isNot'] : []),
            ...empty,
        ];
    }
    if (type === 'date')
        return ['before', 'after', 'is', 'isNot', ...empty];
    if (type === 'select')
        return ['is', 'isNot', 'isAnyOf', 'isNoneOf', ...empty];
    if (type === 'multi-select') {
        return ['containsAny', 'containsAll', 'doesNotContainAny', 'doesNotContainAll', ...empty];
    }
    if (type === 'image')
        return ['contains', 'doesNotContain', 'is', 'isNot', ...empty];
    if (type === 'files' || type === 'people')
        return empty;
    return ['contains', 'doesNotContain', 'startsWith', 'endsWith', 'is', 'isNot', ...empty];
}
export function defaultFilterOperator(type) {
    return filterOperators(type)[0] ?? 'is';
}
const NUMBER_FORMATTERS = new Map();
function getNumberFormatter(format, decimals, currency) {
    const normalizedFormat = format === 'percent' || format === 'currency' ? format : 'decimal';
    const key = `${normalizedFormat}|${decimals ?? ''}|${normalizedFormat === 'currency' ? currency : ''}`;
    let formatter = NUMBER_FORMATTERS.get(key);
    if (formatter)
        return formatter;
    const fraction = decimals === undefined
        ? {}
        : { minimumFractionDigits: decimals, maximumFractionDigits: decimals };
    if (normalizedFormat === 'percent') {
        formatter = new Intl.NumberFormat(undefined, {
            style: 'percent',
            useGrouping: false,
            ...fraction,
        });
    }
    else if (normalizedFormat === 'currency') {
        formatter = new Intl.NumberFormat(undefined, {
            style: 'currency',
            currency,
            ...fraction,
        });
    }
    else {
        formatter = new Intl.NumberFormat(undefined, {
            style: 'decimal',
            useGrouping: false,
            ...(decimals === undefined ? { maximumFractionDigits: 0 } : fraction),
        });
    }
    NUMBER_FORMATTERS.set(key, formatter);
    return formatter;
}
export function formatDatabaseNumber(value, column) {
    if (!value)
        return '';
    const number = Number.parseFloat(value);
    if (!Number.isFinite(number))
        return value;
    const decimalValue = typeof column.data?.decimal === 'number' ? column.data.decimal : undefined;
    const decimals = decimalValue === undefined
        ? undefined
        : Math.max(0, Math.min(6, Math.round(decimalValue)));
    const format = typeof column.data?.format === 'string' ? column.data.format : 'number';
    const currency = format === 'currency'
        ? typeof column.data?.currency === 'string'
            ? column.data.currency
            : 'USD'
        : '';
    try {
        return getNumberFormatter(format, decimals, currency).format(number);
    }
    catch {
        return number.toFixed(decimals ?? 0);
    }
}
export function detailFieldSchema(column) {
    return `${column.type}\u0000${(column.options ?? []).join('\u0001')}`;
}
export function titleTextEditable(column) {
    return Boolean(column && ['text', 'number', 'date', 'url'].includes(column.type));
}
/** Merge a reordered visible sequence into a saved order without dropping hidden entries. */
export function mergeOrder(saved, visible) {
    const visibleSet = new Set(visible);
    const order = [];
    let visibleIndex = 0;
    for (const id of saved) {
        if (visibleSet.has(id)) {
            const next = visible[visibleIndex];
            if (next !== undefined) {
                order.push(next);
                visibleIndex += 1;
            }
        }
        else if (!order.includes(id)) {
            order.push(id);
        }
    }
    while (visibleIndex < visible.length) {
        const next = visible[visibleIndex];
        if (next !== undefined)
            order.push(next);
        visibleIndex += 1;
    }
    return order;
}
/** Materialize saved group settings in visible order, keeping omitted groups. */
export function seedGroupSettings(saved, visibleKeys) {
    const keys = [...visibleKeys];
    for (const setting of saved) {
        if (!keys.includes(setting.key))
            keys.push(setting.key);
    }
    const byKey = new Map(saved.map(setting => [setting.key, setting]));
    return keys.map(key => {
        const setting = byKey.get(key);
        return setting
            ? {
                ...setting,
                ...(setting.manuallyCardSort
                    ? { manuallyCardSort: [...setting.manuallyCardSort] }
                    : {}),
            }
            : { key };
    });
}
export function caretAtBoundary(element, side) {
    const range = selectionRange(element.getRootNode());
    if (!range?.collapsed || !element.contains(range.startContainer))
        return false;
    const offset = domPointToRunsOffset(element, range.startContainer, range.startOffset);
    if (side === 'start')
        return offset === 0;
    return offset >= domPointToRunsOffset(element, element, element.childNodes.length);
}
export function withText(cell, value) {
    const next = { ...(cell ?? {}) };
    if (value)
        next.text = value;
    else
        delete next.text;
    delete next.runs;
    return next;
}
export function applySelectLabel(t, button, value, options = [], columnName) {
    button.replaceChildren();
    if (columnName) {
        button.setAttribute('aria-label', value ? `${columnName}: ${value}` : columnName);
    }
    if (!value) {
        button.classList.add('is-empty');
        button.append(el('span', undefined, t('Select…')));
        return;
    }
    button.classList.remove('is-empty');
    const dot = el('span', 'nb-db-dot');
    const palette = ['#3b82f6', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#06b6d4'];
    const optionIndex = options.indexOf(value);
    let hash = 2166136261;
    for (const char of value) {
        hash ^= char.charCodeAt(0);
        hash = Math.imul(hash, 16777619);
    }
    const index = optionIndex >= 0 ? optionIndex : Math.abs(hash);
    dot.style.background = palette[index % palette.length] ?? '#3b82f6';
    button.append(dot, el('span', undefined, value));
}
export function applyMultiLabel(t, button, values, columnName) {
    button.replaceChildren();
    if (columnName) {
        button.setAttribute('aria-label', values.length > 0 ? `${columnName}: ${values.join(', ')}` : columnName);
    }
    button.classList.toggle('is-empty', values.length === 0);
    if (values.length === 0) {
        button.append(el('span', undefined, t('Select…')));
        return;
    }
    for (const value of values.slice(0, 3)) {
        button.append(el('span', 'nb-db-chip', value));
    }
    if (values.length > 3) {
        button.append(el('span', 'nb-db-chip', `+${values.length - 3}`));
    }
}
export function parseProgressValue(value) {
    if (!value)
        return null;
    let trimmed = value.trim();
    if (trimmed.endsWith('%'))
        trimmed = trimmed.slice(0, -1).trim();
    if (!trimmed)
        return null;
    const n = Number(trimmed);
    if (!Number.isFinite(n))
        return null;
    return Math.max(0, Math.min(100, Math.round(n)));
}
export function applyProgressState(control, rawValue, columnName) {
    const val = parseProgressValue(rawValue);
    control.setAttribute('aria-label', columnName);
    control.setAttribute('aria-valuemin', '0');
    control.setAttribute('aria-valuemax', '100');
    const fill = control.querySelector('.nb-db-progress-fill');
    const label = control.querySelector('.nb-db-progress-label');
    if (val === null) {
        control.removeAttribute('aria-valuenow');
        control.setAttribute('aria-valuetext', 'Empty');
        control.dataset.value = '';
        control.classList.add('is-empty');
        if (fill)
            fill.style.width = '0%';
        if (label)
            label.textContent = '';
        return;
    }
    control.setAttribute('aria-valuenow', String(val));
    control.setAttribute('aria-valuetext', `${val}%`);
    control.dataset.value = String(val);
    control.classList.remove('is-empty');
    if (fill)
        fill.style.width = `${val}%`;
    if (label)
        label.textContent = `${val}%`;
}
export function applyImageLabel(t, button, src, columnName) {
    button.replaceChildren();
    button.classList.toggle('is-empty', !src);
    if (columnName) {
        button.setAttribute('aria-label', src ? t('{name}: image', columnName) : columnName);
    }
    if (src) {
        const img = el('img', 'nb-db-thumb');
        img.src = src;
        img.alt = '';
        img.loading = 'lazy';
        img.draggable = false;
        button.append(img);
        return;
    }
    button.append(el('span', 'nb-db-image-empty', t('Add image…')));
}
export function applyFilesLabel(t, button, files, columnName) {
    button.replaceChildren();
    button.classList.toggle('is-empty', files.length === 0);
    const summary = files.length === 0
        ? ''
        : files.length === 1
            ? files[0].name
            : t('{count} files', files.length);
    if (columnName) {
        button.setAttribute('aria-label', summary ? `${columnName}: ${summary}` : columnName);
    }
    button.append(el('span', undefined, summary || t('Add file…')));
}
export function applyPeopleLabel(t, button, people, columnName) {
    button.replaceChildren();
    button.classList.toggle('is-empty', people.length === 0);
    const summary = people.map(person => person.label).join(', ');
    if (columnName) {
        button.setAttribute('aria-label', summary ? `${columnName}: ${summary}` : columnName);
    }
    button.append(el('span', undefined, summary || t('Add people…')));
}
export function convertCell(cell, sourceType, targetType) {
    if (['files', 'people', 'formula', 'relation'].includes(targetType))
        return null;
    const value = databaseCellText(cell, sourceType);
    if (targetType === 'checkbox') {
        return { checked: /^(true|1|yes|✓)$/iu.test(value.trim()) };
    }
    if (targetType === 'multi-select') {
        const values = value
            .split(/[,;]/u)
            .map(item => item.trim())
            .filter(Boolean);
        return values.length > 0 ? { values } : {};
    }
    if (targetType === 'progress') {
        const n = parseProgressValue(value);
        return n === null ? {} : { text: String(n) };
    }
    if (targetType === 'image') {
        const src = safeImageSrc(value);
        return src ? { text: src } : {};
    }
    return value ? { text: value } : {};
}
export function cellForGroupValue(column, cell, groupKey) {
    const next = { ...(cell ?? {}) };
    if (column.type === 'checkbox') {
        if (groupKey === 'true')
            next.checked = true;
        else
            delete next.checked;
        return next;
    }
    if (column.type === 'multi-select') {
        if (groupKey)
            next.values = [groupKey];
        else
            delete next.values;
        return next;
    }
    delete next.runs;
    if (column.type === 'progress') {
        const n = parseProgressValue(groupKey);
        if (n !== null)
            next.text = String(n);
        else
            delete next.text;
        return next;
    }
    if (groupKey)
        next.text = groupKey;
    else
        delete next.text;
    return next;
}
export function defaultFilterForColumn(column) {
    if (column.type === 'checkbox')
        return { columnId: column.id, operator: 'isChecked' };
    if (column.type === 'select') {
        return { columnId: column.id, operator: 'is', value: column.options?.[0] ?? '' };
    }
    if (column.type === 'multi-select') {
        return {
            columnId: column.id,
            operator: 'containsAny',
            value: column.options?.[0] ?? '',
        };
    }
    if (column.type === 'number' || column.type === 'progress' || column.type === 'formula') {
        return { columnId: column.id, operator: 'equal', value: '' };
    }
    if (column.type === 'image')
        return { columnId: column.id, operator: 'isNotEmpty' };
    if (column.type === 'date')
        return { columnId: column.id, operator: 'is', value: '' };
    return { columnId: column.id, operator: 'contains', value: '' };
}
export function removeFilterColumn(group, columnId) {
    const conditions = [];
    for (const item of group.conditions) {
        if (item.type === 'group') {
            const next = removeFilterColumn(item, columnId);
            if (next.conditions.length > 0)
                conditions.push(next);
        }
        else if (item.columnId !== columnId) {
            conditions.push(item);
        }
    }
    return { ...group, conditions };
}
export function removeColumnFromView(view, columnId) {
    const filters = view.filters.filter(filter => filter.columnId !== columnId);
    const filter = view.filter ? removeFilterColumn(view.filter, columnId) : undefined;
    const groupBy = view.groupBy && view.groupBy !== columnId ? view.groupBy : undefined;
    const groupRemoved = view.groupBy === columnId;
    const sorts = (view.sorts ?? (view.sort ? [view.sort] : [])).filter(sort => sort.columnId !== columnId);
    const sort = view.sort && view.sort.columnId !== columnId ? view.sort : undefined;
    const hiddenColumns = (view.hiddenColumns ?? []).filter(id => id !== columnId);
    const stats = { ...(view.stats ?? {}) };
    delete stats[columnId];
    const columns = view.columns?.filter(column => column.id !== columnId);
    const header = view.header
        ? {
            ...(view.header.titleColumnId === columnId
                ? {}
                : { titleColumnId: view.header.titleColumnId }),
            ...(view.header.iconColumnId === columnId
                ? {}
                : { iconColumnId: view.header.iconColumnId }),
        }
        : undefined;
    const { coverColumnId: existingCover, ...baseView } = view;
    return {
        ...baseView,
        filters,
        ...(filter ? { filter } : {}),
        ...(groupBy ? { groupBy } : groupRemoved ? { groupProperties: [] } : {}),
        ...(groupRemoved ? { hideEmptyGroups: false } : {}),
        ...(sorts.length > 0 ? { sorts } : {}),
        ...(sort ? { sort } : {}),
        ...(columns ? { columns } : {}),
        ...(hiddenColumns.length > 0 ? { hiddenColumns } : {}),
        ...(Object.keys(stats).length > 0 ? { stats } : {}),
        ...(header && Object.keys(header).length > 0 ? { header } : {}),
        ...(existingCover && existingCover !== columnId ? { coverColumnId: existingCover } : {}),
    };
}
export function pruneRowIdsFromViews(views, deletedIds) {
    if (deletedIds.size === 0)
        return [...views];
    let anyChanged = false;
    const nextViews = views.map(view => {
        if (!view.groupProperties?.length)
            return view;
        let viewChanged = false;
        const groupProperties = view.groupProperties.map(group => {
            if (!group.manuallyCardSort?.length)
                return group;
            const nextSort = group.manuallyCardSort.filter(id => !deletedIds.has(id));
            if (nextSort.length === group.manuallyCardSort.length)
                return group;
            viewChanged = true;
            const { manuallyCardSort: _removed, ...rest } = group;
            return nextSort.length > 0 ? { ...rest, manuallyCardSort: nextSort } : rest;
        });
        if (!viewChanged)
            return view;
        anyChanged = true;
        return { ...view, groupProperties };
    });
    return anyChanged ? nextViews : [...views];
}
