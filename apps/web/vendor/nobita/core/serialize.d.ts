import type { Block, Doc, HeadingLevel, InlineRun } from './types.js';
/** Parse untrusted JSON (a string or value) into a safe document. */
export declare function parseDoc(input: unknown): Doc;
export declare function docToJSON(doc: Doc, pretty?: boolean): string;
export declare function cloneDoc(doc: Doc): Doc;
export declare function runsToInlineHtml(runs: readonly InlineRun[]): string;
/**
 * Render a document to a semantic HTML fragment. Block ids are included as
 * data attributes so a host can map HTML back to blocks if it wants to.
 */
export declare function blocksToHtml(blocks: readonly Block[], context?: import("./database-eval.js").DatabaseEvalContext): string;
export declare function docToHtml(doc: Doc): string;
export declare function blocksToPlainText(blocks: readonly Block[], indent?: number, context?: import("./database-eval.js").DatabaseEvalContext): string;
export declare function headingLabel(level: HeadingLevel): string;
