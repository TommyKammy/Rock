import type { BooleanMarkKey, InlineRun, PageInfo } from "../core/index.js";
import { btn } from './button.js';
import type { IconName } from './icons.js';
export { el, selectionOffsets, setSelectionOffsets } from './dom.js';
export { btn };
export declare const TAG_TO_MARK: Record<string, BooleanMarkKey>;
/** Create an icon-only button with matching title and aria-label. */
export declare function iconBtn(className: string, iconName: IconName, label: string, options?: {
    title?: string;
    disabled?: boolean;
    dataset?: Record<string, string>;
}): HTMLButtonElement;
export declare const cellKey: (rowId: string, columnId: string) => string;
export declare function isComposingKey(event: KeyboardEvent, composingTargets: WeakSet<HTMLElement>, target?: HTMLElement | null): boolean;
export declare function shortcutTag(event: KeyboardEvent): string | null;
export declare function runsSignature(runs: readonly InlineRun[] | undefined): string;
export declare function readCellRuns(element: HTMLElement): InlineRun[];
export declare function isMultilineRichText(target: HTMLElement): boolean;
export declare function readRichTextRuns(target: HTMLElement): InlineRun[];
export declare function renderRichTextRuns(target: HTMLElement, runs: readonly InlineRun[], resolvePage?: (pageId: string) => PageInfo | null): void;
