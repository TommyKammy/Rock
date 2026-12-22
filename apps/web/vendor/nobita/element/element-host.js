import { rebindScrollParent, } from './editor.js';
import { blocksToMarkdown, docToJSON, parseDoc } from "../core/index.js";
const Base = (typeof HTMLElement === 'undefined' ? class {
} : HTMLElement);
/**
 * Shared custom element lifecycle. The entry point supplies the editor factory.
 * Attributes: `readonly`, `theme` (light|dark|auto), `placeholder`,
 * `min-height`. Set the document with the `doc` property or `value` JSON.
 */
export class EditorHost extends Base {
    static observedAttributes = ['readonly', 'theme', 'placeholder', 'min-height', 'doc'];
    #editor = null;
    #lastDoc = null;
    #mentionProvider;
    #pageProvider;
    #uploadImage;
    /** Set before connecting the element. */
    virtualize;
    dictionary;
    databaseProvider;
    resolveDatabase;
    #collaboration;
    get collaboration() { return this.#collaboration; }
    set collaboration(adapter) {
        if (adapter === this.#collaboration)
            return;
        this.#collaboration = adapter;
        this.#editor?.setCollaboration(adapter ?? null);
    }
    #onRelationSync;
    #sanitizeMediaUrl;
    #onBlockedMediaUrl;
    get sanitizeMediaUrl() { return this.#sanitizeMediaUrl; }
    set sanitizeMediaUrl(value) {
        this.#sanitizeMediaUrl = value;
        this.#editor?.setMediaUrlSanitizer(value);
    }
    get onBlockedMediaUrl() { return this.#onBlockedMediaUrl; }
    set onBlockedMediaUrl(value) {
        this.#onBlockedMediaUrl = value;
        this.#editor?.setMediaUrlBlockedHandler(value);
    }
    get onRelationSync() { return this.#onRelationSync; }
    set onRelationSync(callback) {
        this.#onRelationSync = callback;
        this.#editor?.setRelationSync(callback);
    }
    #onOpenPage;
    #resolvePage;
    #mount;
    constructor(mount) {
        super();
        this.#mount = mount;
        this.attachShadow({ mode: 'open' });
    }
    connectedCallback() {
        if (this.#editor) {
            this.connectedMoveCallback();
            return;
        }
        const doc = this.#lastDoc ?? this.getAttribute('doc') ?? undefined;
        this.#editor = this.#mount(this, {
            ...(doc === undefined ? {} : { doc }),
            ...(this.virtualize !== undefined && { virtualize: this.virtualize }),
            ...(this.dictionary && { dictionary: this.dictionary }),
            readonly: this.hasAttribute('readonly'),
            theme: this.getAttribute('theme') ?? 'light',
            ...(this.hasAttribute('placeholder')
                ? { placeholder: this.getAttribute('placeholder') }
                : {}),
            onChange: (nextDoc, meta) => {
                this.#lastDoc = nextDoc;
                this.dispatchEvent(new CustomEvent('nobita-change', {
                    detail: { doc: nextDoc, source: meta.source },
                    bubbles: true,
                    composed: true,
                }));
            },
            onSelectionChange: (selection) => {
                this.dispatchEvent(new CustomEvent('nobita-selection', {
                    detail: { selection },
                    bubbles: true,
                    composed: true,
                }));
            },
            ...(this.#mentionProvider ? { mentionProvider: this.#mentionProvider } : {}),
            ...(this.#pageProvider ? { pageProvider: this.#pageProvider } : {}),
            ...(this.#uploadImage ? { uploadImage: this.#uploadImage } : {}),
            onOpenPage: pageId => {
                this.#onOpenPage?.(pageId);
                this.dispatchEvent(new CustomEvent('nobita-page-open', {
                    detail: { pageId },
                    bubbles: true,
                    composed: true,
                }));
            },
            databaseProvider: query => this.databaseProvider?.(query) ?? [],
            resolveDatabase: (id, page) => this.resolveDatabase?.(id, page),
            onRelationSync: this.onRelationSync,
            ...(this.#sanitizeMediaUrl && { sanitizeMediaUrl: this.#sanitizeMediaUrl }),
            ...(this.#onBlockedMediaUrl && { onBlockedMediaUrl: this.#onBlockedMediaUrl }),
            ...(this.collaboration && { collaboration: this.collaboration }),
            resolvePage: pageId => this.#resolvePage?.(pageId) ?? null,
        });
        this.#applyMinHeight();
        const editor = this.#editor;
        const ready = () => {
            if (editor === this.#editor)
                this.dispatchEvent(new CustomEvent('nobita-ready', { bubbles: true, composed: true }));
        };
        if (this.collaboration)
            void editor.collaborationReady.then(ready);
        else
            ready();
    }
    connectedMoveCallback() {
        this.#editor?.[rebindScrollParent]();
    }
    disconnectedCallback() {
        const editor = this.#editor;
        if (!editor)
            return;
        // Ordinary DOM moves disconnect and reconnect in the same turn.
        queueMicrotask(() => {
            if (this.isConnected || this.#editor !== editor)
                return;
            this.#lastDoc = editor.getDoc();
            editor.destroy();
            this.#editor = null;
        });
    }
    attributeChangedCallback(name, _old, value) {
        if (!this.#editor) {
            if (name === 'doc' && value !== null)
                this.doc = value;
            return;
        }
        switch (name) {
            case 'readonly':
                this.#editor.setReadonly(value !== null);
                break;
            case 'theme':
                this.#editor.setTheme(value ?? 'light');
                break;
            case 'placeholder':
                this.#editor.setPlaceholder(value ?? undefined);
                break;
            case 'min-height':
                this.#applyMinHeight();
                break;
            case 'doc':
                if (value !== null)
                    this.#editor.setDoc(value);
                break;
            default:
                break;
        }
    }
    get editor() {
        return this.#editor;
    }
    get doc() {
        return this.#editor?.getDoc() ?? this.#lastDoc;
    }
    set doc(value) {
        // Controlled hosts can pass the exact document from nobita-change back to us.
        if (this.#editor && value === this.#editor.doc)
            return;
        if (this.#editor)
            this.#editor.setDoc(value);
        else
            this.#lastDoc = typeof value === 'string' ? parseDoc(value) : value;
    }
    get mentionProvider() {
        return this.#mentionProvider;
    }
    set mentionProvider(value) {
        this.#mentionProvider = value;
        this.#editor?.setMentionProvider(value);
    }
    get pageProvider() {
        return this.#pageProvider;
    }
    set pageProvider(value) {
        this.#pageProvider = value;
        this.#editor?.setPageProvider(value);
    }
    get uploadImage() {
        return this.#uploadImage;
    }
    set uploadImage(value) {
        this.#uploadImage = value;
        this.#editor?.setUploadImage(value);
    }
    get onOpenPage() {
        return this.#onOpenPage;
    }
    set onOpenPage(value) {
        this.#onOpenPage = value;
    }
    get resolvePage() {
        return this.#resolvePage;
    }
    set resolvePage(value) {
        this.#resolvePage = value;
        this.#editor?.refreshPageLinks();
    }
    get value() {
        return this.getJSON();
    }
    set value(json) {
        this.doc = json;
    }
    get markdown() {
        return this.getMarkdown();
    }
    focus(options) {
        void options;
        this.#editor?.focus();
    }
    undo() {
        return this.#editor?.undo() ?? false;
    }
    redo() {
        return this.#editor?.redo() ?? false;
    }
    getMarkdown() {
        if (this.#editor)
            return this.#editor.getMarkdown();
        return this.#lastDoc ? blocksToMarkdown(this.#lastDoc, {
            resolveDatabase: (id, page) => this.resolveDatabase?.(id, page),
        }) : '';
    }
    getJSON() {
        const doc = this.doc;
        return doc ? docToJSON(doc) : '';
    }
    insertPageLink(page, options = {}) {
        return this.#editor?.insertPageLink(page, options) ?? null;
    }
    insertInlinePageLink(page) {
        return this.#editor?.insertInlinePageLink(page) ?? false;
    }
    refreshPageLinks() {
        this.#editor?.refreshPageLinks();
    }
    getSelectedBlockIds() {
        return this.#editor?.getSelectedBlockIds() ?? [];
    }
    selectBlocks(ids) {
        this.#editor?.selectBlocks(ids);
    }
    clearBlockSelection() {
        this.#editor?.clearBlockSelection();
    }
    setReadonly(readonly) {
        if (readonly)
            this.setAttribute('readonly', '');
        else
            this.removeAttribute('readonly');
    }
    setTheme(theme) {
        this.setAttribute('theme', theme);
    }
    #applyMinHeight() {
        const minHeight = this.getAttribute('min-height');
        if (minHeight)
            this.style.setProperty('--nb-min-height', minHeight);
        else
            this.style.removeProperty('--nb-min-height');
    }
}
