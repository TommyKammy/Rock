import type { BooleanMarkKey, HighlightColor, InlineMark, InlineRun, MarkKey, TextColor } from './types.js';
export declare const MARK_KEYS: readonly MarkKey[];
/** Drop falsy marks and unknown keys, returning `undefined` for "plain". */
export declare function normalizeMark(mark: InlineMark | undefined): InlineMark | undefined;
export declare function markKey(mark: InlineMark | undefined): string;
export declare function marksEqual(a: InlineMark | undefined, b: InlineMark | undefined): boolean;
/** Validate and normalize runs from plain JSON. */
export declare function parseInlineRuns(value: unknown): InlineRun[];
/** Deep-clone runs, including nested mention/page metadata. */
export declare function cloneRuns(runs: readonly InlineRun[]): InlineRun[];
/** Merge adjacent runs with equal marks and drop empty runs. */
export declare function normalizeRuns(runs: readonly InlineRun[]): InlineRun[];
export declare function runsFromText(text: string, marks?: InlineMark): InlineRun[];
export declare function plainText(runs: readonly InlineRun[]): string;
export declare function runsLength(runs: readonly InlineRun[]): number;
export declare function sliceRuns(runs: readonly InlineRun[], start: number, end: number): InlineRun[];
/** Marks that apply to the character immediately before `offset`. */
export declare function marksAt(runs: readonly InlineRun[], offset: number): InlineMark | undefined;
/**
 * Range of the mention run that contains the character at `offset`.
 * Used to keep mention references atomic when deleting.
 */
export declare function mentionRangeAt(runs: readonly InlineRun[], offset: number): {
    start: number;
    end: number;
} | null;
/**
 * Range of the inline page reference run that contains the character at `offset`.
 * Used to keep page links atomic when deleting.
 */
export declare function pageRangeAt(runs: readonly InlineRun[], offset: number): {
    start: number;
    end: number;
} | null;
/** Range of any atomic inline reference (mention or page link) at `offset`. */
export declare function atomicRangeAt(runs: readonly InlineRun[], offset: number): {
    start: number;
    end: number;
} | null;
/**
 * Insert text at an offset. `marks` omitted inherits the mark before the caret;
 * pass `{}` for plain text.
 */
export declare function insertTextAt(runs: readonly InlineRun[], offset: number, text: string, marks?: InlineMark): InlineRun[];
export declare function deleteTextRange(runs: readonly InlineRun[], start: number, end: number): InlineRun[];
export interface MarkPatch {
    bold?: boolean;
    italic?: boolean;
    underline?: boolean;
    strike?: boolean;
    code?: boolean;
    color?: TextColor | null;
    highlight?: HighlightColor | null;
    link?: string | null;
}
export declare function applyMarkPatch(runs: readonly InlineRun[], start: number, end: number, patch: MarkPatch): InlineRun[];
/** Intersection of marks over a range; a key is set only when it covers everything. */
export declare function markStateInRange(runs: readonly InlineRun[], start: number, end: number): InlineMark;
export declare function toggleMarkInRange(runs: readonly InlineRun[], start: number, end: number, key: BooleanMarkKey): InlineRun[];
export declare function setHighlightInRange(runs: readonly InlineRun[], start: number, end: number, highlight: HighlightColor | null): InlineRun[];
export declare function setTextColorInRange(runs: readonly InlineRun[], start: number, end: number, color: TextColor | null): InlineRun[];
export declare function setLinkInRange(runs: readonly InlineRun[], start: number, end: number, link: string | null): InlineRun[];
export declare function runsToHtml(runs: readonly InlineRun[], escape: (text: string) => string): string;
