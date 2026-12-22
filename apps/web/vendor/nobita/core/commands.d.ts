import type { Block, BlockProps, BlockType, CalloutTone, Doc, HeadingLevel, InlineRun } from './types.js';
export declare function setBlockType(doc: Doc, id: string, type: BlockType, extra?: Partial<BlockProps>): Doc;
export declare function setHeadingLevel(doc: Doc, id: string, level: HeadingLevel): Doc;
export declare function toggleChecked(doc: Doc, id: string): Doc;
export declare function toggleCollapsed(doc: Doc, id: string): Doc;
export declare function setBlockAlign(doc: Doc, id: string, align: 'left' | 'center' | 'right' | undefined): Doc;
export declare function setCalloutTone(doc: Doc, id: string, tone: CalloutTone): Doc;
export declare function setCodeLanguage(doc: Doc, id: string, language: string): Doc;
export declare function setImageProps(doc: Doc, id: string, patch: {
    src?: string;
    alt?: string;
    caption?: string;
}): Doc;
export declare function appendParagraph(doc: Doc, parentId?: string | null, text?: string): {
    doc: Doc;
    block: Block;
};
export declare function insertParagraphAfter(doc: Doc, afterId: string | null, text?: string): {
    doc: Doc;
    block: Block;
};
export declare function insertBlockAfter(doc: Doc, afterId: string | null, type: BlockType, init?: {
    text?: string;
    props?: BlockProps;
    id?: string;
}): {
    doc: Doc;
    block: Block;
};
export declare function deleteBlock(doc: Doc, id: string): Doc;
export declare function setBlockText(doc: Doc, id: string, text: string | InlineRun[]): Doc;
/** Blocks that make sense to "turn into" from the block menu. */
export declare const TURN_INTO_TYPES: readonly {
    type: BlockType;
    level?: HeadingLevel;
    label: string;
}[];
/** Placeholder hint per block type, used by both renderer and menu previews. */
export declare function blockPlaceholder(block: Block, isFirst: boolean): string;
export declare function blockSearchText(block: Block): string;
export declare function blockExists(doc: Doc, id: string): boolean;
export declare function blockDepth(doc: Doc, id: string): number;
export declare function newBlockId(): string;
