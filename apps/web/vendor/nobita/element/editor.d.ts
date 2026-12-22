import { type NobitaDictionary, type Translate } from './dictionary.js';
import type { CollaborationAdapter } from "../core/index.js";
import { type MediaUrlBlockedHandler, type MediaUrlKind, type MediaUrlSanitizer } from './media-policy.js';
import { EditorStore, type DatabaseResolver, type DatabaseTarget, type RelationChange, type CustomBlockType, type Block, type CalloutTone, type DatabaseData, type Doc, type EditorSelection, type PageInfo, type TableData } from "../core/index.js";
import { type BlockView, type BlockDisplayState, type CustomBlockRenderer } from './block-view.js';
import type { BlockHost } from './bridge.js';
import { type FloatingAnchor } from './floating.js';
export type NobitaTheme = 'light' | 'dark' | 'auto';
/** Small integration surface shared by full and lite extensions. */
export type NobitaExtensionHost = Pick<EditorBase, 't' | 'doc' | 'readonly' | 'focus' | 'scrollToBlock' | 'registerCustomBlock' | 'registerSlashBlock'> & {
    readonly store: Pick<EditorStore, 'doc' | 'subscribe'>;
};
export type NobitaExtension = (editor: NobitaExtensionHost) => () => void;
/** A host command offered in a childless paragraph containing only the slash query. */
export interface SlashBlockCommand {
    id: string;
    label: string;
    group?: string;
    keywords?: readonly string[];
    /** Return a fresh custom block tree with unique IDs. */
    create(): Block;
}
export interface MentionItem {
    id: string;
    label: string;
    kind?: string;
    keywords?: readonly string[];
}
export interface MentionProvider {
    search(query: string): readonly MentionItem[] | Promise<readonly MentionItem[]>;
}
export interface PageProvider {
    /** Search workspace pages matching `query` (used by `[[` and `/page`). */
    search(query: string): readonly PageInfo[] | Promise<readonly PageInfo[]>;
    /** Optional host callback to create a new page from `[[` or `/new-page`. */
    create?(title: string): PageInfo | Promise<PageInfo>;
}
export interface ImageUploadResult {
    src: string;
    alt?: string;
    caption?: string;
}
export type ImageUploadHandler = (file: File) => ImageUploadResult | string | Promise<ImageUploadResult | string>;
export interface NobitaOptions {
    dictionary?: NobitaDictionary;
    collaboration?: CollaborationAdapter | null;
    virtualize?: boolean | {
        threshold?: number;
        overscanPx?: number;
    };
    doc?: Doc | string;
    readonly?: boolean;
    theme?: NobitaTheme;
    placeholder?: string;
    autofocus?: boolean;
    spellcheck?: boolean;
    historyLimit?: number;
    onChange?: (doc: Doc, meta: {
        source: string;
    }) => void;
    onSelectionChange?: (selection: EditorSelection | null) => void;
    /** Optional host-provided mention directory. */
    mentionProvider?: MentionProvider;
    /** Optional host-provided page directory used by `[[` and `/page`. */
    pageProvider?: PageProvider;
    /** Optional host-provided image uploader used by paste and drop. */
    uploadImage?: ImageUploadHandler;
    /** Narrow or normalize the media URLs allowed by Nobita. */
    sanitizeMediaUrl?: MediaUrlSanitizer;
    /** Report a rejected media URL during a user edit. */
    onBlockedMediaUrl?: MediaUrlBlockedHandler;
    /** Navigate to a page reference. The host owns loading and routing. */
    onOpenPage?: (pageId: string) => void;
    /** Optional cached metadata used to refresh page reference titles/icons. */
    databaseProvider?: (query: string) => readonly DatabaseTarget[] | Promise<readonly DatabaseTarget[]>;
    resolveDatabase?: DatabaseResolver;
    onRelationSync?: ((change: RelationChange) => void) | undefined;
    resolvePage?: (pageId: string) => PageInfo | null;
}
export declare const rebindScrollParent: unique symbol;
export declare class EditorBase implements BlockHost {
    #private;
    readonly t: Translate;
    readonly root: ShadowRoot;
    readonly store: EditorStore;
    constructor(host: HTMLElement, options: NobitaOptions, renderers: BlockDisplayState['renderers'], installStyles: (root: ShadowRoot, signal: AbortSignal) => void);
    collaborationReady: Promise<void>;
    setCollaboration(adapter: CollaborationAdapter | null): Promise<void>;
    get doc(): Doc;
    get readonly(): boolean;
    get isReady(): boolean;
    get focusedBlockId(): string | null;
    get placeholder(): string;
    setPlaceholder(value?: string): void;
    get mentionProvider(): MentionProvider | undefined;
    set mentionProvider(provider: MentionProvider | undefined);
    setMentionProvider(provider: MentionProvider | undefined): void;
    get pageProvider(): PageProvider | undefined;
    set pageProvider(provider: PageProvider | undefined);
    setPageProvider(provider: PageProvider | undefined): void;
    get uploadImage(): ImageUploadHandler | undefined;
    set uploadImage(handler: ImageUploadHandler | undefined);
    setUploadImage(handler: ImageUploadHandler | undefined): void;
    setMediaUrlSanitizer(sanitize: MediaUrlSanitizer | undefined): void;
    setMediaUrlBlockedHandler(handler: MediaUrlBlockedHandler | undefined): void;
    mediaUrl(raw: string | undefined, kind: MediaUrlKind, notify?: boolean): string | null;
    getSelection(): EditorSelection | null;
    getSelectedBlockIds(): string[];
    selectBlocks(ids: readonly string[]): void;
    clearBlockSelection(): void;
    /** ---- public API ---- */
    /** Replace the renderer and return its disposer. Pass null to restore the fallback. */
    registerCustomBlock(type: CustomBlockType, render: CustomBlockRenderer | null): () => void;
    registerSlashBlock(command: SlashBlockCommand): () => void;
    getDoc(): Doc;
    getJSON(pretty?: boolean): string;
    getMarkdown(): string;
    getHTML(): string;
    /** Stable fragment for linking to a block inside the host page. */
    getBlockLink(blockId: string): string | null;
    /**
     * Insert a reference to a page owned by the host. The editor stores only a
     * snapshot of the page metadata and never loads or embeds page content.
     */
    insertPageLink(page: PageInfo, options?: {
        afterBlockId?: string;
    }): string | null;
    /** Re-render page reference cards and inline page chips after host metadata changes. */
    refreshPageLinks(): void;
    /** Insert an inline page link chip at the current text selection. */
    insertInlinePageLink(page: PageInfo): boolean;
    get onOpenPage(): ((pageId: string) => void) | undefined;
    set onOpenPage(handler: ((pageId: string) => void) | undefined);
    get resolvePage(): ((pageId: string) => PageInfo | null) | undefined;
    set resolvePage(handler: ((pageId: string) => PageInfo | null) | undefined);
    setDoc(doc: Doc | string, options?: {
        history?: boolean;
    }): void;
    focus(blockId?: string, offset?: number): void;
    blur(): void;
    focusTitle(): void;
    setReadonly(readonly: boolean): void;
    setRelationSync(onRelationSync: NobitaOptions['onRelationSync']): void;
    setTheme(theme: NobitaTheme): void;
    setTitle(title: string): void;
    undo(): boolean;
    redo(): boolean;
    insertMarkdown(markdown: string): void;
    [rebindScrollParent](): void;
    destroy(): void;
    /** ---- BlockHost ---- */
    setFocusedBlock(blockId: string): void;
    registerView(view: BlockView): void;
    unregisterView(blockId: string): void;
    focusBlock(blockId: string, offset?: number): void;
    beforeInput(blockId: string, event: InputEvent): void;
    domInput(blockId: string): void;
    keyDown(blockId: string, event: KeyboardEvent): void;
    paste(blockId: string, event: ClipboardEvent): void;
    copy(event: ClipboardEvent, cut: boolean): void;
    toggleTodo(blockId: string): void;
    resolveDatabase(id: string, pageId?: string): DatabaseData | null | undefined;
    databaseTargets(query: string): Promise<readonly DatabaseTarget[]>;
    observeDatabases(fn: () => void): () => void;
    /** Call after the host replaces a resolved external database snapshot. */
    refreshDatabases(): void;
    updateDatabase(blockId: string, data: DatabaseData, options?: {
        mergeKey?: string;
    }): void;
    undoDatabase(): void;
    redoDatabase(): void;
    undoTable(): void;
    redoTable(): void;
    focusAfterTableHistory(blockId: string): void;
    leaveGrid(blockId: string, backwards: boolean): boolean;
    focusAfterBlock(blockId: string): void;
    updateTable(blockId: string, data: TableData, options?: {
        mergeKey?: string;
    }): void;
    setImage(blockId: string, patch: {
        src?: string;
        alt?: string;
        caption?: string;
    }): void;
    pageInfo(pageId: string): PageInfo | null;
    openPage(pageId: string): void;
    setCodeLanguage(blockId: string, language: string): void;
    setCalloutTone(blockId: string, tone: CalloutTone): void;
    openBlockMenu(blockId: string, anchor: HTMLElement | FloatingAnchor): void;
    addBlockAfter(blockId: string): void;
    beginDrag(blockId: string, event: PointerEvent, handle: HTMLElement): void;
    selectionChanged(): void;
    /** Reveal a block (including a nested block) without changing the selection. */
    scrollToBlock(blockId: string): boolean;
}
