import { type Block, type Doc } from "../core/index.js";
export declare function isSlashPosition(before: string, offset: number): boolean;
export declare function deletionRange(block: Block, offset: number, backward: boolean, type: string): {
    start: number;
    end: number;
    merge: boolean;
} | null;
/** Resolve a space-triggered Markdown shortcut without touching the mounted selection. */
export declare function markdownShortcut(doc: Doc, block: Block, offset: number, before: string): {
    doc: Doc;
    caret: {
        blockId: string;
        offset: number;
    };
    inline: boolean;
} | null;
