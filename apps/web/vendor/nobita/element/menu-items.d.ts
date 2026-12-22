import type { Translate } from './dictionary.js';
import type { Block, BlockProps, BlockType, Doc, EditorSelection, Point, TextAlign } from "../core/index.js";
import type { MenuItem } from './menu.js';
export interface SlashMenuContext {
    t: Translate;
    convert(type: BlockType, props?: Partial<BlockProps>): void;
    insertText(text: string): void;
    alignBlock(align: TextAlign): void;
    moveBlock(position: 'before' | 'after'): void;
    copyBlock(): void;
    linkPage?: () => void;
    createPage?: () => void;
}
export interface BlockMenuContext {
    t: Translate;
    block: Block;
    getDoc(): Doc;
    pointFromCaret(): Point;
    commit(next: Doc, caret: EditorSelection | null): void;
    focusBlock(blockId: string, offset: number): void;
    copyBlock(offset: number): void;
    copyLink(): void;
    copyMarkdown(): void;
    deleteBlock(): void;
}
export interface MultiBlockMenuContext {
    t: Translate;
    count: number;
    copyBlocks(): void;
    copyMarkdown(): void;
    duplicateBlocks(): void;
    deleteBlocks(): void;
}
export declare function buildSlashMenuItems(context: SlashMenuContext): MenuItem[];
export declare function buildBlockMenuItems(context: BlockMenuContext): MenuItem[];
export declare function buildMultiBlockMenuItems(context: MultiBlockMenuContext): MenuItem[];
