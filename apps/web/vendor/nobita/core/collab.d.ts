import type { Block, BlockProps, BlockType, DatabaseData, Doc, DocChange, EditorSelection, InlineMark, InlineRun, Point, TableData } from './types.js';
export type DocPatch = {
    type: 'setTitle';
    title: string;
} | {
    type: 'setIcon';
    icon?: string;
} | {
    type: 'insertBlock';
    parentId: string | null;
    index: number;
    block: Block;
    split?: {
        from: string;
        offset: number;
    };
} | {
    type: 'deleteBlock';
    blockId: string;
} | {
    type: 'moveBlock';
    blockId: string;
    parentId: string | null;
    index: number;
} | {
    type: 'setBlockType';
    blockId: string;
    blockType: BlockType;
    props: BlockProps;
} | {
    type: 'updateBlockProps';
    blockId: string;
    patch: Partial<BlockProps>;
} | {
    type: 'replaceBlockText';
    mergedFrom?: string;
    splitSuffix?: boolean;
    blockId: string;
    previous: InlineRun[];
    next: InlineRun[];
} | {
    type: 'updateTable';
    blockId: string;
    previous?: TableData;
    next?: TableData;
} | {
    type: 'updateDatabase';
    blockId: string;
    previous?: DatabaseData;
    next?: DatabaseData;
};
export interface RemoteDocUpdate {
    /** Set only for a history operation initiated by this replica. */
    history?: 'undo' | 'redo';
    historySelection?: EditorSelection | null;
    doc: Doc;
    remapPageOffset?: (blockId: string, rowId: string, offset: number) => number | null;
    remapCellOffset?: (blockId: string, rowId: string, columnId: string, offset: number) => number | null;
    remapPoint?: (point: Point) => Point | null;
}
export interface PeerPresence {
    clientId: string;
    user: {
        id?: string;
        name: string;
        color: string;
    };
    selection: EditorSelection | null;
    focusedBlockId?: string | null;
}
/** A row without a column addresses the database record page body. */
export type CompositionTarget = {
    backward?: boolean;
    pendingMarks?: InlineMark;
    blockId: string;
    from: number;
    to: number;
} & ({
    rowId?: never;
    columnId?: never;
} | {
    rowId: string;
    columnId?: string;
});
export interface CollaborationAdapter {
    getDoc(): Doc;
    beginComposition(target: CompositionTarget): void;
    commitComposition(insertedText: string): RemoteDocUpdate;
    cancelComposition(): RemoteDocUpdate;
    applyLocalChange(change: DocChange, patches: readonly DocPatch[]): void;
    subscribe(listener: (update: RemoteDocUpdate) => void): () => void;
    undo?(): boolean;
    redo?(): boolean;
    readonly canUndo?: boolean;
    readonly canRedo?: boolean;
    setLocalPresence?(presence: Omit<PeerPresence, 'clientId'> | null): void;
    subscribePresence?(listener: (peers: readonly PeerPresence[]) => void): () => void;
    destroy?(): void;
}
/** Only index changed sibling lists. Shared subtrees are already identical. */
export declare function diffDocs(previous: Doc, next: Doc): DocPatch[];
