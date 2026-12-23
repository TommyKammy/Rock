import type { Block, Doc, EditorSelection, Point } from "../core/index.js";
export interface BlockRange {
    flat: Block[];
    start: Point;
    end: Point;
    startIndex: number;
    endIndex: number;
}
/** Resolve both endpoints once and return them in document order. */
export declare function blockRange(blocks: readonly Block[], { anchor, focus }: EditorSelection): BlockRange | null;
export declare function replaceBlockText(doc: Doc, blockId: string, runs: Block['text']): Doc;
/** Delete one continuous range, keeping unselected subtrees in document order. */
export declare function applyDeletion(doc: Doc, selection: EditorSelection): {
    doc: Doc;
    caret: Point | null;
};
/** Slice a selection into clipboard-ready blocks, keeping partial first/last runs. */
export declare function selectionBlocks(blocks: readonly Block[], selection: EditorSelection): Block[];
export declare function isCollapsed(selection: EditorSelection): boolean;
export declare function offsetInSelection(blockId: string, selection: EditorSelection): number;
export declare function selectionKey(selection: EditorSelection): string;
export declare function caretSelection(point: Point): EditorSelection;
export declare function visibleBlocks(blocks: readonly Block[], revealed: WeakSet<Block['props']>): Block[];
