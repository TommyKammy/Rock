/**
 * Return a safe href for anchors, or null when the scheme could execute code.
 * Relative paths, fragments, http(s) and mailto are allowed.
 */
export declare function safeHref(value: string | undefined): string | null;
/** Images may be remote, bundled relative paths, data images or blobs. */
export declare function safeImageSrc(value: string | undefined): string | null;
