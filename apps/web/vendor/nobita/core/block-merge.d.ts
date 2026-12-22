import type { Doc } from './types.js';
type Merge = {
    previous: WeakRef<Doc>;
    from: string;
    into: string;
    offset?: number;
};
export declare function recordTextTransfer(previous: Doc, next: Doc, from: string, into: string, offset?: number): void;
export declare function textTransferFor(previous: Doc, next: Doc): Merge | undefined;
export {};
