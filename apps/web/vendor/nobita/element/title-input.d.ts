import type { EditorStore } from "../core/index.js";
/** The IME owns the title DOM until it commits or cancels. The store may
 * continue receiving changes to both the body and the title in the meantime. */
export declare function bindTitleInput(title: HTMLElement, root: ShadowRoot, store: EditorStore): (reset?: boolean) => void;
