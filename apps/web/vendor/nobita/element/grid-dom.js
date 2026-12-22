// Shared by table and database views. Keep database-only UI out of the table chunk.
import { normalizeRuns, plainText } from "../core/index.js";
import { btn } from './button.js';
import { readRunsFromDom, renderInlineRuns } from './inline-dom.js';
export { el, selectionOffsets, setSelectionOffsets } from './dom.js';
export { btn };
export const TAG_TO_MARK = {
    strong: 'bold',
    em: 'italic',
    u: 'underline',
    s: 'strike',
    code: 'code',
};
/** Create an icon-only button with matching title and aria-label. */
export function iconBtn(className, iconName, label, options = {}) {
    return btn(className, {
        ...options,
        icon: iconName,
        title: options.title ?? label,
        ariaLabel: label,
    });
}
export const cellKey = (rowId, columnId) => `${rowId}\u0000${columnId}`;
export function isComposingKey(event, composingTargets, target) {
    return (event.isComposing ||
        event.keyCode === 229 ||
        Boolean(target && composingTargets.has(target)));
}
export function shortcutTag(event) {
    if (!(event.metaKey || event.ctrlKey))
        return null;
    const key = event.key.toLowerCase();
    if (key === 'b')
        return 'strong';
    if (key === 'i')
        return 'em';
    if (key === 'u')
        return 'u';
    if (key === 'e')
        return 'code';
    if (key === 's' && event.shiftKey)
        return 's';
    return null;
}
export function runsSignature(runs) {
    return JSON.stringify(runs ?? []);
}
export function readCellRuns(element) {
    return normalizeRuns(readRunsFromDom(element).map(run => ({
        ...run,
        text: run.text.replace(/\r?\n/gu, ' '),
        ...(run.marks ? { marks: { ...run.marks } } : {}),
    })));
}
export function isMultilineRichText(target) {
    return target.classList.contains('nb-db-page-text') || target.dataset.multiline === 'true';
}
export function readRichTextRuns(target) {
    return isMultilineRichText(target)
        ? normalizeRuns(readRunsFromDom(target))
        : readCellRuns(target);
}
export function renderRichTextRuns(target, runs, resolvePage) {
    if (isMultilineRichText(target)) {
        if (runs.length > 0)
            renderInlineRuns(target, runs, resolvePage);
        else
            target.replaceChildren();
        return;
    }
    if (runs.some(run => run.marks))
        renderInlineRuns(target, runs, resolvePage);
    else
        target.textContent = plainText(runs);
}
