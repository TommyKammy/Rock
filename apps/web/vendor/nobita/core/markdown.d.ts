import type { DatabaseResolver } from './types.js';
import type { Block, Doc, InlineRun } from './types.js';
/**
 * Parse the inline markdown subset Nobita understands. Unknown syntax is kept
 * literally. This is intentionally forgiving: pasted prose should never break.
 */
export declare function parseInlineMarkdown(text: string): InlineRun[];
export interface MarkdownParseResult {
    title?: string;
    blocks: Block[];
}
/** Convert markdown into Nobita blocks, including nested lists. */
export declare function markdownToBlocks(markdown: string, options?: {
    extractTitle?: boolean;
}): MarkdownParseResult;
export declare function blocksToMarkdown(doc: Doc, options?: {
    title?: boolean;
    resolveDatabase?: DatabaseResolver;
}): string;
/** Markdown for a slice of one block plus its neighbours, used by copy. */
export declare function inlineToMarkdown(runs: InlineRun[]): string;
export declare function blockToPlainText(block: Block): string;
export declare function blockRangeToMarkdown(block: Block, start: number, end: number): string;
