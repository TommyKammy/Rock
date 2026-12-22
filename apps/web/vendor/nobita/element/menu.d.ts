import type { Translate } from './dictionary.js';
import { type IconName } from './icons.js';
export interface MenuItem {
    label: string;
    description?: string;
    icon: IconName | {
        text: string;
    };
    group?: string;
    keywords?: readonly string[];
    englishLabel?: string;
    shortcut?: string;
    action: () => void;
}
export interface MenuOptions {
    items: MenuItem[];
    anchor: {
        x: number;
        y: number;
        bottom: number;
        top: number;
        left: number;
        right: number;
    };
    filterable?: boolean;
    query?: string;
    width?: number;
    onClose?: () => void;
}
export declare class Menu {
    #private;
    private readonly t;
    private readonly composing;
    readonly element: HTMLElement;
    constructor(root: ShadowRoot, overlay: HTMLElement, t: Translate, composing: (event: KeyboardEvent) => boolean);
    get query(): string;
    get isOpen(): boolean;
    open(options: MenuOptions): void;
    /** Replace the candidate list while the menu is open. */
    setItems(items: readonly MenuItem[]): void;
    setQuery(query: string): void;
    close(notify?: boolean): void;
}
