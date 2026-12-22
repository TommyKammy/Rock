import { type EditorSelection, type InlineMark, type CollaborationAdapter, type EditorStore } from "../core/index.js";
export declare function connect(adapter: CollaborationAdapter, store: EditorStore, root: ShadowRoot, overlay: HTMLElement, restore: (selection?: EditorSelection | null, repaint?: string) => void, takeMarks: () => InlineMark | undefined): () => void;
