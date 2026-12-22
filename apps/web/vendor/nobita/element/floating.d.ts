/** Existing header buttons remain the keyboard target, including after a grid rebuild. */
export declare function resizeKeys(button: HTMLElement, selector: string, change: (delta: number) => void): void;
export interface FloatingAnchor {
    left: number;
    right: number;
    top: number;
    bottom: number;
}
/** Build a zero-size FloatingAnchor at viewport cursor coordinates. */
export declare function pointAnchor(x: number, y: number): FloatingAnchor;
export interface PlaceFloatingOptions {
    align?: 'start' | 'center';
    side?: 'above' | 'below';
    gap?: number;
    margin?: number;
    marginX?: number;
    marginY?: number;
    /** Clamp tall panels to the viewport when they cannot flip above. */
    fallback?: 'flip' | 'clamp';
}
/** Position a fixed panel next to an anchor and keep it inside the viewport. */
export declare function placeFloating(element: HTMLElement, anchor: FloatingAnchor, options?: PlaceFloatingOptions): void;
export interface DismissFloatingOptions {
    element: HTMLElement;
    trigger?: HTMLElement | null;
    onDismiss: (event?: KeyboardEvent) => void;
    pointerTarget?: EventTarget;
    scroll?: boolean;
    resize?: boolean;
    /** Set to true for panels that intentionally close on their own scroll. */
    dismissOnInsideScroll?: boolean;
    /** Close on the Escape key (default true). */
    escape?: boolean;
}
/**
 * Close a floating panel on outside pointerdown, scroll or resize.
 * Returns a cleanup function that removes every listener it registered.
 */
export declare function dismissFloating(options: DismissFloatingOptions): () => void;
/** Attach window-level pointermove/up/cancel drag listeners scoped to `parentSignal`. */
export declare function beginWindowDrag(parentSignal: AbortSignal, onMove: (event: PointerEvent) => void, onFinish: (event: PointerEvent) => void, onCancel?: () => void): void;
/** Mount, position, and register outside-dismiss listeners for an anchored popover. */
export declare function openAnchoredPopover(options: {
    host: ParentNode;
    anchor: HTMLElement | FloatingAnchor;
    content: HTMLElement;
    className: string;
    onDismiss: (event?: KeyboardEvent) => void;
    place?: PlaceFloatingOptions;
    dismiss?: Omit<DismissFloatingOptions, 'element' | 'onDismiss'>;
}): {
    element: HTMLElement;
    cleanup: () => void;
};
