import { atomicRangeAt, createBlock, insertBlockRelative, insertTextAt, matchBlockMarkdown, matchInlineMarkdown, plainText, runsLength, setBlockType, sliceRuns, } from "../core/index.js";
import { replaceBlockText } from './selection.js';
export function isSlashPosition(before, offset) {
    if (offset === 0)
        return true;
    const previous = before[offset - 1];
    return previous === ' ' || previous === '\n' || previous === '\t';
}
// Offsets are UTF-16 units. Honor tokens before falling back to a grapheme.
let graphemes;
export function deletionRange(block, offset, backward, type) {
    const index = backward ? offset - 1 : offset;
    if (index < 0 || index >= runsLength(block.text))
        return null;
    const atomic = atomicRangeAt(block.text, index);
    if (atomic)
        return { start: atomic.start, end: atomic.end, merge: true };
    const text = plainText(block.text);
    if (!type.startsWith('deleteContent')) {
        const part = backward ? text.slice(0, offset) : text.slice(offset);
        const match = type.startsWith('deleteWord')
            ? (backward ? /(?:[\p{L}\p{N}_]+|[^\p{L}\p{N}\s_]+)\s*$/u : /^\s*(?:[\p{L}\p{N}_]+|[^\p{L}\p{N}\s_]+)/u)
            : (backward ? /[^\n]+$/u : /^[^\n]+/u);
        const length = part.match(match)?.[0].length ?? 0;
        if (length) {
            const from = backward ? offset - length : offset;
            return { start: from, end: from + length, merge: false };
        }
    }
    const segment = (graphemes ??= new Intl.Segmenter()).segment(text).containing(index);
    return { start: segment.index, end: segment.index + segment.segment.length, merge: true };
}
/** Resolve a space-triggered Markdown shortcut without touching the mounted selection. */
export function markdownShortcut(doc, block, offset, before) {
    const blockMatch = offset === before.length && matchBlockMarkdown(before + ' ');
    if (blockMatch) {
        doc = setBlockType(doc, block.id, blockMatch.type, blockMatch.props);
        doc = replaceBlockText(doc, block.id, []);
        let blockId = block.id;
        if (blockMatch.type === 'divider') {
            const paragraph = createBlock('paragraph');
            doc = insertBlockRelative(doc, blockId, paragraph, 'after');
            blockId = paragraph.id;
        }
        return { doc, caret: { blockId, offset: 0 }, inline: false };
    }
    const inline = matchInlineMarkdown(before);
    if (!inline || inline.end !== offset)
        return null;
    const runs = [
        ...sliceRuns(block.text, 0, inline.start),
        { text: inline.text, marks: inline.marks },
        ...sliceRuns(block.text, inline.end, runsLength(block.text)),
    ];
    const at = inline.start + inline.text.length;
    return {
        doc: replaceBlockText(doc, block.id, insertTextAt(runs, at, ' ')),
        caret: { blockId: block.id, offset: at + 1 },
        inline: true,
    };
}
