import type { InlineMark, InlineRun, PageInfo } from "../core/index.js";
export { domPointToRunsOffset, runsOffsetToDomPoint } from './dom.js';
export declare function marksFromElement(element: Element, inherited?: InlineMark): InlineMark | undefined;
/**
 * Reconstruct runs from whatever the browser produced. Used for composition,
 * autocorrect, spellcheck replacements and other inputs we deliberately do not
 * intercept.
 */
export declare function readRunsFromDom(root: HTMLElement): InlineRun[];
/** Render runs into a contenteditable host using the editor's inline markup. */
export declare function renderInlineRuns(root: HTMLElement, runs: readonly InlineRun[], resolvePage?: (pageId: string) => PageInfo | null): void;
/** Re-sync live title/icon metadata on all rendered `.nb-m-page` chips inside `container`. */
export declare function refreshInlinePageChips(container: ParentNode, resolvePage?: (pageId: string) => PageInfo | null): void;
