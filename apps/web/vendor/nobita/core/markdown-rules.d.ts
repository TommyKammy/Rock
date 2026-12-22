import type { BlockProps, BlockType, InlineMark } from './types.js';
export interface BlockMarkdownMatch {
    type: BlockType;
    props: BlockProps;
    /** Number of leading characters that form the shortcut. */
    remove: number;
}
/**
 * Recognize a block shortcut at the beginning of a line. Called after the user
 * types a space (or the third backtick of a fence).
 */
export declare function matchBlockMarkdown(text: string): BlockMarkdownMatch | null;
export interface InlineMarkdownMatch {
    /** Start of the opening delimiter in the block text. */
    start: number;
    /** End of the closing delimiter (exclusive). */
    end: number;
    /** Replacement plain text. */
    text: string;
    marks: InlineMark;
}
/**
 * Detect an inline shortcut that just closed at the caret, e.g. "**bold**".
 * The caller replaces `[start, end)` with `text` carrying `marks`.
 */
export declare function matchInlineMarkdown(text: string): InlineMarkdownMatch | null;
