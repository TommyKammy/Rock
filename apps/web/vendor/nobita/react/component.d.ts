import type { CSSProperties } from 'react';
import type { NobitaEditorElement, NobitaExtension, ImageUploadHandler, MentionProvider, NobitaOptions, NobitaTheme, PageProvider } from "../element/index.js";
import type { Doc, EditorSelection, PageInfo } from "../core/index.js";
export interface NobitaReactHandle<Host extends NobitaEditorElement = NobitaEditorElement> {
    readonly element: Host | null;
    focus(): void;
    getDoc(): Doc | null;
    getMarkdown(): string;
    getJSON(): string;
    setDoc(doc: Doc | string): void;
    insertPageLink(page: PageInfo, options?: {
        afterBlockId?: string;
    }): string | null;
    insertInlinePageLink(page: PageInfo): boolean;
    refreshPageLinks(): void;
    refreshDatabases(): void;
    undo(): boolean;
    redo(): boolean;
}
export interface NobitaEditorProps extends Pick<NobitaOptions, 'collaboration' | 'databaseProvider' | 'resolveDatabase' | 'onRelationSync' | 'virtualize' | 'dictionary' | 'sanitizeMediaUrl' | 'onBlockedMediaUrl'> {
    doc?: Doc | string;
    /** Installed per editor and disposed in reverse order when the list changes or on unmount. */
    extensions?: readonly NobitaExtension[];
    readonly?: boolean;
    theme?: NobitaTheme;
    placeholder?: string;
    minHeight?: string;
    className?: string;
    style?: CSSProperties;
    onChange?: (doc: Doc, meta: {
        source: string;
    }) => void;
    onSelectionChange?: (selection: EditorSelection | null) => void;
    mentionProvider?: MentionProvider;
    pageProvider?: PageProvider;
    uploadImage?: ImageUploadHandler;
    onOpenPage?: (pageId: string) => void;
    resolvePage?: (pageId: string) => PageInfo | null;
}
export declare function createReactEditor<Host extends NobitaEditorElement>(tag: string, Element: new () => Host): import("react").ForwardRefExoticComponent<NobitaEditorProps & import("react").RefAttributes<NobitaReactHandle<Host>>>;
