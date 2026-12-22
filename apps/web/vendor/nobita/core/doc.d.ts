import type { Block, BlockLocation, BlockPosition, BlockProps, BlockType, Doc, HeadingLevel, InlineRun } from './types.js';
export declare function createBlock(type: BlockType, init?: {
    id?: string;
    text?: string | InlineRun[];
    props?: BlockProps;
    children?: Block[];
}): Block;
export declare function defaultProps(type: BlockType): BlockProps;
export declare function createDoc(init?: {
    id?: string;
    title?: string;
    icon?: string;
    blocks?: Block[];
}): Doc;
export declare function findBlock(blocks: readonly Block[], id: string): Block | null;
export declare function locateBlock(blocks: readonly Block[], id: string, parent?: Block | null, depth?: number): BlockLocation | null;
export declare function getBlockPath(blocks: readonly Block[], id: string): Block[];
export declare function walkBlocks(blocks: readonly Block[], visit: (block: Block, parent: Block | null, depth: number) => void, parent?: Block | null, depth?: number): void;
export declare function flattenBlocks(blocks: readonly Block[]): Block[];
export declare function countBlocks(blocks: readonly Block[]): number;
export declare function countWords(doc: Doc): number;
/** Immutable update of one block subtree; untouched branches keep identity. */
export declare function updateBlocks(blocks: readonly Block[], id: string, updater: (block: Block) => Block): Block[];
export declare function updateBlock(doc: Doc, id: string, updater: (block: Block) => Block): Doc;
export declare function updateBlockProps(doc: Doc, id: string, patch: Partial<BlockProps>): Doc;
export declare function setBlockText(doc: Doc, id: string, text: InlineRun[]): Doc;
export declare function insertBlocksAfter(doc: Doc, afterId: string | null, blocks: Block[]): Doc;
export declare function appendBlock(doc: Doc, parentId: string | null, block: Block): Doc;
export declare function removeBlock(doc: Doc, id: string): Doc;
export declare function removeBlockWithValue(doc: Doc, id: string): {
    doc: Doc;
    block: Block | null;
};
export declare function insertBlockRelative(doc: Doc, targetId: string, block: Block, position: BlockPosition): Doc;
/** Move a block (with its subtree) before/after/into a target. */
export declare function moveBlock(doc: Doc, id: string, targetId: string, position: BlockPosition): Doc;
/** Indent a block under its previous sibling. */
export declare function indentBlock(doc: Doc, id: string): Doc;
/** Dedent a block so it becomes the next sibling of its parent. */
export declare function dedentBlock(doc: Doc, id: string): Doc;
export interface SplitResult {
    doc: Doc;
    newBlock: Block;
    caretOffset: number;
}
export declare function splitBlock(doc: Doc, id: string, offset: number, newId?: string): SplitResult;
export interface MergeResult {
    doc: Doc;
    caretBlockId: string;
    caretOffset: number;
}
/** Merge a block into the end of its previous sibling. */
export declare function mergeBlockWithPrevious(doc: Doc, id: string): MergeResult | null;
/** Merge the next sibling into the end of a block. */
export declare function mergeBlockWithNext(doc: Doc, id: string): Doc | null;
export declare function duplicateBlockTree(block: Block): Block;
/** Selected blocks in document order, collapsing descendants under selected ancestors. */
export declare function selectedTopLevelBlocks(blocks: readonly Block[], ids: ReadonlySet<string>): Block[];
/** Remove a set of blocks (and their subtrees) and pick the nearest surviving focus block. */
export declare function removeBlocks(doc: Doc, ids: ReadonlySet<string>): {
    doc: Doc;
    focusBlockId: string;
};
/** Duplicate selected top-level blocks in document order right after the last selected block. */
export declare function duplicateBlocks(doc: Doc, ids: ReadonlySet<string>): {
    doc: Doc;
    duplicatedIds: string[];
};
/** Move selected top-level blocks (preserving document order) relative to a target block. */
export declare function moveBlocks(doc: Doc, ids: ReadonlySet<string>, targetId: string, position: BlockPosition): Doc;
/** Document-order previous block, skipping children. */
export declare function previousBlock(blocks: readonly Block[], id: string): Block | null;
/** Document-order next block (enters children first). */
export declare function nextBlock(blocks: readonly Block[], id: string): Block | null;
export declare function nextSibling(blocks: readonly Block[], id: string): Block | null;
export declare function previousSibling(blocks: readonly Block[], id: string): Block | null;
export declare function numberingFor(blocks: readonly Block[], index: number): number;
export declare function headingLevel(block: Block): HeadingLevel;
export declare function blockPlainText(block: Block): string;
