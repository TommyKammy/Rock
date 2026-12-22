import { BOOLEAN_MARK_KEYS, isHighlightColor, isTextColor, marksEqual, normalizeRuns, safeHref, } from "../core/index.js";
import { isBlockElement, stripZeroWidth } from './dom.js';
export { domPointToRunsOffset, runsOffsetToDomPoint } from './dom.js';
// Clipboard HTML uses data-nb-* while live editor chips use data-*.
function chipAttribute(element, key) {
    return element.getAttribute('data-nb-' + key) ?? element.getAttribute('data-' + key);
}
export function marksFromElement(element, inherited) {
    const next = { ...inherited };
    const attr = element.getAttribute('data-mark');
    if (attr) {
        const tokens = new Set(attr.split(/\s+/u));
        for (const token of BOOLEAN_MARK_KEYS) {
            if (!tokens.has(token))
                continue;
            next[token] = true;
        }
    }
    const tag = element.tagName;
    if (tag === 'STRONG' || tag === 'B')
        next.bold = true;
    if (tag === 'EM' || tag === 'I')
        next.italic = true;
    if (tag === 'U')
        next.underline = true;
    if (tag === 'S' || tag === 'STRIKE' || tag === 'DEL') {
        next.strike = true;
    }
    if (tag === 'CODE')
        next.code = true;
    const pageId = chipAttribute(element, 'page-id');
    if (pageId) {
        const pageTitle = chipAttribute(element, 'page-title') ??
            element.textContent?.trim() ??
            'Untitled page';
        const pageIcon = chipAttribute(element, 'page-icon');
        next.page = {
            id: pageId,
            title: pageTitle || 'Untitled page',
            ...(pageIcon ? { icon: pageIcon } : {}),
        };
    }
    const href = element.getAttribute('data-link') ?? element.getAttribute('href');
    if (href && !pageId) {
        const safe = safeHref(href);
        if (safe)
            next.link = safe;
    }
    const mentionId = chipAttribute(element, 'mention-id');
    const mentionLabel = chipAttribute(element, 'mention-label');
    const mentionKind = chipAttribute(element, 'mention-kind');
    if (mentionId && mentionLabel) {
        next.mention = {
            id: mentionId,
            label: mentionLabel,
            ...(mentionKind ? { kind: mentionKind } : {}),
        };
    }
    const highlight = element.getAttribute('data-highlight') ??
        element.getAttribute('data-nb-highlight');
    if (isHighlightColor(highlight)) {
        next.highlight = highlight;
    }
    const color = element.getAttribute('data-text-color') ??
        element.getAttribute('data-nb-color');
    if (isTextColor(color)) {
        next.color = color;
    }
    return Object.keys(next).length ? next : undefined;
}
/**
 * Reconstruct runs from whatever the browser produced. Used for composition,
 * autocorrect, spellcheck replacements and other inputs we deliberately do not
 * intercept.
 */
export function readRunsFromDom(root) {
    const runs = [];
    let buffer = '';
    let bufferMarks;
    const flush = () => {
        if (!buffer)
            return;
        const clean = stripZeroWidth(buffer);
        if (clean) {
            runs.push(bufferMarks ? { text: clean, marks: bufferMarks } : { text: clean });
        }
        buffer = '';
    };
    const append = (text, marks) => {
        if (!text)
            return;
        if (bufferMarks !== marks && !marksEqual(bufferMarks, marks)) {
            flush();
            bufferMarks = marks;
        }
        buffer += text;
    };
    const walk = (node, marks) => {
        if (node.nodeType === Node.TEXT_NODE) {
            append(node.data, marks);
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE)
            return;
        const element = node;
        if (element.tagName === 'BR') {
            append('\n', marks);
            return;
        }
        const nextMarks = marksFromElement(element, marks);
        const cleanBuffer = stripZeroWidth(buffer);
        const lastChar = cleanBuffer
            ? cleanBuffer[cleanBuffer.length - 1]
            : runs[runs.length - 1]?.text.slice(-1);
        if (isBlockElement(element) && lastChar && lastChar !== '\n') {
            append('\n', undefined);
        }
        const modelText = element.getAttribute('data-model-text');
        if (modelText !== null && nextMarks?.page) {
            append(modelText, nextMarks);
            flush();
            return;
        }
        for (let child = element.firstChild; child; child = child.nextSibling) {
            walk(child, nextMarks);
        }
        const mentionId = chipAttribute(element, 'mention-id');
        const mentionLabel = chipAttribute(element, 'mention-label');
        const pageId = chipAttribute(element, 'page-id');
        // Distinct atomic reference elements stay separate even when metadata matches.
        if ((mentionId && mentionLabel) || pageId)
            flush();
    };
    for (let child = root.firstChild; child; child = child.nextSibling) {
        if (child.nodeName === 'BR' && child === root.lastChild)
            continue;
        walk(child, undefined);
    }
    flush();
    return normalizeRuns(runs);
}
/** Render runs into a contenteditable host using the editor's inline markup. */
export function renderInlineRuns(root, runs, resolvePage) {
    // Keep the native text node and caret when reconciling an ordinary single run.
    const only = root.firstChild;
    if (runs.length === 1 && !runs[0].marks && only instanceof HTMLSpanElement &&
        !only.nextSibling && !only.hasAttributes() && only.firstChild instanceof Text && !only.firstChild.nextSibling) {
        if (only.firstChild.data !== runs[0].text)
            only.firstChild.data = runs[0].text;
        return;
    }
    const fragment = document.createDocumentFragment();
    for (const run of runs) {
        const span = document.createElement('span');
        span.textContent = run.text;
        const marks = run.marks;
        if (marks) {
            const classes = [];
            const tokens = [];
            for (const key of BOOLEAN_MARK_KEYS) {
                if (marks[key]) {
                    classes.push('nb-m-' + key);
                    tokens.push(key);
                }
            }
            if (marks.link && !marks.page) {
                const safe = safeHref(marks.link);
                if (safe) {
                    classes.push('nb-m-link');
                    span.dataset.link = safe;
                    span.title = safe;
                }
            }
            if (marks.highlight)
                span.dataset.highlight = marks.highlight;
            if (marks.color)
                span.dataset.textColor = marks.color;
            if (marks.mention) {
                classes.push('nb-m-mention');
                span.dataset.mentionId = marks.mention.id;
                span.dataset.mentionLabel = marks.mention.label;
                if (marks.mention.kind)
                    span.dataset.mentionKind = marks.mention.kind;
                span.dataset.atomicLength = String(run.text.length);
                span.contentEditable = 'false';
            }
            if (marks.page) {
                classes.push('nb-m-page');
                span.dataset.pageId = marks.page.id;
                span.dataset.pageFallbackTitle = marks.page.title;
                if (marks.page.icon)
                    span.dataset.pageFallbackIcon = marks.page.icon;
                span.dataset.atomicLength = String(run.text.length);
                span.dataset.modelText = run.text;
                syncPageChip(span, resolvePage?.(marks.page.id));
                span.tabIndex = 0;
                span.setAttribute('role', 'link');
                span.contentEditable = 'false';
            }
            if (classes.length > 0)
                span.className = classes.join(' ');
            if (tokens.length > 0)
                span.dataset.mark = tokens.join(' ');
        }
        fragment.append(span);
    }
    root.replaceChildren(fragment);
}
/** Re-sync live title/icon metadata on all rendered `.nb-m-page` chips inside `container`. */
export function refreshInlinePageChips(container, resolvePage) {
    for (const chip of container.querySelectorAll('.nb-m-page')) {
        const pageId = chip.dataset.pageId;
        if (!pageId)
            continue;
        syncPageChip(chip, resolvePage?.(pageId));
    }
}
function syncPageChip(chip, info) {
    const displayTitle = (info?.title ?? chip.dataset.pageFallbackTitle ?? chip.dataset.modelText ?? '').trim() ||
        'Untitled page';
    const displayIcon = (info?.icon ?? chip.dataset.pageFallbackIcon ?? '').trim();
    chip.textContent = displayTitle;
    chip.dataset.pageTitle = displayTitle;
    if (displayIcon)
        chip.dataset.pageIcon = displayIcon;
    else
        delete chip.dataset.pageIcon;
    chip.title = displayTitle;
    chip.setAttribute('aria-label', `Open page: ${displayTitle}`);
}
