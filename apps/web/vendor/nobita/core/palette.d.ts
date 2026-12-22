import type { HighlightColor, TextColor } from './types.js';
/** Portable HTML fallbacks for the editor's highlight palette. */
export declare const HIGHLIGHT_HEX: Record<HighlightColor, string>;
/** Portable HTML fallbacks for the editor's foreground palette. */
export declare const TEXT_COLOR_HEX: Record<TextColor, string>;
/**
 * Light and dark reference colors used when importing arbitrary CSS colors
 * (for example HTML exported by AFFiNE).
 */
export declare const TEXT_COLOR_RGB_REFERENCES: readonly {
    color: TextColor;
    rgb: readonly [number, number, number];
}[];
