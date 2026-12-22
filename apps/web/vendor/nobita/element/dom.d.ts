/** DOM ⇄ text-offset mapping shared by the inline editor and selection code. */
export declare function imeKey(event: KeyboardEvent): boolean;
/** Return the zero-based child index of `node` among its siblings without allocating. */
export declare function childIndex(node: ChildNode): number;
export declare function isTextNode(node: Node | null): node is Text;
export declare const isBlockElement: (node: Node) => boolean;
export declare const stripZeroWidth: (text: string) => string;
/**
 * Convert a DOM point inside `root` to an offset in the plain text produced by
 * `readRunsFromDom(root)`, accounting for block-generated newlines and stripped zero-width chars.
 */
export declare function domPointToRunsOffset(root: HTMLElement, node: Node, offset: number): number;
/**
 * Convert an offset in `readRunsFromDom(root)` plain text back to a DOM point inside `root`.
 */
export declare function runsOffsetToDomPoint(root: HTMLElement, offset: number): {
    node: Node;
    offset: number;
};
export { domPointToRunsOffset as domPointToOffset, runsOffsetToDomPoint as offsetToDomPoint };
/**
 * Return the selection that actually belongs to the editor. Chromium exposes
 * shadow-tree selections through ShadowRoot#getSelection; the document-level
 * selection can otherwise report a stale caret on the host page.
 */
export declare function nativeSelection(root: ShadowRoot): Selection | null;
export declare function selectionEndpoints(root: ShadowRoot): {
    anchorNode: Node;
    anchorOffset: number;
    focusNode: Node;
    focusOffset: number;
} | null;
export declare function selectionRange(root: ShadowRoot): Range | null;
export declare function selectionOffsets(element: HTMLElement): {
    start: number;
    end: number;
} | null;
export declare function saveCellSelection(element: HTMLElement, range: {
    start: number;
    end: number;
} | null): (() => void) | undefined;
export declare function setSelectionOffsets(element: HTMLElement, start: number, end: number): void;
/** Place a collapsed caret at the start or end of an element's contents. */
export declare function placeCaret(element: HTMLElement, at: 'start' | 'end'): void;
export declare function caretRect(element: HTMLElement): DOMRect;
export declare function selectionRect(root: ShadowRoot): DOMRect | null;
export declare function isNodeInside(node: Node | null, container: Node): boolean;
export declare function closestElement(node: Node | null, selector: string): HTMLElement | null;
/** Handle Cmd/Ctrl+Z / Shift+Z / Y undo/redo shortcuts. */
export declare function handleHistoryKey(event: KeyboardEvent, onHistory: (redo: boolean) => void, stopPropagation?: boolean): boolean;
/** Create an element with optional class name and text content. */
export declare function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K];
