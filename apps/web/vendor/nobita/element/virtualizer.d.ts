import type { NobitaOptions } from './editor.js';
import type { Block, DatabaseRow } from "../core/index.js";
/** Negative entries represent omitted height, positive/zero entries are document indices. */
export declare function windowLayout(offsets: Float64Array, first: number, end: number, pins: number[]): number[];
type Item = Block | DatabaseRow;
export interface Viewport {
    isPrinting: boolean;
    virtualize: NobitaOptions['virtualize'];
    windows: Set<Virtualizer>;
    blockPins(): (string | null | undefined)[];
    syncBlockSelection(): void;
}
export declare class Virtualizer {
    #private;
    private body;
    private overscan;
    private viewport;
    constructor(body: HTMLElement, overscan: number, viewport: Viewport);
    refresh: (pins?: string[]) => void;
    rebindParent(): void;
    anchor(views: Iterable<{
        element: HTMLElement;
    }>): (() => void) | undefined;
    has(id: string): boolean;
    observe(el: HTMLElement): void;
    unobserve(el: HTMLElement): void;
    destroy(): void;
    layout(blocks: readonly Item[], pins: (string | null | undefined)[]): number[];
}
export declare function windowThreshold({ virtualize }: Viewport, fallback: number): number;
export declare class ViewList<T extends {
    element: HTMLElement;
    destroy(evicted: boolean): void;
}> extends Map<string, T> {
    #private;
    reveal(id: string): void;
    destroy(evicted?: boolean): void;
    sync(body: HTMLElement, items: readonly Item[], viewport: Viewport, render: (index: number, existing?: T) => T, preserve?: boolean, rowPins?: () => (string | undefined)[], onRefresh?: () => void): void;
}
export {};
