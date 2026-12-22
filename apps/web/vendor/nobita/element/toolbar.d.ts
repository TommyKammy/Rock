import type { Translate } from './dictionary.js';
import type { BlockType, BooleanMarkKey, HeadingLevel, InlineMark, PaletteColor, TextAlign } from "../core/index.js";
export type ToolbarMark = BooleanMarkKey;
export declare class Toolbar {
    #private;
    private readonly t;
    readonly element: HTMLElement;
    constructor(t: Translate, overlay: HTMLElement, onToggle: (key: ToolbarMark) => void, onLink: () => void, onAlign: (align: TextAlign) => void, onTurnInto: (type: BlockType, level?: HeadingLevel) => void, onHighlight: (color: PaletteColor | null) => void, onTextColor: (color: PaletteColor | null) => void);
    get isVisible(): boolean;
    show(rect: DOMRect, state: InlineMark, align?: TextAlign, blockType?: BlockType, level?: HeadingLevel): void;
    update(state: InlineMark, align?: TextAlign, blockType?: BlockType, level?: HeadingLevel): void;
    hide(): void;
}
export declare class LinkPopover {
    #private;
    readonly element: HTMLElement;
    constructor(overlay: HTMLElement, t: Translate);
    show(rect: DOMRect, initial: string | undefined, onFinish: (value?: string | null) => void): void;
    hide(): void;
    /** Undefined cancels by keyboard and restores focus. Null explicitly removes the link. */
    finish(value?: string | null): void;
}
