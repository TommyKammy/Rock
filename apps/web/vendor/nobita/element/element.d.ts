import { EditorBase, type NobitaOptions, type NobitaTheme } from './editor.js';
import { EditorHost } from './element-host.js';
export type { NobitaChangeDetail, NobitaPageOpenDetail } from './element-host.js';
export declare class NobitaEditor extends EditorBase {
    constructor(host: HTMLElement, options?: NobitaOptions);
}
export declare class NobitaEditorElement extends EditorHost<NobitaEditor> {
    constructor();
}
export declare function defineNobitaEditor(tagName?: string): void;
export declare function createEditor(container: HTMLElement, options?: NobitaOptions): NobitaEditor;
export type { NobitaOptions, NobitaTheme };
