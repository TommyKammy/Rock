import { databaseCellDisplay, runsLength } from "../core/index.js";
import { renderInlineRuns } from './inline-dom.js';
import { selectionOffsets, setSelectionOffsets } from './dom.js';
import { applyFilesLabel, applyImageLabel, applyMultiLabel, applyPeopleLabel, applySelectLabel, btn, el, formatDatabaseNumber, iconBtn, isComputedColumn, readCellRuns, runsSignature, withText, } from './database-dom.js';
export function checkboxField(ctx, row, column, signal, surface) {
    const cell = row.cells[column.id];
    const disabled = ctx.readonly;
    const button = surface === 'grid'
        ? iconBtn('nb-db-check', 'check', column.name, { disabled })
        : btn('nb-db-check nb-db-detail-check', { icon: 'check', disabled });
    button.setAttribute('role', 'checkbox');
    button.setAttribute('aria-checked', String(Boolean(cell?.checked)));
    button.addEventListener('click', event => {
        if (surface === 'grid')
            event.preventDefault();
        const checked = button.getAttribute('aria-checked') !== 'true';
        button.setAttribute('aria-checked', String(checked));
        const previous = surface === 'detail' ? cell : cell?.text ? { text: cell.text } : {};
        ctx.commitCell(row.id, column.id, { ...previous, checked }, `db:${row.id}:${column.id}`);
    }, { signal });
    return button;
}
export function updateButton(ctx, button, column, cell, surface) {
    const value = cell?.text ?? '';
    if (surface === 'detail' && isComputedColumn(column)) {
        button.textContent = databaseCellDisplay(cell, column.type);
        return;
    }
    switch (column.type) {
        case 'formula': {
            button.textContent = databaseCellDisplay(cell, 'formula');
            const failed = /^#(?:SYNTAX|REF|CYCLE|TYPE|DIV0|LIMIT)$/.test(value);
            button.classList.toggle('nb-db-error', failed);
            button.title = failed ? ctx.t('Formula error ') + value : ctx.t('Edit formula');
            break;
        }
        case 'checkbox':
            button.setAttribute('aria-checked', String(Boolean(cell?.checked)));
            break;
        case 'select':
            applySelectLabel(ctx.t, button, value, column.options, column.name);
            break;
        case 'relation':
        case 'multi-select':
            applyMultiLabel(ctx.t, button, cell?.values ?? [], column.name);
            break;
        case 'files':
            applyFilesLabel(ctx.t, button, cell?.files ?? [], column.name);
            break;
        case 'people':
            applyPeopleLabel(ctx.t, button, cell?.people ?? [], column.name);
            break;
        case 'image':
            applyImageLabel(ctx.t, button, ctx.host.mediaUrl(value, 'image'), column.name);
            break;
    }
}
export function pickerField(ctx, row, column, signal, surface) {
    const detail = surface === 'detail';
    const name = column.type === 'image'
        ? detail ? 'nb-db-detail-image' : 'nb-db-select nb-db-image-cell'
        : column.type === 'select' ? 'nb-db-select' : 'nb-db-select nb-db-multi';
    const button = btn(name, { disabled: ctx.readonly });
    if (detail)
        button.classList.add('nb-db-detail-picker');
    updateButton(ctx, button, column, row.cells[column.id], surface);
    const open = () => {
        const { popovers } = ctx;
        if (isComputedColumn(column)) {
            const relation = detail ? column.relation : column.type === 'relation';
            void popovers.openComputed(column.id, button, relation ? row.id : undefined);
        }
        else if (column.type === 'select') {
            popovers.openSelectPopover(column.id, row.id, button);
        }
        else if (column.type === 'image') {
            popovers.openImagePopover(column.id, row.id, button);
        }
        else if (column.type === 'multi-select') {
            popovers.openMultiSelectPopover(column.id, row.id, button);
        }
        else if (column.type === 'files') {
            popovers.openFilesPopover(column.id, row.id, button);
        }
        else {
            popovers.openPeoplePopover(column.id, row.id, button);
        }
    };
    button.addEventListener('click', open, { signal });
    return { button, open };
}
export function valueField(ctx, row, column, signal, surface, activate) {
    const input = el('input', surface === 'grid' ? 'nb-db-input' : 'nb-db-detail-input');
    input.disabled = ctx.readonly;
    input.type = 'text';
    if (surface === 'grid')
        input.setAttribute('aria-label', column.name);
    const numeric = column.type === 'number';
    const current = () => ctx.currentCell(row.id, column.id);
    if (numeric) {
        input.inputMode = 'decimal';
        const format = () => {
            input.value = formatDatabaseNumber(current()?.text ?? '', column);
        };
        format();
        input.addEventListener('blur', format, { signal });
    }
    else {
        if (surface === 'grid')
            input.placeholder = 'YYYY-MM-DD';
        input.value = row.cells[column.id]?.text ?? '';
    }
    input.addEventListener('input', () => {
        const value = numeric ? input.value.replace(/[^0-9eE+.-]/gu, '') : input.value;
        ctx.commitCell(row.id, column.id, withText(current(), value), `db:${row.id}:${column.id}`);
    }, { signal });
    if (numeric || activate)
        input.addEventListener('focus', () => {
            activate?.(input);
            if (numeric) {
                input.value = current()?.text ?? '';
                input.select();
            }
        }, { signal });
    return input;
}
function renderTextCellContent(element, cell, resolvePage) {
    const runs = cell?.runs;
    element.dataset.runs = runsSignature(runs);
    if (runs && runs.length > 0) {
        renderInlineRuns(element, runs, resolvePage);
    }
    else {
        element.textContent = cell?.text ?? '';
    }
}
export function textField(ctx, row, column, signal, surface) {
    const detail = surface === 'detail';
    const rich = column.type === 'text';
    const field = el('div', detail ? 'nb-db-detail-input nb-db-detail-text' : 'nb-db-text');
    field.contentEditable = String(!ctx.readonly);
    field.spellcheck = false;
    field.setAttribute('role', 'textbox');
    field.setAttribute('aria-label', column.name);
    if (detail)
        field.setAttribute('aria-multiline', 'false');
    else
        field.dataset.placeholder = rich ? ctx.t('Empty') : 'https://…';
    field.dataset.richText = String(rich);
    const cell = row.cells[column.id];
    if (rich) {
        field.classList.add('nb-db-rich-text');
        renderTextCellContent(field, cell, ctx.host.resolvePage);
    }
    else {
        field.textContent = cell?.text ?? '';
    }
    if (ctx.readonly)
        return field;
    const { richText } = ctx;
    const commit = () => {
        const key = `db:${row.id}:${column.id}`;
        if (rich) {
            const runs = readCellRuns(field);
            field.dataset.runs = runsSignature(runs.some(run => run.marks) ? runs : undefined);
            ctx.commitTextRuns(row.id, column.id, runs, key);
        }
        else {
            const value = field.textContent.replace(/\r?\n/gu, ' ');
            ctx.commitCell(row.id, column.id, withText(ctx.currentCell(row.id, column.id), value), key);
        }
    };
    richText.attachCompositionHandlers(field, commit, signal, rich);
    field.addEventListener('input', event => {
        if (!richText.isComposing(field) && !event.isComposing)
            commit();
    }, { signal });
    if (rich)
        richText.attachRichTextHandlers(field, signal);
    field.addEventListener('paste', event => {
        event.preventDefault();
        if (detail)
            event.stopPropagation();
        const value = event.clipboardData?.getData('text/plain').replace(/\r?\n/gu, ' ');
        if (!value)
            return;
        if (rich)
            richText.pasteIntoRichText(field, value);
        else
            richText.pastePlainText(field, value);
    }, { signal });
    return field;
}
export function updateTextField(ctx, field, cell, surface) {
    if (ctx.richText.isComposing(field))
        return;
    const value = cell?.text ?? '';
    const rich = field.dataset.richText === 'true';
    // Grid chips can display a resolved title different from the stored text.
    const render = rich && (field.dataset.runs !== runsSignature(cell?.runs) ||
        (surface === 'detail' && field.textContent !== value));
    if (!render && ((rich && cell?.runs) || field.textContent === value))
        return;
    const selection = field.matches(':focus') ? selectionOffsets(field) : null;
    if (render)
        renderTextCellContent(field, cell, ctx.host.resolvePage);
    else
        field.textContent = value;
    if (selection) {
        const length = render && cell?.runs ? runsLength(cell.runs) : value.length;
        setSelectionOffsets(field, Math.min(selection.start, length), Math.min(selection.end, length));
    }
}
