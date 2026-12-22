import { type Block, type DatabaseResolver } from "../core/index.js";
import { serializeBlocksForClipboard } from './clipboard.js';
type ClipboardPayload = ReturnType<typeof serializeBlocksForClipboard>;
export declare function writeClipboardData(data: DataTransfer | null, payload: ClipboardPayload): void;
export declare function writeBlocksToClipboard(blocks: Block[], resolveDatabase: DatabaseResolver): Promise<void>;
export declare function writePlainTextToClipboard(text: string): Promise<void>;
export {};
