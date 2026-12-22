export interface PopoverRow<T> {
    key: string;
    value: T;
    element: HTMLButtonElement;
    section?: string;
}
export interface PopoverListOptions<T> {
    ariaLabel: string;
    className?: string;
    rows: readonly PopoverRow<T>[];
    /** Rows behave like radio options and expose aria-checked. */
    selectable?: boolean;
}
/**
 * Shared floating list used by the toolbar menus.
 *
 * It owns positioning, outside-click dismissal, keyboard navigation and event
 * delegation. Rows are plain buttons; a single click listener handles all of
 * them, so menus with many entries do not add per-row listeners.
 */
export declare class PopoverList<T> {
    #private;
    readonly element: HTMLElement;
    onHide: (() => void) | null;
    constructor(overlay: HTMLElement, options: PopoverListOptions<T>);
    get isVisible(): boolean;
    show(anchor: DOMRect, trigger: HTMLElement, onPick: (value: T) => void): void;
    setSelected(keys: readonly string[]): void;
    hide(): void;
}
