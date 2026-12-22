import type { Translate } from './dictionary.js';
import type { PageInfo } from "../core/index.js";
export interface DatabaseRichTextContext {
    readonly t: Translate;
    rootElement: HTMLElement;
    getDetailElement?: () => HTMLElement | null;
    isReadonly: () => boolean;
    getSignal: () => AbortSignal;
    richTextSelector?: string;
    resolvePage?: (pageId: string) => PageInfo | null;
}
/** Manages inline rich-text formatting toolbar, pending marks, IME composition, and paste. */
export declare class DatabaseRichTextController {
    #private;
    readonly composingTargets: WeakSet<HTMLElement>;
    constructor(ctx: DatabaseRichTextContext);
    isComposing(target: HTMLElement): boolean;
    isComposingKey(event: KeyboardEvent, target?: HTMLElement | null): boolean;
    handleSelectionChange(): void;
    hideToolbar: () => void;
    clearPendingMarks(inside?: HTMLElement): void;
    resetToolbar(): void;
    destroy(): void;
    syncToolbar(): void;
    attachCompositionHandlers(target: HTMLElement, onCommit: () => void, signal: AbortSignal, richText?: boolean): void;
    attachRichTextHandlers(target: HTMLElement, signal: AbortSignal): void;
    pasteIntoRichText(target: HTMLElement, value: string): void;
    pastePlainText(target: HTMLElement, value: string): void;
    toggleInlineTag(tag: string): void;
}
