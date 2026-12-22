import { type EditorBase, type ImageUploadHandler, type MentionProvider, type NobitaOptions, type NobitaTheme, type PageProvider } from './editor.js';
import { type Doc, type PageInfo } from "../core/index.js";
declare const Base: typeof HTMLElement;
export interface NobitaChangeDetail {
    doc: Doc;
    source: string;
}
export interface NobitaPageOpenDetail {
    pageId: string;
}
/**
 * Shared custom element lifecycle. The entry point supplies the editor factory.
 * Attributes: `readonly`, `theme` (light|dark|auto), `placeholder`,
 * `min-height`. Set the document with the `doc` property or `value` JSON.
 */
export declare class EditorHost<Editor extends EditorBase> extends Base {
    #private;
    static observedAttributes: string[];
    /** Set before connecting the element. */
    virtualize?: NobitaOptions['virtualize'];
    dictionary?: NobitaOptions['dictionary'];
    databaseProvider?: NobitaOptions['databaseProvider'];
    resolveDatabase?: NobitaOptions['resolveDatabase'];
    get collaboration(): NobitaOptions['collaboration'];
    set collaboration(adapter: NobitaOptions['collaboration']);
    get sanitizeMediaUrl(): NobitaOptions['sanitizeMediaUrl'];
    set sanitizeMediaUrl(value: NobitaOptions['sanitizeMediaUrl']);
    get onBlockedMediaUrl(): NobitaOptions['onBlockedMediaUrl'];
    set onBlockedMediaUrl(value: NobitaOptions['onBlockedMediaUrl']);
    get onRelationSync(): NobitaOptions['onRelationSync'];
    set onRelationSync(callback: NobitaOptions['onRelationSync']);
    constructor(mount: (host: HTMLElement, options: NobitaOptions) => Editor);
    connectedCallback(): void;
    connectedMoveCallback(): void;
    disconnectedCallback(): void;
    attributeChangedCallback(name: string, _old: string | null, value: string | null): void;
    get editor(): Editor | null;
    get doc(): Doc | null;
    set doc(value: Doc | string);
    get mentionProvider(): MentionProvider | undefined;
    set mentionProvider(value: MentionProvider | undefined);
    get pageProvider(): PageProvider | undefined;
    set pageProvider(value: PageProvider | undefined);
    get uploadImage(): ImageUploadHandler | undefined;
    set uploadImage(value: ImageUploadHandler | undefined);
    get onOpenPage(): ((pageId: string) => void) | undefined;
    set onOpenPage(value: ((pageId: string) => void) | undefined);
    get resolvePage(): ((pageId: string) => PageInfo | null) | undefined;
    set resolvePage(value: ((pageId: string) => PageInfo | null) | undefined);
    get value(): string;
    set value(json: string);
    get markdown(): string;
    focus(options?: FocusOptions): void;
    undo(): boolean;
    redo(): boolean;
    getMarkdown(): string;
    getJSON(): string;
    insertPageLink(page: PageInfo, options?: {
        afterBlockId?: string;
    }): string | null;
    insertInlinePageLink(page: PageInfo): boolean;
    refreshPageLinks(): void;
    getSelectedBlockIds(): string[];
    selectBlocks(ids: readonly string[]): void;
    clearBlockSelection(): void;
    setReadonly(readonly: boolean): void;
    setTheme(theme: NobitaTheme): void;
}
export {};
