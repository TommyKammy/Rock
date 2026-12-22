import { marksFromElement } from './inline-dom.js';
import { blocksToHtml, DatabaseEvalContext, blocksToPlainText, createBlock, createTableColumn, createTableRow, hasRichMarks, isHighlightColor, isTextColor, markdownToBlocks, normalizeRuns, parseDoc, plainText, TEXT_COLOR_RGB_REFERENCES, } from "../core/index.js";
const BLOCK_TAGS = new Set([
    'ADDRESS',
    'ARTICLE',
    'ASIDE',
    'BLOCKQUOTE',
    'DIV',
    'DL',
    'FIELDSET',
    'FIGCAPTION',
    'FIGURE',
    'FOOTER',
    'FORM',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'HEADER',
    'HR',
    'LI',
    'MAIN',
    'NAV',
    'OL',
    'P',
    'PRE',
    'SECTION',
    'TABLE',
    'UL',
]);
const isElement = (node) => node.nodeType === Node.ELEMENT_NODE;
function tag(element) {
    return element.tagName.toUpperCase();
}
function parseCssColor(value) {
    const input = value.trim().toLowerCase();
    if (input.startsWith('#')) {
        let hex = input.slice(1);
        if (!/^(?:[a-f0-9]{3,4}|[a-f0-9]{6}(?:[a-f0-9]{2})?)$/u.test(hex))
            return null;
        if (hex.length < 5)
            hex = hex.replace(/./gu, c => c + c);
        const color = parseInt(hex.slice(0, 6), 16);
        return [color >> 16, (color >> 8) & 255, color & 255];
    }
    const match = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)(?:\s*[,/]\s*([\d.]+))?\s*\)$/u.exec(input);
    if (!match)
        return null;
    if (match[4] !== undefined && Number(match[4]) < 1)
        return null;
    const r = Number(match[1]);
    const g = Number(match[2]);
    const b = Number(match[3]);
    return [r, g, b].every(Number.isFinite) ? [r, g, b] : null;
}
function nearestTextColor(rgb) {
    let best;
    for (const reference of TEXT_COLOR_RGB_REFERENCES) {
        const distance = Math.hypot(rgb[0] - reference.rgb[0], rgb[1] - reference.rgb[1], rgb[2] - reference.rgb[2]);
        if (!best || distance < best.distance) {
            best = { color: reference.color, distance };
        }
    }
    return best && best.distance <= 100 ? best.color : undefined;
}
function cssColorToTextColor(value) {
    const input = value.trim().toLowerCase();
    if (input === 'gray')
        return 'grey';
    if (isTextColor(input))
        return input;
    const name = /--(?:affine-text-highlight-foreground|nb-fg)-([a-z]+)/u.exec(input)?.[1];
    if (isTextColor(name))
        return name;
    const rgb = parseCssColor(input);
    return rgb ? nearestTextColor(rgb) : undefined;
}
function styleColor(element) {
    const style = element.getAttribute('style');
    if (!style)
        return undefined;
    const match = /(?:^|;)\s*color\s*:\s*([^;]+)/iu.exec(style);
    return match?.[1]?.trim();
}
function textColorForElement(element) {
    if (tag(element) !== 'MARK') {
        const data = element.getAttribute('data-color');
        if (isTextColor(data))
            return data;
    }
    const style = styleColor(element);
    return style ? cssColorToTextColor(style) : undefined;
}
function highlightForElement(element) {
    if (tag(element) === 'MARK') {
        const style = element.getAttribute('style') ?? '';
        if (/background-color\s*:\s*transparent/iu.test(style))
            return undefined;
        const color = element.getAttribute('data-color');
        return isHighlightColor(color) ? color : 'yellow';
    }
    return undefined;
}
function marksForElement(element, inherited) {
    const next = marksFromElement(element, inherited) ?? {};
    const color = textColorForElement(element);
    if (color)
        next.color = color;
    const highlight = highlightForElement(element);
    if (highlight)
        next.highlight = highlight;
    return Object.keys(next).length > 0 ? next : undefined;
}
function pushRun(runs, text, marks) {
    if (!text)
        return;
    runs.push(marks ? { text, marks: { ...marks } } : { text });
}
function inlineRuns(root, preserveWhitespace = false, onImage) {
    const runs = [];
    const visit = (node, marks) => {
        if (node.nodeType === Node.TEXT_NODE) {
            const value = node.data.replace(/\u200B|\uFEFF/gu, '');
            pushRun(runs, value, marks);
            return;
        }
        if (!isElement(node))
            return;
        const name = tag(node);
        if (name === 'UL' || name === 'OL')
            return;
        if (name === 'BR') {
            pushRun(runs, '\n', marks);
            return;
        }
        if (name === 'INPUT' || name === 'BUTTON' || name === 'SCRIPT' || name === 'STYLE')
            return;
        if (name === 'IMG') {
            if (onImage && node.getAttribute('src'))
                onImage(node, cleanRuns(runs.splice(0)));
            else
                pushRun(runs, node.getAttribute('alt') ?? '', marks);
            return;
        }
        const next = marksForElement(node, marks);
        for (const child of Array.from(node.childNodes))
            visit(child, next);
    };
    for (const child of Array.from(root.childNodes))
        visit(child, undefined);
    return preserveWhitespace ? normalizeRuns(runs) : cleanRuns(runs);
}
function cleanRuns(runs) {
    const collapsed = runs.map(run => ({
        text: run.text.replace(/[^\S\n]+/gu, ' '),
        ...(run.marks ? { marks: run.marks } : {}),
    }));
    const normalized = normalizeRuns(collapsed);
    if (normalized.length === 0)
        return [];
    const first = normalized[0];
    if (first) {
        first.text = first.text.replace(/^ +/u, '');
        if (!first.text)
            normalized.shift();
    }
    const last = normalized[normalized.length - 1];
    if (last) {
        last.text = last.text.replace(/ +$/u, '');
        if (!last.text)
            normalized.pop();
    }
    return normalizeRuns(normalized);
}
function childElements(element) {
    return Array.from(element.children);
}
function convertList(list, out, media) {
    const ordered = tag(list) === 'OL';
    for (const item of childElements(list)) {
        if (tag(item) !== 'LI')
            continue;
        const checkbox = item.querySelector(':scope > input[type="checkbox"]');
        const isTask = checkbox !== null;
        const text = inlineRuns(item);
        const block = createBlock(isTask ? 'todo' : ordered ? 'numbered' : 'bulleted', {
            text,
            props: isTask ? { checked: Boolean(checkbox?.checked) } : {},
        });
        if (media && item.querySelector('img')) {
            convertChildren(item, block.children, media);
            block.text = block.children[0]?.type === 'paragraph' ? block.children.shift().text : [];
        }
        else {
            for (const nested of childElements(item)) {
                if (tag(nested) === 'UL' || tag(nested) === 'OL') {
                    convertList(nested, block.children, media);
                }
            }
        }
        out.push(block);
    }
}
function languageOf(pre) {
    const code = pre.querySelector('code');
    const className = `${pre.className} ${code?.className ?? ''}`;
    const match = /(?:language-|lang-)([\w+#-]+)/u.exec(className);
    return match?.[1] ?? 'text';
}
function tableToSimpleTable(table) {
    const elements = Array.from(table.rows).slice(0, 1000);
    const rows = elements.map(() => createTableRow());
    const columns = [];
    const occupiedUntil = [];
    for (const [r, element] of elements.entries()) {
        let c = 0;
        for (const td of element.cells) {
            while ((occupiedUntil[c] ?? 0) > r)
                c++;
            if (c >= 100)
                break;
            const group = element.parentElement;
            const remaining = Math.min(rows.length - r, (group.rows?.length ?? elements.length) - element.sectionRowIndex);
            const height = Math.max(1, Math.min(td.rowSpan || remaining, remaining));
            let width = Math.min(td.colSpan, 100 - c);
            for (let i = 1; i < width; i++) {
                if ((occupiedUntil[c + i] ?? 0) > r) {
                    width = i;
                    break;
                }
            }
            while (columns.length < c + width)
                columns.push(createTableColumn());
            const runs = inlineRuns(td, true);
            const text = plainText(runs);
            if (text || width > 1 || height > 1) {
                rows[r].cells[columns[c].id] = {
                    text, ...(hasRichMarks(runs) ? { runs } : {}),
                    ...(width > 1 ? { colspan: width } : {}), ...(height > 1 ? { rowspan: height } : {}),
                };
            }
            for (let i = 0; i < width; i++)
                occupiedUntil[c + i] = r + height;
            c += width;
        }
    }
    return columns.length ? { columns, rows } : null;
}
function appendInline(root, out, media, level) {
    const append = (text) => {
        if (!text.length)
            return;
        out.push(createBlock(level ? 'heading' : 'paragraph', { text, ...(level && { props: { level } }) }));
    };
    append(inlineRuns(root, false, media ? (image, before) => {
        append(before);
        convertElement(image, out, media);
    } : undefined));
}
function convertElement(element, out, media) {
    const name = tag(element);
    switch (name) {
        case 'H1':
        case 'H2':
        case 'H3':
        case 'H4':
        case 'H5':
        case 'H6': {
            const level = Math.min(6, Number(name.slice(1)));
            appendInline(element, out, media, level);
            return;
        }
        case 'UL':
        case 'OL':
            convertList(element, out, media);
            return;
        case 'BLOCKQUOTE': {
            if (media && element.querySelector('img')) {
                const children = [];
                convertChildren(element, children, media);
                if (children.length)
                    out.push(createBlock('quote', { children }));
                return;
            }
            const runs = inlineRuns(element);
            const block = createBlock('quote', { text: runs });
            for (const child of childElements(element)) {
                if (!BLOCK_TAGS.has(tag(child)))
                    continue;
                if (tag(child) === 'P')
                    continue;
                convertElement(child, block.children, media);
            }
            if (block.text.length > 0 || block.children.length > 0)
                out.push(block);
            return;
        }
        case 'PRE': {
            const text = element.textContent?.replace(/\u200B/gu, '') ?? '';
            out.push(createBlock('code', { text: text.replace(/\n$/u, ''), props: { language: languageOf(element) } }));
            return;
        }
        case 'HR':
            out.push(createBlock('divider'));
            return;
        case 'IMG': {
            const src = element.getAttribute('src');
            const alt = element.getAttribute('alt');
            if (src && media)
                out.push(createBlock('image', { props: { src, ...(alt && { alt }) } }));
            else if (alt)
                out.push(createBlock('paragraph', { text: alt }));
            return;
        }
        case 'TABLE': {
            const tableData = element instanceof HTMLTableElement ? tableToSimpleTable(element) : null;
            if (tableData) {
                out.push(createBlock('table', { props: { table: tableData } }));
                // Table cells hold inline runs. Keep their images beside their table.
                if (media)
                    for (const image of element.querySelectorAll('img'))
                        convertElement(image, out, media);
                return;
            }
            for (const row of element.querySelectorAll('tr')) {
                const cells = Array.from(row.querySelectorAll('th,td'))
                    .map(cell => (cell.textContent ?? '').trim())
                    .filter(Boolean);
                if (cells.length > 0) {
                    out.push(createBlock('paragraph', { text: cells.join('  ·  ') }));
                }
            }
            return;
        }
        case 'DIV':
        case 'SECTION':
        case 'ARTICLE':
        case 'MAIN':
        case 'HEADER':
        case 'FOOTER':
        case 'ASIDE':
        case 'FIGURE':
        case 'FIGCAPTION':
        case 'FORM':
        case 'FIELDSET':
        case 'ADDRESS':
        case 'DL':
        case 'NAV': {
            if (media && element.querySelector('img')) {
                convertChildren(element, out, media);
                return;
            }
            const hasBlocks = childElements(element).some(child => BLOCK_TAGS.has(tag(child)));
            if (hasBlocks) {
                for (const child of Array.from(element.childNodes)) {
                    if (isElement(child) && BLOCK_TAGS.has(tag(child)))
                        convertElement(child, out, media);
                    else {
                        const runs = inlineRuns(child);
                        if (runs.length > 0)
                            out.push(createBlock('paragraph', { text: runs }));
                    }
                }
            }
            else {
                appendInline(element, out, media);
            }
            return;
        }
        default: {
            appendInline(element, out, media);
        }
    }
}
export function htmlToBlocks(html, includeImages = false) {
    if (!html.trim())
        return [];
    const out = [];
    // A template keeps external resources inert even when no media policy is set.
    const template = document.createElement('template');
    template.innerHTML = html;
    convertChildren(template.content, out, includeImages);
    return out;
}
function convertChildren(root, out, media) {
    const fragment = root.ownerDocument.createDocumentFragment();
    const flushInline = () => {
        if (!fragment.firstChild)
            return;
        appendInline(fragment, out, media);
        fragment.replaceChildren();
    };
    for (const child of Array.from(root.childNodes)) {
        if (isElement(child) && (BLOCK_TAGS.has(tag(child)) || (media && tag(child) === 'IMG'))) {
            flushInline();
            convertElement(child, out, media);
        }
        else if (child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim() === '') {
            continue;
        }
        else {
            fragment.append(child);
        }
    }
    flushInline();
}
const MARKDOWN_HINT = /^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>\s|```|!\[[^\]]*\]\(|\|)/mu;
export function plainTextToBlocks(text) {
    const normalized = text.replace(/\r\n?/gu, '\n');
    if (!normalized.trim())
        return [];
    if (MARKDOWN_HINT.test(normalized)) {
        const parsed = markdownToBlocks(normalized);
        if (parsed.blocks.length > 0)
            return parsed.blocks;
    }
    const blocks = [];
    for (const line of normalized.split('\n')) {
        if (!line.trim())
            continue;
        blocks.push(createBlock('paragraph', { text: line }));
    }
    return blocks;
}
export function readClipboardPayload(event, mediaPolicy = false) {
    const data = event.clipboardData;
    if (!data)
        return null;
    const custom = data.getData('application/x-nobita+json');
    if (custom) {
        try {
            const value = JSON.parse(custom);
            const parsed = parseDoc({ blocks: Array.isArray(value.blocks) ? value.blocks : [] });
            if (parsed.blocks.length > 0)
                return { blocks: parsed.blocks, inline: false };
        }
        catch {
            // fall through to richer standard formats
        }
    }
    const html = data.getData('text/html');
    if (html) {
        const blocks = htmlToBlocks(html, mediaPolicy);
        if (blocks.length > 0)
            return { blocks, inline: false };
    }
    const text = data.getData('text/plain');
    if (text) {
        const normalized = text.replace(/\r\n?/gu, '\n');
        if (!normalized.includes('\n') && normalized.length < 2000 && !(mediaPolicy && /^!\[/u.test(normalized))) {
            return { blocks: [createBlock('paragraph', { text: normalized })], inline: true };
        }
        return {
            blocks: plainTextToBlocks(normalized),
            inline: false,
            markdown: normalized,
        };
    }
    return null;
}
export function serializeBlocksForClipboard(blocks, resolve, jsonBlocks = blocks) {
    const context = new DatabaseEvalContext(resolve);
    return {
        html: blocksToHtml(blocks, context),
        text: blocksToPlainText(blocks, 0, context),
        json: JSON.stringify({ version: 1, blocks: jsonBlocks }),
    };
}
