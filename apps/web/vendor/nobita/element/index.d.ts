/**
 * Public API for the embeddable editor.
 *
 * Core document types and commands live in `@nobita/core`. Internal editor
 * modules (menus, toolbar, block views, popovers) are intentionally not
 * re-exported here.
 */
export type { NobitaDictionary } from './dictionary.js';
export type { MediaUrlKind, MediaUrlSanitizer, MediaUrlBlockedHandler } from './media-policy.js';
export type { CustomBlockRenderer } from './block-view.js';
export type { ImageUploadHandler, ImageUploadResult, MentionItem, MentionProvider, NobitaExtension, NobitaExtensionHost, NobitaOptions, NobitaTheme, PageProvider, SlashBlockCommand, } from './editor.js';
export { NobitaEditor, NobitaEditorElement, createEditor, defineNobitaEditor, } from './element.js';
export type { NobitaChangeDetail, NobitaPageOpenDetail } from './element.js';
/** Clipboard/HTML conversion helpers for hosts importing existing content. */
export { htmlToBlocks, plainTextToBlocks, readClipboardPayload } from './clipboard.js';
/** UI icon strings for host toolbars and shells. */
export { icon } from './icons.js';
