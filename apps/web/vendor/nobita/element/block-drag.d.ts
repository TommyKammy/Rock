type Position = 'before' | 'after' | 'child';
/** One captured pointer owns its markers and window listeners. The editor
 * decides which targets are legal and commits the drop to the current doc. */
export declare function startBlockDrag(down: PointerEvent, handle: HTMLElement, blockId: string, overlay: HTMLElement, actions: {
    start(): void;
    canDrop(target: string): boolean;
    finish(target: string, position?: Position | 'click'): void;
}): {
    blockId: string;
    cancel: (event?: PointerEvent) => void;
};
export {};
