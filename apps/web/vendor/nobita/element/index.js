export { NobitaEditor, NobitaEditorElement, createEditor, defineNobitaEditor, } from './element.js';
/** Clipboard/HTML conversion helpers for hosts importing existing content. */
export { htmlToBlocks, plainTextToBlocks, readClipboardPayload } from './clipboard.js';
/** UI icon strings for host toolbars and shells. */
export { icon } from './icons.js';
import { defineNobitaEditor } from './element.js';
if (typeof window !== 'undefined' && typeof customElements !== 'undefined') {
    defineNobitaEditor();
}
