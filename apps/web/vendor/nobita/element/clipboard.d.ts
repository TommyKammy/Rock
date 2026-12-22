import type { Block, DatabaseResolver } from "../core/index.js";
export declare function htmlToBlocks(html: string, includeImages?: boolean): Block[];
export declare function plainTextToBlocks(text: string): Block[];
export interface ClipboardPayload {
    /** Blocks ready to insert. */
    blocks: Block[];
    /** True when the source was a single-line inline fragment. */
    inline: boolean;
    /** Original markdown, when the source was plain text. */
    markdown?: string;
}
export declare function readClipboardPayload(event: ClipboardEvent, mediaPolicy?: boolean): ClipboardPayload | null;
export interface SerializedSelection {
    html: string;
    text: string;
    json: string;
}
export declare function serializeBlocksForClipboard(blocks: Block[], resolve: DatabaseResolver, jsonBlocks?: Block[]): SerializedSelection;
