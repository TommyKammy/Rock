import { ViewList, type Viewport } from './virtualizer.js';
import type { Block, CustomBlockType } from "../core/index.js";
import type { BlockHost } from './bridge.js';
import type { DatabaseView } from './database-view.js';
import type { SimpleTableView } from './table-view.js';
export interface BlockRenderContext {
    depth: number;
    index: number;
    /** 1-based ordinal for numbered lists, 0 otherwise. */
    number: number;
}
export type CustomBlockRenderer = (block: Readonly<Block>, readonly: boolean, signal: AbortSignal) => Node | string;
interface Renderers {
    table: typeof SimpleTableView;
    database: typeof DatabaseView;
}
export interface DeferredRenderers {
    table?: Renderers['table'] | undefined;
    database?: Renderers['database'] | undefined;
    print(views: ReadonlyMap<string, BlockView>, enabled: boolean): void;
    load(kind: keyof Renderers, host: BlockHost, view: BlockView, printing: boolean, ready: () => void): {
        element: HTMLElement;
        dispose(): void;
        print(enabled: boolean): void;
    };
}
export interface BlockDisplayState extends Viewport {
    renderers: (Renderers & {
        load?: never;
        print?: never;
    }) | DeferredRenderers;
    custom: Map<CustomBlockType, CustomBlockRenderer>;
    databases: Map<string, DatabaseView['localState']>;
    revealed: WeakSet<Block['props']>;
}
export declare class BlockList extends ViewList<BlockView> {
    syncBlocks(host: BlockHost, body: HTMLElement, blocks: readonly Block[], depth: number, display: BlockDisplayState, preserve?: boolean): void;
}
export declare class BlockView {
    #private;
    private display;
    readonly element: HTMLElement;
    readonly id: string;
    block: Block;
    deferredView: ReturnType<DeferredRenderers['load']> | null;
    constructor(host: BlockHost, block: Block, context: BlockRenderContext, display: BlockDisplayState);
    update(block: Block, context: BlockRenderContext, force?: boolean, preserve?: boolean): void;
    renderCustomBlock(): void;
    renderRuns(): void;
    refreshPageLink(): void;
    focusPageLink(): void;
    refreshMedia(): void;
    get textElement(): HTMLElement | null;
    setPlaceholder(value: string): void;
    focusFirstCell(): void;
    focusImageInput(): void;
    focusImageCaption(): void;
    setReadonly(readonly: boolean): void;
    caretOffset(): number;
    destroy(evicted?: boolean): void;
}
export {};
