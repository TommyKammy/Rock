import type { CollaborationAdapter, RemoteDocUpdate } from './collab.js';
import type { Doc, DocChange, EditorSelection } from './types.js';
export interface StoreOptions {
    historyLimit?: number;
    mergeWindowMs?: number;
}
export interface UpdateOptions {
    /** Record this change for undo. Defaults to true. */
    history?: boolean;
    /** Consecutive updates sharing a key within the merge window become one undo step. */
    mergeKey?: string;
    /** Undo a completed command to its document and caret with transient command text removed. */
    undoBase?: {
        doc: Doc;
        selection: EditorSelection | null;
    };
    /** Selection to publish with the change. */
    selection?: EditorSelection | null;
    source?: string;
}
type DocListener = (change: DocChange) => void;
type SelectionListener = (selection: EditorSelection | null) => void;
/**
 * Small transactional document store. Updates are immutable path copies, so a
 * snapshot for undo costs almost nothing and renderers can skip unchanged
 * branches by reference.
 */
export declare class EditorStore {
    #private;
    constructor(doc: Doc, options?: StoreOptions);
    get doc(): Doc;
    get selection(): EditorSelection | null;
    setHistoryAdapter(adapter: CollaborationAdapter | null): void;
    applyRemote(doc: Doc, remap?: RemoteDocUpdate['remapPoint'], source?: 'remote' | 'undo' | 'redo', historySelection?: EditorSelection | null): void;
    get canUndo(): boolean;
    get canRedo(): boolean;
    subscribe(listener: DocListener): () => void;
    subscribeSelection(listener: SelectionListener): () => void;
    setSelection(selection: EditorSelection | null): void;
    /** Replace the document, e.g. when opening another page. Clears history by default. */
    replaceDoc(doc: Doc, options?: {
        history?: boolean;
    }): void;
    update(mutator: (doc: Doc) => Doc, options?: UpdateOptions): Doc;
    undo(): boolean;
    redo(): boolean;
    /** True when a block still exists; useful before restoring a stale selection. */
    hasBlock(id: string): boolean;
    destroy(): void;
}
export declare function samePoint(a: {
    blockId: string;
    offset: number;
} | null, b: {
    blockId: string;
    offset: number;
} | null): boolean;
export declare function sameSelection(a: EditorSelection | null, b: EditorSelection | null): boolean;
export {};
