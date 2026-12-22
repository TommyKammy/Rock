import { type Block, type DatabaseData } from "../core/index.js";
export type MediaUrlKind = 'image' | 'file' | 'avatar';
export type MediaUrlSanitizer = (url: string, kind: MediaUrlKind) => string | null;
export type MediaUrlBlockedHandler = (url: string, kind: MediaUrlKind) => void;
export declare function mediaUrl(raw: string | undefined, kind: MediaUrlKind, sanitize?: MediaUrlSanitizer, blocked?: MediaUrlBlockedHandler): string | null;
export declare function sanitizeDatabaseMedia(data: DatabaseData, check: MediaUrlSanitizer, previous?: DatabaseData): DatabaseData;
export declare function sanitizeBlocksMedia(blocks: Block[], check: MediaUrlSanitizer): Block[];
