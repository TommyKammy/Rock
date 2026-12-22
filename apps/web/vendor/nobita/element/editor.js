import { bindTitleInput } from './title-input.js';
import { startBlockDrag } from './block-drag.js';
import { deletionRange, isSlashPosition, markdownShortcut } from './input-rules.js';
import { writeBlocksToClipboard, writeClipboardData, writePlainTextToClipboard } from './clipboard-write.js';
import { createTranslator } from './dictionary.js';
import { mediaUrl, sanitizeBlocksMedia, sanitizeDatabaseMedia } from './media-policy.js';
import { EditorStore, DatabaseEvalContext, documentDatabases, storedDatabase, relationChanges, updateDatabaseRelations, applyMarkPatch, blocksToHtml, blocksToMarkdown, blocksToPlainText, createBlock, createDoc, dedentBlock, deleteTextRange, docToJSON, duplicateBlockTree, duplicateBlocks, findBlock, flattenBlocks, indentBlock, insertBlockRelative, insertBlocksAfter, insertTextAt, isTextualBlock, isCustomBlockType, locateBlock, markdownToBlocks, markStateInRange, marksAt, mergeBlockWithNext, mergeBlockWithPrevious, moveBlock, moveBlocks, parseDoc, plainText, removeBlocks, runsLength, safeHref, selectedTopLevelBlocks, setBlockAlign, setBlockType, setHighlightInRange, setCalloutTone, setCodeLanguage, setImageProps, setTextColorInRange, sliceRuns, splitBlock, toggleChecked, toggleMarkInRange, updateBlock, } from "../core/index.js";
import { BlockList } from './block-view.js';
import { readClipboardPayload, serializeBlocksForClipboard, } from './clipboard.js';
import { el, caretRect, closestElement, domPointToOffset, handleHistoryKey, imeKey, isNodeInside, nativeSelection, offsetToDomPoint, placeCaret, selectionRect, selectionEndpoints, selectionRange, } from './dom.js';
import { pointAnchor } from './floating.js';
import { applyDeletion, blockRange, caretSelection, isCollapsed, offsetInSelection, replaceBlockText, selectionBlocks, selectionKey, visibleBlocks, } from './selection.js';
import { readRunsFromDom, refreshInlinePageChips } from './inline-dom.js';
import { Menu } from './menu.js';
import { buildBlockMenuItems, buildMultiBlockMenuItems, buildSlashMenuItems, } from './menu-items.js';
import { LinkPopover, Toolbar } from './toolbar.js';
function normalizeLink(value) {
    const trimmed = value.trim();
    if (!trimmed)
        return '';
    if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed) || trimmed.startsWith('#') || trimmed.startsWith('/')) {
        return safeHref(trimmed) ?? '';
    }
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(trimmed))
        return `mailto:${trimmed}`;
    return safeHref(`https://${trimmed}`) ?? '';
}
function rectAnchor(rect) {
    return {
        x: rect.left,
        y: rect.top,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
    };
}
const defaultPlaceholder = "Type '/' for commands";
export const rebindScrollParent = Symbol();
export class EditorBase {
    t;
    root;
    store;
    #placeholderValue;
    #hostElement;
    #options;
    #readonly;
    #page;
    #title;
    #syncTitle;
    #body;
    #tail;
    #overlay;
    #display;
    #views = new BlockList();
    #viewIndex = new Map();
    get #virtual() { return this.#display.windows.size > 0; }
    #syncedBlocks = null;
    #placeholderBlockId = null;
    #menu;
    #toolbar;
    #linkPopover;
    #unsubscribe;
    #unsubscribeSelection;
    #focusedBlockId = null;
    #pendingMarks;
    #lastSelection = null;
    #lastSelectionKey = '';
    #slashBlocks = new Map();
    #slash = null;
    #mention = null;
    #mentionQueryToken = 0;
    #querySyncQueued = false;
    #pageLink = null;
    #pageLinkQueryToken = 0;
    #drag = null;
    #selectedBlockIds = new Set();
    #blockAnchorId = null;
    #blockFocusId = null;
    #selectedBlockEls = new Set();
    #toolbarDismissedKey = null;
    #destroyed = false;
    #docEpoch = 0;
    #bodyEvents = new AbortController();
    #composing = false;
    #compositionBlockId = null;
    #compositionRange = null;
    #ready = false;
    #onDocumentSelection = () => {
        this.#handleSelectionChange();
    };
    #onViewportChange = () => {
        this.#toolbar.hide();
        this.#linkPopover.hide();
    };
    #isComposingKey = (event) => this.#composing || imeKey(event);
    #onWindowKeyDown = (event) => {
        if (event.key !== 'Escape' || this.#isComposingKey(event))
            return;
        const hadOverlay = this.#mention !== null ||
            this.#pageLink !== null ||
            this.#menu.isOpen ||
            this.#toolbar.isVisible ||
            this.#linkPopover.element.parentNode !== null;
        if (!hadOverlay)
            return;
        if (this.#toolbar.isVisible) {
            if (this.#toolbar.element.matches(':focus-within'))
                this.#restoreSelection(this.#lastSelection);
            const sel = this.#currentSelection();
            this.#toolbarDismissedKey = sel ? selectionKey(sel) : null;
        }
        this.#mention = null;
        this.#pageLink = null;
        this.#menu.close();
        this.#toolbar.hide();
        this.#linkPopover.finish();
        event.preventDefault();
        event.stopPropagation();
    };
    constructor(host, options, renderers, installStyles) {
        this.#display = {
            virtualize: options.virtualize,
            windows: new Set(),
            syncBlockSelection: () => { if (this.#selectedBlockIds.size)
                this.#syncBlockSelection(); },
            blockPins: () => {
                const selection = this.#currentSelection() ?? this.#lastSelection;
                const active = this.root.activeElement?.closest('.nb-block');
                return [
                    this.#compositionBlockId, this.#drag?.blockId, active?.dataset.blockId, this.#focusedBlockId,
                    selection?.anchor.blockId, selection?.focus.blockId,
                    ...Array.from(this.#overlay.querySelectorAll('[data-record-owner]'), el => el.dataset.recordOwner),
                ];
            },
            renderers, isPrinting: false, custom: new Map(), databases: new Map(), revealed: new WeakSet(),
        };
        this.t = createTranslator(options.dictionary);
        this.#hostElement = host;
        this.#options = { ...options };
        this.#placeholderValue = options.placeholder ?? defaultPlaceholder;
        this.#readonly = options.readonly ?? false;
        const doc = options.doc === undefined
            ? createDoc()
            : parseDoc(options.doc);
        this.store = new EditorStore(doc, {
            ...(options.historyLimit === undefined ? {} : { historyLimit: options.historyLimit }),
        });
        this.root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
        this.root.replaceChildren();
        const theme = options.theme ?? 'light';
        this.#hostElement.dataset.theme = theme;
        installStyles(this.root, this.#bodyEvents.signal);
        const rootElement = el('div', 'nb-root');
        rootElement.dataset.theme = theme;
        this.#page = el('div', 'nb-page');
        const titleWrap = el('div', 'nb-title-wrap');
        this.#title = el('div', 'nb-title');
        this.#title.contentEditable = this.#readonly ? 'false' : 'true';
        this.#title.spellcheck = options.spellcheck ?? true;
        this.#title.setAttribute('role', 'textbox');
        this.#title.setAttribute('aria-label', this.t('Document title'));
        this.#title.dataset.placeholder = this.t('Untitled');
        titleWrap.append(this.#title);
        this.#body = el('div', 'nb-body');
        this.#body.tabIndex = -1;
        this.#body.contentEditable = this.#readonly ? 'false' : 'true';
        this.#body.spellcheck = options.spellcheck ?? true;
        this.#body.setAttribute('role', 'textbox');
        this.#body.setAttribute('aria-multiline', 'true');
        this.#body.setAttribute('aria-label', this.t('Document body'));
        this.#tail = el('div', 'nb-tail');
        this.#page.append(titleWrap, this.#body, this.#tail);
        const scroll = el('div', 'nb-scroll');
        scroll.append(this.#page);
        rootElement.append(scroll);
        this.#overlay = el('div', 'nb-overlay');
        rootElement.append(this.#overlay);
        this.root.append(rootElement);
        this.#menu = new Menu(this.root, this.#overlay, this.t, this.#isComposingKey);
        this.#toolbar = new Toolbar(this.t, this.#overlay, key => this.#toggleMark(key), () => this.#toggleLink(), align => this.#applyAlignment(align), (type, level) => this.#applyTurnInto(type, level), color => this.#applyHighlight(color), color => this.#applyTextColor(color));
        this.#linkPopover = new LinkPopover(this.#overlay, this.t);
        this.#syncTitle = bindTitleInput(this.#title, this.root, this.store);
        this.#bindTitle();
        this.#bindBody();
        const print = (enabled) => {
            if (this.#display.isPrinting === enabled)
                return;
            this.#display.isPrinting = enabled;
            this.#syncBody(this.doc.blocks, []);
            renderers.print?.(this.#viewIndex, enabled);
        };
        window.matchMedia('print').addEventListener('change', event => print(event.matches), { signal: this.#bodyEvents.signal });
        window.addEventListener('beforeprint', () => print(true), { signal: this.#bodyEvents.signal });
        window.addEventListener('afterprint', () => print(false), { signal: this.#bodyEvents.signal });
        this.#bindChrome();
        this.#syncBody(this.store.doc.blocks);
        this.#syncTitle();
        this.#unsubscribe = this.store.subscribe(change => this.#onStoreChange(change));
        this.#unsubscribeSelection = this.store.subscribeSelection(selection => {
            this.#lastSelection = selection;
        });
        this.#ready = true;
        if (options.collaboration)
            this.setCollaboration(options.collaboration);
        if (options.autofocus)
            this.focus();
    }
    #disconnect;
    #connectionVersion = 0;
    collaborationReady = Promise.resolve();
    setCollaboration(adapter) {
        const version = ++this.#connectionVersion;
        this.#disconnect?.();
        this.#disconnect = undefined;
        this.#page.inert = !!adapter;
        this.collaborationReady = adapter ? import('./collaboration.js').then(({ connect }) => {
            if (version !== this.#connectionVersion)
                return;
            const disconnect = connect(adapter, this.store, this.root, this.#overlay, (selection = this.store.selection, repaint) => {
                if (repaint)
                    this.#findView(repaint)?.renderRuns();
                this.#restoreSelection(selection, true);
            }, () => {
                const marks = this.#pendingMarks;
                this.#pendingMarks = undefined;
                return marks;
            });
            if (version === this.#connectionVersion)
                this.#disconnect = disconnect;
            else
                disconnect();
        }).finally(() => {
            if (version === this.#connectionVersion)
                this.#page.inert = false;
        }) : Promise.resolve();
        return this.collaborationReady;
    }
    get doc() {
        return this.store.doc;
    }
    get readonly() {
        return this.#readonly;
    }
    get isReady() {
        return this.#ready && !this.#page.inert;
    }
    get focusedBlockId() {
        return this.#focusedBlockId;
    }
    get placeholder() {
        return this.#placeholderValue;
    }
    setPlaceholder(value = defaultPlaceholder) {
        this.#placeholderValue = value;
        this.#syncPlaceholders();
    }
    get mentionProvider() {
        return this.#options.mentionProvider;
    }
    set mentionProvider(provider) {
        this.setMentionProvider(provider);
    }
    setMentionProvider(provider) {
        this.#options.mentionProvider = provider;
    }
    get pageProvider() {
        return this.#options.pageProvider;
    }
    set pageProvider(provider) {
        this.setPageProvider(provider);
    }
    setPageProvider(provider) {
        this.#options.pageProvider = provider;
    }
    get uploadImage() {
        return this.#options.uploadImage;
    }
    set uploadImage(handler) {
        this.setUploadImage(handler);
    }
    setUploadImage(handler) {
        this.#options.uploadImage = handler;
    }
    setMediaUrlSanitizer(sanitize) {
        if (sanitize === this.#options.sanitizeMediaUrl)
            return;
        if (sanitize)
            this.#options.sanitizeMediaUrl = sanitize;
        else
            delete this.#options.sanitizeMediaUrl;
        for (const view of this.#viewIndex.values())
            view.refreshMedia();
    }
    setMediaUrlBlockedHandler(handler) {
        if (handler)
            this.#options.onBlockedMediaUrl = handler;
        else
            delete this.#options.onBlockedMediaUrl;
    }
    mediaUrl(raw, kind, notify = false) {
        const sanitize = this.#options.sanitizeMediaUrl;
        return mediaUrl(raw, kind, sanitize, notify ? this.#options.onBlockedMediaUrl : undefined)
            ?? (!sanitize && !notify && raw ? '' : null);
    }
    #checkMedia = (raw, kind) => this.mediaUrl(raw, kind, true);
    getSelection() {
        return this.#currentSelection();
    }
    getSelectedBlockIds() {
        if (this.#selectedBlockIds.size === 0)
            return [];
        return flattenBlocks(this.store.doc.blocks)
            .filter(b => this.#selectedBlockIds.has(b.id))
            .map(b => b.id);
    }
    selectBlocks(ids) {
        const existing = new Set(flattenBlocks(this.store.doc.blocks).map(block => block.id));
        const valid = ids.filter(id => existing.has(id));
        if (valid.length === 0) {
            this.clearBlockSelection();
            return;
        }
        this.#setBlockSelection(valid, valid[0], valid[valid.length - 1], true);
    }
    clearBlockSelection() {
        if (this.#selectedBlockIds.size === 0 &&
            this.#selectedBlockEls.size === 0 &&
            this.#blockAnchorId === null &&
            this.#blockFocusId === null) {
            return;
        }
        this.#selectedBlockIds.clear();
        this.#blockAnchorId = null;
        this.#blockFocusId = null;
        this.#syncBlockSelection();
        this.#syncPlaceholders();
    }
    /** ---- public API ---- */
    /** Replace the renderer and return its disposer. Pass null to restore the fallback. */
    registerCustomBlock(type, render) {
        if (!isCustomBlockType(type))
            throw new TypeError('Expected a custom: block type');
        // Each registration owns its removal, even when the same function is reused.
        const entry = render && ((...args) => render(...args));
        if (entry)
            this.#display.custom.set(type, entry);
        else
            this.#display.custom.delete(type);
        for (const view of this.#viewIndex.values()) {
            if (view.block.type === type)
                view.renderCustomBlock();
        }
        return () => {
            if (entry && this.#display.custom.get(type) === entry)
                this.registerCustomBlock(type, null);
        };
    }
    registerSlashBlock(command) {
        // Snapshot each registration so even registering the same object twice has its own disposer.
        const { id, label, group, keywords } = command;
        const entry = { id, label, ...(group && { group }), ...(keywords && { keywords: [...keywords] }), create: () => command.create() };
        this.#slashBlocks.set(entry.id, entry);
        if (this.#slash)
            this.#menu.close();
        return () => {
            if (this.#slashBlocks.get(entry.id) !== entry)
                return;
            this.#slashBlocks.delete(entry.id);
            if (this.#slash)
                this.#menu.close();
        };
    }
    getDoc() {
        return this.store.doc;
    }
    getJSON(pretty = false) {
        return docToJSON(this.store.doc, pretty);
    }
    getMarkdown() {
        return blocksToMarkdown(this.store.doc, {
            resolveDatabase: this.#resolveDatabase,
        });
    }
    getHTML() {
        return blocksToHtml(this.store.doc.blocks, new DatabaseEvalContext(this.#resolveDatabase));
    }
    /** Stable fragment for linking to a block inside the host page. */
    getBlockLink(blockId) {
        return this.#viewIndex.has(blockId) || findBlock(this.store.doc.blocks, blockId)
            ? `#block-${encodeURIComponent(blockId)}`
            : null;
    }
    /**
     * Insert a reference to a page owned by the host. The editor stores only a
     * snapshot of the page metadata and never loads or embeds page content.
     */
    insertPageLink(page, options = {}) {
        if (this.#readonly)
            return null;
        const pageId = page.id.trim();
        if (!pageId)
            return null;
        const pageTitle = page.title.trim() || 'Untitled page';
        const pageIcon = page.icon?.trim();
        const block = createBlock('page', {
            props: {
                pageId,
                pageTitle,
                ...(pageIcon ? { pageIcon } : {}),
            },
        });
        const afterId = options.afterBlockId ??
            this.#focusedBlockId ??
            this.store.selection?.focus.blockId ??
            this.store.doc.blocks[this.store.doc.blocks.length - 1]?.id ??
            null;
        let next = afterId
            ? insertBlockRelative(this.store.doc, afterId, block, 'after')
            : this.store.doc;
        if (next === this.store.doc) {
            next = { ...this.store.doc, blocks: [...this.store.doc.blocks, block] };
        }
        this.#commit(next, this.store.selection);
        return block.id;
    }
    /** Re-render page reference cards and inline page chips after host metadata changes. */
    refreshPageLinks() {
        for (const view of this.#viewIndex.values())
            view.refreshPageLink();
        const resolve = (pageId) => this.pageInfo(pageId);
        refreshInlinePageChips(this.#body, resolve);
        refreshInlinePageChips(this.#overlay, resolve);
    }
    /** Insert an inline page link chip at the current text selection. */
    insertInlinePageLink(page) {
        if (this.#readonly)
            return false;
        const pageId = page.id.trim();
        if (!pageId)
            return false;
        const pageTitle = page.title.trim() || 'Untitled page';
        const pageIcon = page.icon?.trim();
        const selection = this.#currentSelection() ?? this.#lastSelection;
        let doc = this.store.doc;
        let point = null;
        if (selection) {
            if (!isCollapsed(selection)) {
                const deleted = applyDeletion(doc, selection);
                doc = deleted.doc;
                point = deleted.caret;
            }
            else {
                point = selection.focus;
            }
        }
        else if (this.#focusedBlockId) {
            const focused = findBlock(doc.blocks, this.#focusedBlockId);
            if (focused && isTextualBlock(focused)) {
                point = { blockId: focused.id, offset: runsLength(focused.text) };
            }
        }
        if (!point)
            return false;
        const block = findBlock(doc.blocks, point.blockId);
        if (!block || !isTextualBlock(block) || block.type === 'code')
            return false;
        const nextRuns = insertTextAt(block.text, point.offset, pageTitle, {
            page: {
                id: pageId,
                title: pageTitle,
                ...(pageIcon ? { icon: pageIcon } : {}),
            },
        });
        const next = replaceBlockText(doc, block.id, nextRuns);
        const caret = { blockId: block.id, offset: point.offset + pageTitle.length };
        this.#commit(next, caretSelection(caret));
        this.#focusBlock(block.id, caret.offset);
        return true;
    }
    get onOpenPage() {
        return this.#options.onOpenPage;
    }
    set onOpenPage(handler) {
        this.#options.onOpenPage = handler;
    }
    get resolvePage() {
        return this.#options.resolvePage;
    }
    set resolvePage(handler) {
        this.#options.resolvePage = handler;
        this.refreshPageLinks();
    }
    setDoc(doc, options = {}) {
        const parsed = parseDoc(doc);
        this.clearBlockSelection();
        this.#toolbarDismissedKey = null;
        this.#menu.close();
        this.#toolbar.hide();
        this.#slash = null;
        this.#mention = null;
        this.#pageLink = null;
        this.#syncTitle(true);
        this.#title.blur();
        this.store.replaceDoc(parsed, options);
        this.#syncBody(this.store.doc.blocks);
        this.#syncTitle();
    }
    focus(blockId, offset) {
        if (blockId) {
            this.#focusBlock(blockId, offset ?? 0);
            return;
        }
        const first = this.store.doc.blocks[0];
        if (first) {
            const length = runsLength(first.text);
            this.#focusBlock(first.id, offset ?? length);
        }
        else {
            this.#title.focus();
        }
    }
    blur() {
        this.root.activeElement?.blur();
    }
    focusTitle() {
        this.#title.focus();
        placeCaret(this.#title, 'end');
    }
    setReadonly(readonly) {
        if (this.#readonly === readonly)
            return;
        this.#readonly = readonly;
        if (readonly) {
            this.#drag?.cancel();
            this.#syncTitle(true);
        }
        if (!readonly)
            for (const state of this.#display.databases.values()) {
                state.view = null;
                state.groups.clear();
            }
        this.#hostElement.toggleAttribute('readonly', readonly);
        this.#title.contentEditable = readonly ? 'false' : 'true';
        this.#body.contentEditable = readonly ? 'false' : 'true';
        if (readonly) {
            this.#menu.close();
            this.#slash = null;
            this.#mention = null;
            this.#pageLink = null;
            this.#toolbar.hide();
            this.#linkPopover.hide();
        }
        for (const view of this.#views.values())
            view.setReadonly(readonly);
        this.#syncPlaceholders();
    }
    setRelationSync(onRelationSync) {
        this.#options.onRelationSync = onRelationSync;
    }
    setTheme(theme) {
        this.#options.theme = theme;
        this.#hostElement.dataset.theme = theme;
        const root = this.root.querySelector('.nb-root');
        if (root)
            root.dataset.theme = theme;
    }
    setTitle(title) {
        this.store.update(doc => (doc.title === title ? doc : { ...doc, title }), {
            history: false,
            source: 'set-title',
        });
        this.#syncTitle();
    }
    undo() {
        return this.#history(false);
    }
    redo() {
        return this.#history(true);
    }
    #history(redo) {
        const titleFocused = this.root.activeElement === this.#title;
        const changed = redo ? this.store.redo() : this.store.undo();
        if (changed) {
            if (titleFocused)
                this.focusTitle();
            else
                this.#restoreHistorySelection();
        }
        return changed;
    }
    #restoreHistorySelection() {
        const selection = this.store.selection;
        if (!selection)
            return;
        const anchorBlock = findBlock(this.store.doc.blocks, selection.anchor.blockId);
        const focusBlock = findBlock(this.store.doc.blocks, selection.focus.blockId);
        if (!focusBlock)
            return;
        if (focusBlock.type === 'table' && selection.anchor.blockId === selection.focus.blockId) {
            this.#focusBlock(focusBlock.id, 0);
            return;
        }
        if (!isTextualBlock(focusBlock) || (anchorBlock && !isTextualBlock(anchorBlock))) {
            this.#selectBlockRange(anchorBlock?.id ?? focusBlock.id, focusBlock.id);
            return;
        }
        this.#restoreSelection(selection, false);
    }
    insertMarkdown(markdown) {
        const result = markdownToBlocks(markdown);
        this.#insertBlocks(result.blocks);
    }
    [rebindScrollParent]() {
        for (const list of this.#display.windows)
            list.rebindParent();
    }
    destroy() {
        if (this.#destroyed)
            return;
        this.#destroyed = true;
        this.#unsubscribe();
        this.#unsubscribeSelection();
        this.setCollaboration(null);
        this.#bodyEvents.abort();
        this.#menu.close(false);
        this.#mention = null;
        this.#pageLink = null;
        this.#toolbar.hide();
        this.#linkPopover.hide();
        this.#drag?.cancel();
        this.clearBlockSelection();
        this.#selectedBlockEls.clear();
        this.#views.destroy();
        this.#viewIndex.clear();
        this.#syncedBlocks = null;
        this.#placeholderBlockId = null;
        this.store.destroy();
        this.root.replaceChildren();
    }
    /** ---- BlockHost ---- */
    setFocusedBlock(blockId) {
        this.#focusedBlockId = blockId;
    }
    registerView(view) {
        this.#viewIndex.set(view.id, view);
    }
    unregisterView(blockId) {
        this.#viewIndex.delete(blockId);
    }
    focusBlock(blockId, offset = 0) {
        this.#focusBlock(blockId, offset);
    }
    beforeInput(blockId, event) {
        if (this.#readonly) {
            event.preventDefault();
            return;
        }
        if (event.isComposing)
            return;
        const type = event.inputType;
        if (/^delete(Word|SoftLine|HardLine)/.test(type)) {
            const range = event.getTargetRanges?.()[0];
            const anchor = range && this.#pointForNode(range.startContainer, range.startOffset);
            const focus = range && this.#pointForNode(range.endContainer, range.endOffset);
            if (anchor && focus && anchor.blockId === blockId && focus.blockId === blockId && anchor.offset !== focus.offset) {
                event.preventDefault();
                const { doc, caret } = applyDeletion(this.doc, { anchor, focus });
                this.#commit(doc, caret && caretSelection(caret));
                return;
            }
        }
        switch (type) {
            case 'insertText':
                event.preventDefault();
                this.#insertText(blockId, event.data ?? '');
                return;
            case 'insertParagraph':
                event.preventDefault();
                this.#onEnter(blockId);
                return;
            case 'insertLineBreak':
                event.preventDefault();
                this.#insertText(blockId, '\n');
                return;
            case 'deleteContentBackward':
            case 'deleteWordBackward':
            case 'deleteSoftLineBackward':
            case 'deleteHardLineBackward':
            case 'deleteContentForward':
            case 'deleteWordForward':
            case 'deleteSoftLineForward':
            case 'deleteHardLineForward':
                event.preventDefault();
                this.#deleteAtCaret(blockId, type.endsWith('Backward'), type);
                return;
            case 'formatBold':
                event.preventDefault();
                this.#toggleMark('bold');
                return;
            case 'formatItalic':
                event.preventDefault();
                this.#toggleMark('italic');
                return;
            case 'formatUnderline':
                event.preventDefault();
                this.#toggleMark('underline');
                return;
            case 'formatStrikeThrough':
                event.preventDefault();
                this.#toggleMark('strike');
                return;
            case 'historyUndo':
                event.preventDefault();
                this.undo();
                return;
            case 'historyRedo':
                event.preventDefault();
                this.redo();
                return;
            case 'insertFromDrop':
                event.preventDefault();
                return;
            default:
                return;
        }
    }
    domInput(blockId) {
        if (this.#readonly)
            return;
        const view = this.#findView(blockId);
        if (!view)
            return;
        const textElement = view.textElement;
        if (!textElement)
            return;
        const runs = readRunsFromDom(textElement);
        if (plainText(runs) === plainText(view.block.text))
            return;
        const range = selectionRange(this.root);
        let offset = runsLength(runs);
        if (range && textElement.contains(range.startContainer)) {
            offset = domPointToOffset(textElement, range.startContainer, range.startOffset);
        }
        const caret = { blockId, offset };
        const next = replaceBlockText(this.store.doc, blockId, runs);
        this.#commit(next, caretSelection(caret), { mergeKey: `text:${blockId}` });
    }
    keyDown(blockId, event) {
        const mod = event.metaKey || event.ctrlKey;
        if (!this.#readonly && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
            event.preventDefault();
            this.openBlockMenu(blockId, this.#findView(blockId).element);
            return;
        }
        if (event.altKey && event.key === 'F10' && this.#toolbar.isVisible) {
            event.preventDefault();
            this.#toolbar.element.querySelector('button')?.focus();
            return;
        }
        if (event.key === 'Escape') {
            event.preventDefault();
            this.#setBlockSelection([blockId], blockId, blockId);
            return;
        }
        if (mod && event.key.toLowerCase() === 'a') {
            event.preventDefault();
            this.#selectAllInBlock(blockId);
            return;
        }
        if (this.#virtual && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            this.#syncBody(this.doc.blocks, [blockId]);
        }
        if (this.#readonly)
            return;
        const selection = this.#currentSelection();
        const block = this.#findView(blockId)?.block ?? findBlock(this.store.doc.blocks, blockId);
        const offset = selection ? offsetInSelection(blockId, selection) : 0;
        const length = block ? runsLength(block.text) : 0;
        if (handleHistoryKey(event, redo => this.#history(redo)))
            return;
        if (mod && event.shiftKey) {
            const key = event.key.toLowerCase();
            const alignment = {
                l: 'left',
                e: 'center',
                r: 'right',
            };
            const target = alignment[key];
            if (target) {
                event.preventDefault();
                this.#applyAlignment(target);
                return;
            }
        }
        if (mod && !event.altKey) {
            const key = event.key.toLowerCase();
            if (key === 'b' || key === 'i' || key === 'u' || key === 'e') {
                event.preventDefault();
                const mark = key === 'b' ? 'bold' : key === 'i' ? 'italic' : key === 'u' ? 'underline' : 'code';
                this.#toggleMark(mark);
                return;
            }
            if (key === 'k') {
                event.preventDefault();
                this.#toggleLink();
                return;
            }
            if (event.shiftKey && key === 's') {
                event.preventDefault();
                this.#toggleMark('strike');
                return;
            }
            if (event.key === 'Enter') {
                event.preventDefault();
                this.#insertParagraphAfter(blockId);
                return;
            }
            if (event.shiftKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                event.preventDefault();
                this.#moveBlockVertically(blockId, event.key === 'ArrowUp' ? 'before' : 'after');
                return;
            }
        }
        if (mod && event.altKey) {
            if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault();
                this.#moveBlockVertically(blockId, event.key === 'ArrowUp' ? 'before' : 'after');
                return;
            }
            const key = event.key;
            const map = {
                '0': { type: 'paragraph' },
                '1': { type: 'heading', level: 1 },
                '2': { type: 'heading', level: 2 },
                '3': { type: 'heading', level: 3 },
                '4': { type: 'heading', level: 4 },
                '5': { type: 'heading', level: 5 },
                '6': { type: 'heading', level: 6 },
                '8': { type: 'bulleted' },
                '9': { type: 'numbered' },
                c: { type: 'code' },
            };
            const target = map[key.toLowerCase()];
            if (target) {
                event.preventDefault();
                this.#convertBlock(blockId, target.type, target.level ? { level: target.level } : {});
                return;
            }
        }
        if (event.key === 'Tab') {
            event.preventDefault();
            if (block?.type === 'code') {
                if (!event.shiftKey)
                    this.#insertText(blockId, '  ');
                return;
            }
            if (event.shiftKey)
                this.#dedent(blockId);
            else
                this.#indent(blockId);
            return;
        }
        if (mod && event.key === 'Backspace' && !offset && selection && isCollapsed(selection)) {
            event.preventDefault();
            this.#dedentToRoot(blockId);
            return;
        }
        if (event.key === 'Backspace' && !mod) {
            if (selection && !isCollapsed(selection)) {
                event.preventDefault();
                this.#deleteSelection();
                return;
            }
            if (offset === 0) {
                event.preventDefault();
                this.#deleteAtCaret(blockId, true);
            }
            return;
        }
        if (event.key === 'Delete' && !mod) {
            if (selection && !isCollapsed(selection)) {
                event.preventDefault();
                this.#deleteSelection();
                return;
            }
            if (offset >= length) {
                event.preventDefault();
                this.#deleteAtCaret(blockId, false);
            }
            return;
        }
        if (event.key === 'ArrowUp' && !event.shiftKey && offset === 0) {
            const previous = this.#adjacentTextBlock(blockId, -1);
            if (previous) {
                event.preventDefault();
                this.#focusBlock(previous.id, runsLength(previous.text));
            }
            return;
        }
        if (event.key === 'ArrowDown' && !event.shiftKey && offset >= length) {
            const next = this.#adjacentTextBlock(blockId, 1);
            if (next) {
                event.preventDefault();
                this.#focusBlock(next.id, 0);
            }
            return;
        }
    }
    paste(blockId, event) {
        if (this.#readonly)
            return;
        const image = Array.from(event.clipboardData?.files ?? []).find(file => file.type.startsWith('image/'));
        if (image) {
            // Never let the browser insert a native <img> the model cannot see.
            event.preventDefault();
            if (this.#options.uploadImage)
                void this.#uploadImage(blockId, image);
            return;
        }
        event.preventDefault();
        const code = this.#findView(blockId)?.block.type === 'code';
        const text = code && event.clipboardData?.getData('text/plain');
        if (text) {
            this.#insertText(blockId, text.replace(/\r\n?/gu, '\n'), null);
            return;
        }
        const payload = readClipboardPayload(event, !!this.#options.sanitizeMediaUrl);
        if (!payload)
            return;
        if (code) {
            this.#insertText(blockId, blocksToPlainText(payload.blocks), null);
            return;
        }
        if (payload.inline && payload.blocks.length === 1 && payload.blocks[0]?.type === 'paragraph') {
            const text = plainText(payload.blocks[0].text);
            this.#insertText(blockId, text);
            return;
        }
        this.#insertBlocks(payload.blocks);
    }
    copy(event, cut) {
        const selection = this.#currentSelection();
        if (!selection)
            return;
        if (isCollapsed(selection))
            return;
        const blocks = selectionBlocks(this.store.doc.blocks, selection);
        if (blocks.length === 0)
            return;
        event.preventDefault();
        this.#copyBlocksToEvent(event, blocks);
        if (cut && !this.#readonly) {
            this.#deleteSelection();
        }
    }
    toggleTodo(blockId) {
        if (this.#readonly)
            return;
        this.#commit(toggleChecked(this.store.doc, blockId), this.store.selection);
    }
    #databaseListeners = new Set();
    #databaseBlocks;
    #databaseIndex = new Map();
    #localDatabases(blocks = this.doc.blocks) {
        if (this.#databaseBlocks !== blocks) {
            this.#databaseBlocks = blocks;
            this.#databaseIndex = documentDatabases(blocks);
        }
        return this.#databaseIndex;
    }
    #resolveDatabase = this.resolveDatabase.bind(this);
    resolveDatabase(id, pageId) {
        return ((!pageId ? this.#localDatabases().get(id) : undefined) ??
            this.#options.resolveDatabase?.(id, pageId));
    }
    async databaseTargets(query) {
        const local = [...this.#localDatabases()].map(([databaseId, data]) => ({ databaseId, title: data.title || databaseId }));
        const matches = local.filter(t => t.title.toLowerCase().includes(query.toLowerCase()));
        try {
            return [
                ...matches,
                ...((await this.#options.databaseProvider?.(query)) ?? []),
            ];
        }
        catch {
            return matches;
        }
    }
    observeDatabases(fn) {
        this.#databaseListeners.add(fn);
        return () => {
            this.#databaseListeners.delete(fn);
        };
    }
    /** Call after the host replaces a resolved external database snapshot. */
    refreshDatabases() {
        for (const fn of this.#databaseListeners)
            fn();
    }
    updateDatabase(blockId, data, options = {}) {
        if (this.#readonly)
            return;
        const before = this.#localDatabases().get(blockId);
        if (!before)
            return;
        data = storedDatabase(data);
        const next = updateDatabaseRelations(this.doc, blockId, before, this.#options.sanitizeMediaUrl ? sanitizeDatabaseMedia(data, this.#checkMedia, before) : data);
        this.store.update(() => next, {
            ...(options.mergeKey ? { mergeKey: options.mergeKey } : {}),
            source: 'database',
        });
    }
    undoDatabase() {
        this.store.undo();
    }
    redoDatabase() {
        this.store.redo();
    }
    undoTable() {
        this.store.undo();
    }
    redoTable() {
        this.store.redo();
    }
    focusAfterTableHistory(blockId) {
        if (findBlock(this.store.doc.blocks, blockId)) {
            this.#focusBlock(blockId, 0);
        }
        else {
            this.#restoreSelection(this.store.selection, false);
        }
    }
    leaveGrid(blockId, backwards) {
        const target = this.#adjacentTextBlock(blockId, backwards ? -1 : 1);
        if (!target)
            return false;
        this.#focusBlock(target.id, backwards ? runsLength(target.text) : 0);
        return true;
    }
    focusAfterBlock(blockId) {
        const next = this.#adjacentTextBlock(blockId, 1);
        if (next) {
            this.#focusBlock(next.id, 0);
            return;
        }
        if (this.#readonly)
            return;
        const { doc, block } = appendParagraphAfter(this.store.doc, blockId);
        const caret = { blockId: block.id, offset: 0 };
        this.#commit(doc, caretSelection(caret));
        this.#focusBlock(block.id, 0);
    }
    updateTable(blockId, data, options = {}) {
        if (this.#readonly)
            return;
        const next = updateBlock(this.store.doc, blockId, block => ({
            ...block,
            props: { ...block.props, table: data },
        }));
        this.store.update(() => next, {
            ...(options.mergeKey ? { mergeKey: options.mergeKey } : {}),
            source: 'table',
        });
    }
    setImage(blockId, patch) {
        if (this.#readonly)
            return;
        if (patch.src && this.#options.sanitizeMediaUrl) {
            const src = this.#checkMedia(patch.src, 'image');
            if (!src)
                return;
            patch = { ...patch, src };
        }
        const next = setImageProps(this.store.doc, blockId, patch);
        this.#commit(next, this.store.selection);
        if (patch.src) {
            const view = this.#views.get(blockId);
            view?.focusImageCaption();
        }
    }
    async #uploadImage(blockId, file, replaceIds) {
        const upload = this.#options.uploadImage;
        if (!upload || this.#readonly)
            return;
        const epoch = this.#docEpoch;
        try {
            const result = await upload(file);
            if (this.#destroyed || this.#readonly || epoch !== this.#docEpoch)
                return;
            if (!findBlock(this.store.doc.blocks, blockId))
                return;
            const raw = typeof result === 'string' ? result : result.src;
            const src = this.#options.sanitizeMediaUrl ? this.#checkMedia(raw ?? '', 'image') : raw;
            if (!src)
                return;
            const alt = typeof result === 'string' ? undefined : result.alt;
            const caption = typeof result === 'string' ? undefined : result.caption;
            const block = createBlock('image', {
                props: {
                    src,
                    ...(alt ? { alt } : {}),
                    ...(caption ? { caption } : {}),
                },
            });
            let next = insertBlockRelative(this.store.doc, blockId, block, 'after');
            if (replaceIds && replaceIds.size > 0) {
                next = removeBlocks(next, replaceIds).doc;
                this.clearBlockSelection();
                const point = { blockId: block.id, offset: 0 };
                this.#commit(next, caretSelection(point), { restore: false });
            }
            else {
                this.#commit(next, this.store.selection);
            }
            this.#findView(block.id)?.focusImageCaption();
        }
        catch {
            // Host upload failures leave the document untouched.
        }
    }
    pageInfo(pageId) {
        return this.#options.resolvePage?.(pageId) ?? null;
    }
    openPage(pageId) {
        if (pageId)
            this.#options.onOpenPage?.(pageId);
    }
    setCodeLanguage(blockId, language) {
        if (this.#readonly)
            return;
        this.#commit(setCodeLanguage(this.store.doc, blockId, language), this.store.selection);
    }
    setCalloutTone(blockId, tone) {
        if (this.#readonly)
            return;
        this.#commit(setCalloutTone(this.store.doc, blockId, tone), this.store.selection);
    }
    openBlockMenu(blockId, anchor) {
        const block = findBlock(this.store.doc.blocks, blockId);
        if (!block)
            return;
        const items = buildBlockMenuItems({
            t: this.t,
            block,
            getDoc: () => this.store.doc,
            pointFromCaret: () => this.#pointFromCaret(blockId),
            commit: (next, caret) => this.#commit(next, caret),
            focusBlock: (id, offset) => this.#focusBlock(id, offset),
            copyBlock: offset => this.#copyBlockToClipboard(blockId, offset),
            copyMarkdown: () => this.#copyMarkdown([block]),
            copyLink: () => this.#copyBlockLink(blockId),
            deleteBlock: () => this.#deleteBlock(blockId),
        });
        const rect = anchor instanceof Element
            ? rectAnchor(anchor.getBoundingClientRect())
            : { x: anchor.left, y: anchor.top, ...anchor };
        this.#menu.open({
            items,
            anchor: rect,
            width: 300,
        });
    }
    #openMultiBlockMenu(anchor) {
        const blocks = selectedTopLevelBlocks(this.store.doc.blocks, this.#selectedBlockIds);
        if (blocks.length === 0)
            return;
        const items = buildMultiBlockMenuItems({
            t: this.t,
            count: blocks.length,
            copyBlocks: () => writeBlocksToClipboard(blocks, this.#resolveDatabase),
            copyMarkdown: () => this.#copyMarkdown(blocks),
            duplicateBlocks: () => this.#duplicateSelectedBlocks(),
            deleteBlocks: () => this.#deleteSelectedBlocks(),
        });
        this.#menu.open({
            items,
            anchor: { x: anchor.left, y: anchor.top, ...anchor },
            width: 260,
        });
    }
    addBlockAfter(blockId) {
        if (this.#readonly)
            return;
        const { doc, block } = appendParagraphAfter(this.store.doc, blockId);
        this.#commit(doc, caretSelection({ blockId: block.id, offset: 0 }));
        this.#focusBlock(block.id, 0);
    }
    beginDrag(blockId, event, handle) {
        if (this.#readonly)
            return;
        this.#drag?.cancel();
        this.#drag = startBlockDrag(event, handle, blockId, this.#overlay, {
            start: () => this.#menu.close(),
            canDrop: target => {
                const blocks = this.doc.blocks;
                const sources = this.#selectedBlockIds.has(blockId)
                    ? selectedTopLevelBlocks(blocks, this.#selectedBlockIds)
                    : [findBlock(blocks, blockId)];
                return !sources.some(block => block && findBlock([block], target));
            },
            finish: (target, position) => {
                this.#drag = null;
                if (this.#readonly || !position)
                    return;
                if (position === 'click') {
                    this.#setBlockSelection([blockId], blockId, blockId, false);
                    this.openBlockMenu(blockId, handle);
                }
                else if (this.#selectedBlockIds.has(blockId) && this.#selectedBlockIds.size > 1) {
                    const next = moveBlocks(this.doc, this.#selectedBlockIds, target, position);
                    if (next !== this.doc) {
                        this.#commit(next, null);
                        this.#syncBlockSelection();
                    }
                }
                else {
                    const next = moveBlock(this.doc, blockId, target, position);
                    if (next === this.doc)
                        return;
                    this.#commit(next, caretSelection({ blockId, offset: 0 }));
                    this.#focusBlock(blockId, 0);
                }
            },
        });
    }
    selectionChanged() {
        this.#handleSelectionChange();
    }
    /** ---- internals ---- */
    #isNestedField(target) {
        if (!(target instanceof Node))
            return false;
        const element = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
        return Boolean(element?.closest('.nb-custom, .nb-caption, .nb-db, .nb-image-placeholder, .nb-page-link, .nb-table, input, textarea, select'));
    }
    #activeBlockId(target) {
        const selection = this.#currentSelection();
        if (selection)
            return selection.focus.blockId;
        const element = target instanceof Node ? closestElement(target, '.nb-block') : null;
        return element?.dataset.blockId ?? this.#focusedBlockId;
    }
    #blockIdFromTarget(target) {
        const element = target instanceof Node ? closestElement(target, '.nb-block') : null;
        return element?.dataset.blockId ?? null;
    }
    #nearestBlock(clientY) {
        let bestId = null;
        let bestDistance = Number.POSITIVE_INFINITY;
        for (const [id, view] of this.#views) {
            const rect = view.element.getBoundingClientRect();
            const distance = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
            if (distance < bestDistance) {
                bestDistance = distance;
                bestId = id;
            }
        }
        return bestId;
    }
    #bindBody() {
        const body = this.#body;
        const signal = this.#bodyEvents.signal;
        body.addEventListener('keydown', event => {
            if (this.#isComposingKey(event))
                return;
            if (event.target instanceof HTMLElement && event.target.matches('.nb-m-page')) {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    this.openPage(event.target.dataset.pageId);
                }
                return;
            }
            if (event.key === 'Escape' && event.target instanceof Element && event.target.closest('.nb-page-link')) {
                const blockId = this.#blockIdFromTarget(event.target);
                if (blockId) {
                    event.preventDefault();
                    this.#setBlockSelection([blockId], blockId, blockId);
                }
                return;
            }
            if (this.#isNestedField(event.target))
                return;
            if (this.#virtual && !event.altKey && !event.isComposing && (event.ctrlKey || event.metaKey) &&
                (event.key === 'Home' || event.key === 'End')) {
                const blocks = visibleBlocks(this.doc.blocks, this.#display.revealed);
                const end = event.key === 'End';
                const target = end ? blocks.at(-1) : blocks[0];
                if (!target)
                    return;
                event.preventDefault();
                const anchor = event.shiftKey ? this.#currentSelection()?.anchor : undefined;
                if (this.#selectedBlockIds.size || !isTextualBlock(target)) {
                    this.#selectBlockRange((event.shiftKey && (this.#blockAnchorId ?? anchor?.blockId)) || target.id, target.id);
                }
                else {
                    const focus = { blockId: target.id, offset: end ? runsLength(target.text) : 0 };
                    this.#restoreSelection({ anchor: anchor ?? focus, focus });
                }
                return;
            }
            if (this.#selectedBlockIds.size > 0) {
                this.#onBlockSelectionKeyDown(event);
                return;
            }
            const blockId = this.#activeBlockId(event.target);
            if (blockId)
                this.keyDown(blockId, event);
        }, { signal });
        body.addEventListener('beforeinput', event => {
            if (this.#isNestedField(event.target))
                return;
            if (this.#selectedBlockIds.size > 0) {
                event.preventDefault();
                return;
            }
            const blockId = this.#activeBlockId(event.target);
            if (blockId)
                this.beforeInput(blockId, event);
        }, { signal });
        body.addEventListener('input', event => {
            if (this.#isNestedField(event.target) || this.#composing)
                return;
            const blockId = this.#activeBlockId(event.target);
            if (blockId)
                this.domInput(blockId);
        }, { signal });
        body.addEventListener('compositionstart', event => {
            if (this.#isNestedField(event.target))
                return;
            if (this.#readonly)
                return;
            this.#composing = true;
            const selection = this.#currentSelection();
            this.#compositionRange = selection;
            // Keep the native IME inside one editing node. The model owns the
            // original range until confirmation, including the text after it.
            if (selection && selection.anchor.blockId !== selection.focus.blockId) {
                const range = blockRange(this.doc.blocks, selection);
                if (range) {
                    this.#restoreSelection(caretSelection(range.start), true);
                }
            }
            this.#compositionBlockId = this.#activeBlockId(null);
            this.#syncPlaceholders();
        }, { signal });
        body.addEventListener('compositionend', event => {
            if (!this.#composing || this.#isNestedField(event.target))
                return;
            this.#composing = false;
            const blockId = this.#compositionBlockId ?? this.#activeBlockId(null);
            this.#compositionBlockId = null;
            const range = this.#compositionRange;
            this.#compositionRange = null;
            if (range && !event.data) {
                this.#pendingMarks = undefined;
                this.#findView(range.anchor.blockId)?.renderRuns();
                this.#restoreSelection(range, true);
            }
            else if (range && (this.#pendingMarks || range.anchor.blockId !== range.focus.blockId)) {
                this.#restoreSelection(range, true);
                this.#insertText(range.anchor.blockId, event.data, range);
            }
            else if (blockId)
                this.domInput(blockId);
            this.#syncSlashMenu();
            this.#syncPlaceholders();
        }, { signal });
        body.addEventListener('focusout', () => {
            queueMicrotask(() => this.#syncPlaceholders());
        }, { signal });
        body.addEventListener('paste', event => {
            if (this.#isNestedField(event.target))
                return;
            if (this.#selectedBlockIds.size > 0) {
                this.#pasteInBlockSelection(event);
                return;
            }
            const blockId = this.#activeBlockId(event.target);
            if (blockId)
                this.paste(blockId, event);
        }, { signal });
        for (const type of ['copy', 'cut']) {
            body.addEventListener(type, event => {
                if (this.#isNestedField(event.target))
                    return;
                if (this.#selectedBlockIds.size > 0)
                    this.#copySelectedBlocks(event, type === 'cut');
                else
                    this.copy(event, type === 'cut');
            }, { signal });
        }
        body.addEventListener('focusin', event => {
            const target = event.target instanceof Node ? event.target : null;
            const pageLink = target ? closestElement(target, '.nb-page-link') : null;
            if (this.#selectedBlockIds.size > 0 && (pageLink || this.#isNestedField(event.target))) {
                this.clearBlockSelection();
            }
            if (pageLink) {
                const pageBlock = closestElement(pageLink, '.nb-block');
                if (pageBlock?.dataset.blockId)
                    this.setFocusedBlock(pageBlock.dataset.blockId);
                return;
            }
            if (this.#isNestedField(event.target))
                return;
            const element = closestElement(event.target, '.nb-block');
            const blockId = element?.dataset.blockId;
            if (blockId)
                this.setFocusedBlock(blockId);
            this.selectionChanged();
        }, { signal });
        body.addEventListener('click', event => {
            const target = event.target instanceof Element ? event.target : null;
            if (!target)
                return;
            const add = target.closest('.nb-add');
            if (add) {
                const blockId = add.closest('.nb-block')?.dataset.blockId;
                if (blockId) {
                    event.preventDefault();
                    event.stopPropagation();
                    this.addBlockAfter(blockId);
                }
                return;
            }
            if (this.#handleInlineNavClick(target, event))
                return;
            const link = target.closest('[data-link]');
            if (link && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                const href = safeHref(link.dataset.link);
                if (href)
                    window.open(href, '_blank', 'noopener,noreferrer');
            }
            if (target.closest('.nb-text')) {
                this.clearBlockSelection();
                return;
            }
            const row = target.closest('.nb-row');
            if (!row)
                return;
            if (target.closest('button, input, select, textarea, .nb-custom :focus, .nb-text, .nb-caption, .nb-db, .nb-table')) {
                return;
            }
            const blockId = row.closest('.nb-block')?.dataset.blockId;
            if (!blockId)
                return;
            const block = this.#findView(blockId)?.block;
            if ((block && isCustomBlockType(block.type)) || block?.type === 'divider' || (block?.type === 'image' && Boolean(block.props.src))) {
                if (event.shiftKey) {
                    const anchor = this.#blockAnchorId ?? this.#focusedBlockId ?? blockId;
                    this.#selectBlockRange(anchor, blockId);
                }
                else if (event.metaKey || event.ctrlKey) {
                    this.#toggleBlockInSelection(blockId);
                }
                else {
                    this.#setBlockSelection([blockId], blockId, blockId);
                }
                return;
            }
            this.clearBlockSelection();
            this.focusBlock(blockId, 0);
        }, { signal });
        body.addEventListener('pointerdown', event => {
            if (event.button === 2)
                return;
            const target = event.target instanceof Element ? event.target : null;
            const drag = target?.closest('.nb-drag');
            if (drag) {
                const blockId = drag.closest('.nb-block')?.dataset.blockId;
                if (blockId) {
                    if (event.shiftKey) {
                        event.preventDefault();
                        const anchor = this.#blockAnchorId ?? this.#focusedBlockId ?? blockId;
                        this.#selectBlockRange(anchor, blockId);
                        return;
                    }
                    if (event.metaKey || event.ctrlKey) {
                        event.preventDefault();
                        this.#toggleBlockInSelection(blockId);
                        return;
                    }
                    if (!this.#readonly) {
                        event.preventDefault();
                        this.beginDrag(blockId, event, drag);
                    }
                }
                return;
            }
            if (target?.closest('.nb-text')) {
                this.clearBlockSelection();
            }
            if (this.#isNestedField(event.target))
                return;
            if (closestElement(event.target, '.nb-block'))
                return;
            const nearest = this.#nearestBlock(event.clientY);
            if (nearest) {
                event.preventDefault();
                this.#focusBlock(nearest, 0);
            }
        }, { signal });
        body.addEventListener('contextmenu', event => {
            if (this.#readonly || event.shiftKey)
                return;
            const target = event.target instanceof Element ? event.target : null;
            if (!target)
                return;
            if (target.closest('.nb-table, .nb-db, .nb-caption, .nb-image-placeholder, input, textarea, select')) {
                return;
            }
            const blockId = target.closest('.nb-block')?.dataset.blockId;
            if (!blockId)
                return;
            event.preventDefault();
            this.#toolbar.hide();
            this.#linkPopover.hide();
            const anchor = pointAnchor(event.clientX, event.clientY);
            if (this.#selectedBlockIds.size > 1 && this.#selectedBlockIds.has(blockId)) {
                this.#openMultiBlockMenu(anchor);
                return;
            }
            this.#setBlockSelection([blockId], blockId, blockId, false);
            this.openBlockMenu(blockId, anchor);
        }, { signal });
        body.addEventListener('dragstart', event => {
            if (this.#isNestedField(event.target))
                return;
            event.preventDefault();
        }, { signal });
        body.addEventListener('dragover', event => {
            const types = Array.from(event.dataTransfer?.types ?? []);
            if (!types.includes('Files'))
                return;
            event.preventDefault();
            if (!this.#readonly &&
                this.#options.uploadImage &&
                event.dataTransfer) {
                event.dataTransfer.dropEffect = 'copy';
            }
        }, { signal });
        body.addEventListener('drop', event => {
            const file = Array.from(event.dataTransfer?.files ?? []).find(item => item.type.startsWith('image/'));
            if (file) {
                event.preventDefault();
                if (this.#readonly || !this.#options.uploadImage)
                    return;
                const blockId = this.#blockIdFromTarget(event.target) ??
                    this.#nearestBlock(event.clientY) ??
                    this.#activeBlockId(null);
                if (blockId)
                    void this.#uploadImage(blockId, file);
                return;
            }
            event.preventDefault();
        }, { signal });
    }
    #bindTitle() {
        const title = this.#title;
        title.addEventListener('keydown', event => {
            if (this.#isComposingKey(event))
                return;
            if (handleHistoryKey(event, redo => this.#history(redo)))
                return;
            if (event.key === 'Enter') {
                event.preventDefault();
                this.focus();
            }
            else if (event.key === 'ArrowDown') {
                const selection = selectionEndpoints(this.root);
                if (selection?.anchorNode && title.contains(selection.anchorNode)) {
                    const text = title.textContent ?? '';
                    const offset = domPointToOffset(title, selection.anchorNode, selection.anchorOffset);
                    if (offset >= text.length) {
                        event.preventDefault();
                        this.focus();
                    }
                }
            }
        });
        title.addEventListener('paste', event => {
            event.preventDefault();
            const text = event.clipboardData?.getData('text/plain') ?? '';
            document.execCommand('insertText', false, text.replace(/\r?\n/gu, ' '));
        });
        title.addEventListener('focus', () => {
            this.clearBlockSelection();
            this.#focusedBlockId = null;
            this.#toolbar.hide();
            this.#syncPlaceholders();
        });
    }
    #handleInlineNavClick(target, event) {
        const inlinePage = target.closest('.nb-m-page');
        if (inlinePage) {
            const pageId = inlinePage.dataset.pageId;
            if (pageId) {
                event.preventDefault();
                event.stopPropagation();
                this.openPage(pageId);
            }
            return true;
        }
        const link = target.closest('[data-link]');
        if (!link)
            return false;
        const href = safeHref(link.dataset.link);
        if (href?.startsWith('#block-')) {
            event.preventDefault();
            event.stopPropagation();
            const blockId = decodeURIComponent(href.slice('#block-'.length));
            if (this.#viewIndex.has(blockId) || findBlock(this.store.doc.blocks, blockId)) {
                this.#focusBlock(blockId, 0);
            }
            return true;
        }
        if (href?.startsWith('#page-')) {
            event.preventDefault();
            event.stopPropagation();
            const raw = href.slice('#page-'.length);
            let pageId = raw;
            try {
                pageId = decodeURIComponent(raw);
            }
            catch {
                // Keep raw fragment if malformed.
            }
            if (pageId)
                this.openPage(pageId);
            return true;
        }
        return false;
    }
    #bindChrome() {
        const signal = this.#bodyEvents.signal;
        const capture = { capture: true, signal };
        this.#overlay.addEventListener('click', event => {
            const target = event.target instanceof Element ? event.target : null;
            if (target)
                this.#handleInlineNavClick(target, event);
        }, { signal });
        document.addEventListener('selectionchange', this.#onDocumentSelection, { signal });
        this.root.addEventListener('pointerup', this.#onDocumentSelection, capture);
        this.root.addEventListener('keyup', this.#onDocumentSelection, capture);
        window.addEventListener('scroll', this.#onViewportChange, capture);
        window.addEventListener('resize', this.#onViewportChange, { signal });
        window.addEventListener('keydown', this.#onWindowKeyDown, capture);
        this.#tail.addEventListener('mousedown', event => {
            if (this.#readonly)
                return;
            event.preventDefault();
            const blocks = this.store.doc.blocks;
            const last = blocks[blocks.length - 1];
            if (!last) {
                const block = createBlock('paragraph');
                this.#commit({ ...this.store.doc, blocks: [block] }, caretSelection({ blockId: block.id, offset: 0 }));
                this.#focusBlock(block.id, 0);
                return;
            }
            if (!isTextualBlock(last)) {
                const { doc, block } = appendParagraphAfter(this.store.doc, last.id);
                const caret = { blockId: block.id, offset: 0 };
                this.#commit(doc, caretSelection(caret));
                this.#focusBlock(block.id, 0);
                return;
            }
            const lastText = flattenBlocks(blocks).reverse().find(isTextualBlock);
            if (lastText)
                this.#focusBlock(lastText.id, runsLength(lastText.text));
        });
    }
    #onStoreChange(change) {
        if (this.#destroyed)
            return;
        if (change.source === 'replace') {
            this.#drag?.cancel();
            this.#composing = false;
            this.#compositionBlockId = this.#compositionRange = null;
            this.#display.databases.clear();
            this.#display.revealed = new WeakSet();
            this.#docEpoch += 1;
            this.clearBlockSelection();
        }
        this.#syncBody(change.doc.blocks, undefined, change.source !== 'replace');
        if (this.#display.databases.size) {
            const local = this.#localDatabases();
            for (const id of this.#display.databases.keys())
                if (!local.has(id))
                    this.#display.databases.delete(id);
        }
        this.refreshDatabases();
        const sync = this.#options.onRelationSync;
        if (sync && change.source !== 'replace' && change.source !== 'remote') {
            const before = documentDatabases(change.previous.blocks), after = this.#localDatabases();
            for (const id of new Set([...before.keys(), ...after.keys()])) {
                if (before.get(id) === after.get(id))
                    continue;
                for (const delta of relationChanges(id, before.get(id), after.get(id)))
                    if (delta.target.pageId ||
                        (!before.has(delta.target.databaseId) && !after.has(delta.target.databaseId)))
                        sync(delta);
            }
        }
        if (change.source !== 'replace' && this.#selectedBlockIds.size > 0) {
            const existing = new Set(flattenBlocks(change.doc.blocks).map(block => block.id));
            for (const id of this.#selectedBlockIds) {
                if (!existing.has(id))
                    this.#selectedBlockIds.delete(id);
            }
            if (this.#blockAnchorId && !existing.has(this.#blockAnchorId)) {
                this.#blockAnchorId = this.#selectedBlockIds.values().next().value ?? null;
            }
            if (this.#blockFocusId && !existing.has(this.#blockFocusId)) {
                const remaining = Array.from(this.#selectedBlockIds);
                this.#blockFocusId = remaining[remaining.length - 1] ?? null;
            }
            this.#syncBlockSelection();
        }
        this.#syncTitle();
        this.#syncPlaceholders();
        this.#options.onChange?.(change.doc, { source: change.source });
    }
    #syncBody(blocks, pins, preserveState = true) {
        if (blocks !== this.#syncedBlocks) {
            this.#syncedBlocks = blocks;
            this.#views.syncBlocks(this, this.#body, blocks, 0, this.#display, preserveState);
        }
        // Revealing a parent can register another window containing the requested child.
        if (pins)
            for (const list of this.#display.windows) {
                if (!pins.length || pins.some(id => list.has(id)))
                    list.refresh(pins);
            }
    }
    /** Reveal a block (including a nested block) without changing the selection. */
    scrollToBlock(blockId) {
        if (this.#virtual)
            this.#syncBody(this.doc.blocks, [blockId]);
        const view = this.#findView(blockId);
        let ancestor = view?.element.parentElement?.closest('.nb-block[data-collapsed="true"]');
        while (ancestor) {
            this.#display.revealed.add(this.#viewIndex.get(ancestor.dataset.blockId).block.props);
            delete ancestor.dataset.collapsed;
            ancestor = ancestor.parentElement?.closest('.nb-block[data-collapsed="true"]');
        }
        view?.element.scrollIntoView({ block: 'nearest' });
        return !!view;
    }
    #syncPlaceholders() {
        const selection = this.#readonly || this.#composing || this.#selectedBlockIds.size > 0
            ? null
            : this.#currentSelection();
        const activeId = selection && isCollapsed(selection) ? selection.focus.blockId : null;
        const activeView = activeId ? this.#findView(activeId) : null;
        const nextText = activeView && runsLength(activeView.block.text) === 0
            ? this.#placeholderFor(activeView.block)
            : '';
        const nextId = nextText ? activeId : null;
        if (this.#placeholderBlockId && this.#placeholderBlockId !== nextId) {
            this.#findView(this.#placeholderBlockId)?.setPlaceholder('');
        }
        if (nextId && activeView) {
            activeView.setPlaceholder(nextText);
        }
        this.#placeholderBlockId = nextId;
    }
    #placeholderFor(block) {
        if (block.type === 'paragraph')
            return this.placeholder;
        if (block.type === 'heading')
            return this.t(`Heading ${block.props.level ?? 1}`);
        return '';
    }
    #findView(blockId) {
        return this.#viewIndex.get(blockId) ?? null;
    }
    #focusBlock(blockId, offset) {
        if (this.#virtual)
            this.scrollToBlock(blockId);
        const view = this.#findView(blockId);
        const block = view?.block ?? findBlock(this.store.doc.blocks, blockId);
        if (!view || !block)
            return;
        this.clearBlockSelection();
        this.#menu.close();
        this.#slash = null;
        if (block.type === 'database' || block.type === 'table') {
            if (block.type === 'table')
                this.#focusedBlockId = blockId;
            view.focusFirstCell();
            return;
        }
        if (block.type === 'image') {
            view.focusImageInput();
            return;
        }
        if (isCustomBlockType(block.type)) {
            this.#setBlockSelection([blockId], blockId, blockId);
            return;
        }
        if (block.type === 'divider') {
            const next = this.#adjacentTextBlock(blockId, 1);
            if (next)
                this.#focusBlock(next.id, 0);
            return;
        }
        if (block.type === 'page') {
            this.#focusedBlockId = blockId;
            view.focusPageLink();
            return;
        }
        const point = { blockId, offset };
        this.#restoreSelection(caretSelection(point), false);
        this.#focusedBlockId = blockId;
    }
    #currentSelection() {
        const selection = selectionEndpoints(this.root);
        if (!selection)
            return null;
        const anchor = this.#pointForNode(selection.anchorNode, selection.anchorOffset);
        const focus = this.#pointForNode(selection.focusNode, selection.focusOffset);
        if (!anchor || !focus)
            return null;
        return { anchor, focus };
    }
    #pointForNode(node, offset) {
        if (!node)
            return null;
        if (!isNodeInside(node, this.root))
            return null;
        if (isNodeInside(node, this.#title))
            return null;
        const element = closestElement(node, '.nb-block');
        if (!element)
            return null;
        const blockId = element.dataset.blockId;
        if (!blockId)
            return null;
        const view = this.#findView(blockId);
        const textElement = view?.textElement;
        if (!view || !textElement)
            return null;
        const localOffset = textElement.contains(node)
            ? domPointToOffset(textElement, node, offset)
            : 0;
        return { blockId, offset: Math.min(localOffset, runsLength(view.block.text)) };
    }
    #restoreSelection(selection, preventScroll = false) {
        if (!selection)
            return;
        if (this.#virtual)
            this.#syncBody(this.doc.blocks, [selection.anchor.blockId, selection.focus.blockId]);
        const anchorView = this.#findView(selection.anchor.blockId);
        const focusView = this.#findView(selection.focus.blockId);
        if (!anchorView?.textElement || !focusView?.textElement)
            return;
        if (this.#selectedBlockIds.size > 0)
            this.clearBlockSelection();
        const anchorPoint = offsetToDomPoint(anchorView.textElement, selection.anchor.offset);
        const focusPoint = offsetToDomPoint(focusView.textElement, selection.focus.offset);
        this.#body.focus({ preventScroll: true });
        const native = nativeSelection(this.root);
        if (!native)
            return;
        try {
            native.setBaseAndExtent(anchorPoint.node, anchorPoint.offset, focusPoint.node, focusPoint.offset);
        }
        catch {
            const range = document.createRange();
            range.setStart(anchorPoint.node, anchorPoint.offset);
            range.collapse(true);
            native.removeAllRanges();
            native.addRange(range);
        }
        if (!preventScroll) {
            const rect = focusView.element.getBoundingClientRect();
            if (this.#virtual || rect.top < 8 || rect.bottom > window.innerHeight - 8) {
                focusView.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
        }
        this.#lastSelection = selection;
        this.store.setSelection(selection);
        this.#syncPlaceholders();
    }
    #commit(next, caret, options = {}) {
        if (next === this.store.doc) {
            if (caret)
                this.#restoreSelection(caret);
            return;
        }
        const previous = this.#localDatabases();
        if (previous.size) {
            const remaining = this.#localDatabases(next.blocks);
            for (const [id, database] of previous) {
                if (!remaining.has(id))
                    next = updateDatabaseRelations(next, id, database);
            }
        }
        this.store.update(() => next, {
            ...(caret ? { selection: caret } : {}),
            ...(options.history === false ? { history: false } : {}),
            ...(options.mergeKey ? { mergeKey: options.mergeKey } : {}),
        });
        if (caret && options.restore !== false)
            this.#restoreSelection(caret);
    }
    #pointFromCaret(blockId) {
        const selection = this.#currentSelection();
        if (selection && isCollapsed(selection) && selection.anchor.blockId === blockId) {
            return selection.anchor;
        }
        const view = this.#findView(blockId);
        if (!view)
            return { blockId, offset: 0 };
        return { blockId, offset: view.caretOffset() };
    }
    /** ---- input ---- */
    // Paste and IME confirmation are independent undo steps. An IME may also
    // supply the original range from before the native selection collapsed.
    #insertText(blockId, text, replacement) {
        if (this.#readonly || !text)
            return;
        let doc = this.store.doc;
        let point = this.#pointFromCaret(blockId);
        const selection = replacement ?? this.#currentSelection();
        if (selection && !isCollapsed(selection)) {
            const deleted = applyDeletion(doc, selection);
            doc = deleted.doc;
            if (!deleted.caret)
                return;
            point = deleted.caret;
        }
        const block = findBlock(doc.blocks, point.blockId);
        if (!block)
            return;
        const before = plainText(block.text);
        // Block shortcuts: "# " → heading, "- " → list, "``` " → code, ...
        if (replacement === undefined && text === ' ' && block.type !== 'code') {
            const shortcut = markdownShortcut(doc, block, point.offset, before);
            if (shortcut) {
                const { doc, caret, inline } = shortcut;
                if (inline)
                    this.#pendingMarks = undefined;
                else {
                    this.#slash = null;
                    this.#menu.close();
                }
                this.#commit(doc, caretSelection(caret), inline ? { mergeKey: `text:${point.blockId}` } : {});
                if (caret.blockId !== point.blockId)
                    this.#focusBlock(caret.blockId, 0);
                return;
            }
        }
        const runs = insertTextAt(block.text, point.offset, text, block.type === 'code' ? {} : this.#pendingMarks);
        doc = replaceBlockText(doc, point.blockId, runs);
        const caret = { blockId: point.blockId, offset: point.offset + text.length };
        this.#pendingMarks = undefined;
        this.#commit(doc, caretSelection(caret), replacement !== undefined ? {} : { mergeKey: `text:${point.blockId}` });
        if (replacement !== undefined || block.type === 'code')
            return;
        if (text === '/' && isSlashPosition(before, point.offset)) {
            this.#openSlashMenu(point.blockId, point.offset);
        }
        else if (text === '@' &&
            this.#options.mentionProvider &&
            isSlashPosition(before, point.offset)) {
            void this.#openMentionMenu(point.blockId, point.offset);
        }
        else if (text === '[' &&
            this.#options.pageProvider &&
            point.offset > 0 &&
            before[point.offset - 1] === '[' &&
            !this.#pageLink) {
            void this.#openPageLinkMenu(point.blockId, point.offset - 1, 'inline');
        }
        else if (this.#slash) {
            this.#syncSlashMenu();
        }
        else if (this.#mention) {
            this.#syncMentionMenu();
        }
        else if (this.#pageLink) {
            this.#syncPageLinkMenu();
        }
    }
    #deleteSelection() {
        this.#scheduleQuerySync();
        const selection = this.#currentSelection();
        if (!selection || isCollapsed(selection))
            return;
        const { doc, caret } = applyDeletion(this.store.doc, selection);
        this.#commit(doc, caret ? caretSelection(caret) : null);
    }
    #onEnter(blockId) {
        const selection = this.#currentSelection();
        const replacing = selection && !isCollapsed(selection);
        const { doc, caret: point } = replacing
            ? applyDeletion(this.doc, selection)
            : { doc: this.doc, caret: this.#pointFromCaret(blockId) };
        if (!point)
            return;
        blockId = point.blockId;
        const block = findBlock(doc.blocks, blockId);
        if (!block)
            return;
        if (block.type === 'page' || block.type === 'table') {
            this.#insertParagraphAfter(blockId, doc);
            return;
        }
        const length = runsLength(block.text);
        const text = plainText(block.text);
        if (!replacing && block.type !== 'code' && text === '---') {
            this.#convertBlock(blockId, 'divider');
            return;
        }
        if (!replacing && block.type !== 'code' && text === '```') {
            this.#convertBlock(blockId, 'code');
            return;
        }
        if (block.type === 'code') {
            this.#insertText(blockId, '\n');
            return;
        }
        if (!replacing && text.length === 0 && (block.type === 'bulleted' || block.type === 'numbered' || block.type === 'todo')) {
            const location = locateBlock(this.store.doc.blocks, blockId);
            if (location && location.depth > 0) {
                this.#dedent(blockId);
            }
            else {
                this.#convertBlock(blockId, 'paragraph');
            }
            return;
        }
        if (point.offset >= length && (block.type === 'heading' || block.type === 'quote' || block.type === 'callout')) {
            this.#insertParagraphAfter(blockId, doc);
            return;
        }
        const result = splitBlock(doc, blockId, point.offset);
        const caret = { blockId: result.newBlock.id, offset: 0 };
        this.#commit(result.doc, caretSelection(caret));
        this.#focusBlock(caret.blockId, caret.offset);
    }
    #insertParagraphAfter(blockId, previous = this.doc) {
        const { doc, block } = appendParagraphAfter(previous, blockId);
        const caret = { blockId: block.id, offset: 0 };
        this.#commit(doc, caretSelection(caret));
        this.#focusBlock(block.id, 0);
    }
    #deleteAtCaret(blockId, backward, type = 'deleteContent') {
        const selection = this.#currentSelection();
        if (selection && !isCollapsed(selection)) {
            this.#deleteSelection();
            return;
        }
        this.#scheduleQuerySync();
        const point = this.#pointFromCaret(blockId);
        const block = findBlock(this.doc.blocks, blockId);
        if (!block)
            return;
        const range = deletionRange(block, point.offset, backward, type);
        if (range) {
            const runs = deleteTextRange(block.text, range.start, range.end);
            this.#commit(replaceBlockText(this.doc, blockId, runs), caretSelection({ blockId, offset: range.start }), range.merge ? { mergeKey: `delete:${blockId}` } : {});
            return;
        }
        if (backward && block.type !== 'paragraph' && isTextualBlock(block)) {
            this.#commit(setBlockType(this.doc, blockId, 'paragraph'), caretSelection(point));
            return;
        }
        const location = locateBlock(this.doc.blocks, blockId);
        if (backward && location && location.depth > 0) {
            this.#dedent(blockId);
            return;
        }
        const adjacent = location?.siblings[location.index + (backward ? -1 : 1)];
        if (adjacent && !isTextualBlock(adjacent))
            return;
        if (backward) {
            const merged = mergeBlockWithPrevious(this.doc, blockId);
            if (!merged)
                return;
            const caret = { blockId: merged.caretBlockId, offset: merged.caretOffset };
            this.#commit(merged.doc, caretSelection(caret));
            this.#focusBlock(caret.blockId, caret.offset);
        }
        else {
            const merged = mergeBlockWithNext(this.doc, blockId);
            if (merged)
                this.#commit(merged, caretSelection(point));
        }
    }
    #convertBlock(blockId, type, props = {}) {
        const current = findBlock(this.store.doc.blocks, blockId);
        if (!current)
            return;
        let next = setBlockType(this.store.doc, blockId, type, props);
        let caret = { blockId, offset: 0 };
        if (type === 'divider') {
            const paragraph = createBlock('paragraph');
            next = insertBlockRelative(next, blockId, paragraph, 'after');
            caret = { blockId: paragraph.id, offset: 0 };
        }
        this.#commit(next, caretSelection(caret));
        if (type === 'image') {
            this.#findView(blockId)?.focusImageInput();
        }
        else {
            this.#focusBlock(caret.blockId, caret.offset);
        }
    }
    #moveBlockVertically(blockId, direction, offset) {
        const location = locateBlock(this.store.doc.blocks, blockId);
        if (!location)
            return;
        const point = {
            blockId,
            offset: offset ?? this.#pointFromCaret(blockId).offset,
        };
        const sibling = location.siblings[location.index + (direction === 'before' ? -1 : 1)];
        if (!sibling) {
            this.#focusBlock(blockId, point.offset);
            return;
        }
        this.#commit(moveBlock(this.store.doc, blockId, sibling.id, direction), caretSelection(point));
        this.#focusBlock(blockId, point.offset);
    }
    #copyBlockToClipboard(blockId, offset) {
        const block = findBlock(this.store.doc.blocks, blockId);
        if (!block)
            return;
        void writeBlocksToClipboard([block], this.#resolveDatabase)
            .catch(() => undefined)
            .finally(() => {
            this.#focusBlock(blockId, offset);
        });
    }
    #copyMarkdown(blocks) {
        return writePlainTextToClipboard(blocksToMarkdown({ ...this.doc, blocks }, { title: false, resolveDatabase: this.#resolveDatabase }));
    }
    #indent(blockId) {
        const next = indentBlock(this.store.doc, blockId);
        if (next === this.store.doc)
            return;
        const point = this.#pointFromCaret(blockId);
        this.#commit(next, caretSelection(point));
        this.#focusBlock(blockId, point.offset);
    }
    #dedent(blockId) {
        const next = dedentBlock(this.store.doc, blockId);
        if (next === this.store.doc)
            return;
        const point = this.#pointFromCaret(blockId);
        this.#commit(next, caretSelection(point));
        this.#focusBlock(blockId, point.offset);
    }
    #dedentToRoot(blockId) {
        let doc = this.store.doc;
        let guard = 0;
        while ((locateBlock(doc.blocks, blockId)?.depth ?? 0) > 0 && guard < 100) {
            doc = dedentBlock(doc, blockId);
            guard += 1;
        }
        if (doc === this.store.doc)
            return;
        const point = this.#pointFromCaret(blockId);
        this.#commit(doc, caretSelection(point));
        this.#focusBlock(blockId, point.offset);
    }
    #selectAllInBlock(blockId) {
        const view = this.#findView(blockId);
        const block = findBlock(this.store.doc.blocks, blockId);
        if (!view || !block)
            return;
        const selection = this.#currentSelection();
        const length = runsLength(block.text);
        const spansEntireBlock = selection !== null &&
            selection.anchor.blockId === blockId &&
            selection.focus.blockId === blockId &&
            ((selection.anchor.offset === 0 && selection.focus.offset === length) ||
                (selection.anchor.offset === length && selection.focus.offset === 0));
        if (length > 0 && !spansEntireBlock) {
            this.#restoreSelection({
                anchor: { blockId, offset: 0 },
                focus: { blockId, offset: length },
            });
            return;
        }
        const ids = this.store.doc.blocks.map(b => b.id);
        if (ids.length > 0) {
            this.#setBlockSelection(ids, ids[0], ids[ids.length - 1]);
        }
    }
    /** ---- block selection ---- */
    #syncBlockSelection() {
        const nextEls = new Set();
        if (this.#selectedBlockIds.size) {
            for (const [id, view] of this.#viewIndex) {
                if (this.#selectedBlockIds.has(id))
                    nextEls.add(view.element);
            }
        }
        for (const el of this.#selectedBlockEls) {
            if (!nextEls.has(el)) {
                el.classList.remove('nb-block-selected');
                el.removeAttribute('aria-selected');
            }
        }
        for (const el of nextEls) {
            if (!this.#selectedBlockEls.has(el)) {
                el.classList.add('nb-block-selected');
                el.setAttribute('aria-selected', 'true');
            }
        }
        this.#selectedBlockEls = nextEls;
    }
    #setBlockSelection(ids, anchorId, focusId, focusBody = true) {
        this.#selectedBlockIds = new Set(ids);
        this.#blockAnchorId = anchorId;
        this.#blockFocusId = focusId;
        if (this.#selectedBlockIds.size > 0) {
            nativeSelection(this.root)?.removeAllRanges();
            this.#toolbar.hide();
            this.#linkPopover.hide();
            this.#menu.close();
            this.#mention = null;
            if (focusBody) {
                this.#body.focus({ preventScroll: true });
            }
            if (focusId) {
                if (this.#virtual && !this.#findView(focusId))
                    this.scrollToBlock(focusId);
                const el = this.#findView(focusId)?.element;
                if (el) {
                    const rect = el.getBoundingClientRect();
                    if (rect.top < 8 || rect.bottom > window.innerHeight - 8) {
                        el.scrollIntoView({ block: 'nearest' });
                    }
                }
            }
        }
        this.#syncBlockSelection();
        this.#syncPlaceholders();
    }
    #selectBlockRange(anchorId, focusId, focusBody = true) {
        const order = visibleBlocks(this.doc.blocks, this.#display.revealed);
        const a = order.findIndex(b => b.id === anchorId);
        const f = order.findIndex(b => b.id === focusId);
        if (a < 0 || f < 0) {
            if (findBlock(this.store.doc.blocks, focusId)) {
                this.#setBlockSelection([focusId], focusId, focusId, focusBody);
            }
            return;
        }
        const start = Math.min(a, f);
        const end = Math.max(a, f);
        const ids = order.slice(start, end + 1).map(b => b.id);
        this.#setBlockSelection(ids, anchorId, focusId, focusBody);
    }
    #toggleBlockInSelection(blockId, focusBody = true) {
        const next = new Set(this.#selectedBlockIds);
        let nextAnchor = this.#blockAnchorId;
        let nextFocus = this.#blockFocusId;
        if (next.has(blockId)) {
            next.delete(blockId);
            if (next.size === 0) {
                this.clearBlockSelection();
                return;
            }
            if (nextAnchor === blockId || !nextAnchor || !next.has(nextAnchor)) {
                nextAnchor = next.values().next().value ?? null;
            }
            if (nextFocus === blockId || !nextFocus || !next.has(nextFocus)) {
                const remaining = Array.from(next);
                nextFocus = remaining[remaining.length - 1] ?? null;
            }
        }
        else {
            next.add(blockId);
            nextAnchor ??= blockId;
            nextFocus = blockId;
        }
        this.#setBlockSelection(next, nextAnchor, nextFocus, focusBody);
    }
    #onBlockSelectionKeyDown(event) {
        const mod = event.metaKey || event.ctrlKey;
        const key = event.key.toLowerCase();
        if (event.key === 'Escape') {
            event.preventDefault();
            const focusId = this.#blockFocusId;
            this.clearBlockSelection();
            const block = focusId ? findBlock(this.store.doc.blocks, focusId) : null;
            if (block && isTextualBlock(block)) {
                this.#focusBlock(block.id, runsLength(block.text));
            }
            return;
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const order = visibleBlocks(this.doc.blocks, this.#display.revealed);
            if (order.length === 0)
                return;
            const currentId = this.#blockFocusId ?? this.#blockAnchorId;
            const currentIndex = currentId ? order.findIndex(b => b.id === currentId) : -1;
            const delta = event.key === 'ArrowDown' ? 1 : -1;
            const nextIndex = currentIndex < 0
                ? delta > 0
                    ? 0
                    : order.length - 1
                : Math.max(0, Math.min(order.length - 1, currentIndex + delta));
            const nextId = order[nextIndex]?.id;
            if (!nextId)
                return;
            if (event.shiftKey) {
                this.#selectBlockRange(this.#blockAnchorId ?? nextId, nextId);
            }
            else {
                this.#setBlockSelection([nextId], nextId, nextId);
            }
            return;
        }
        if (mod && key === 'a') {
            event.preventDefault();
            const ids = this.store.doc.blocks.map(b => b.id);
            if (ids.length > 0) {
                this.#setBlockSelection(ids, ids[0], ids[ids.length - 1]);
            }
            return;
        }
        if (!this.#readonly && handleHistoryKey(event, redo => this.#history(redo))) {
            return;
        }
        if (event.key === 'Enter' && !mod && !event.altKey && !event.shiftKey) {
            if (this.#readonly)
                return;
            event.preventDefault();
            const selected = selectedTopLevelBlocks(this.store.doc.blocks, this.#selectedBlockIds);
            const last = selected[selected.length - 1];
            if (!last)
                return;
            const { doc, block } = appendParagraphAfter(this.store.doc, last.id);
            this.clearBlockSelection();
            const caret = { blockId: block.id, offset: 0 };
            this.#commit(doc, caretSelection(caret));
            this.#focusBlock(block.id, 0);
            return;
        }
        if ((event.key === 'Backspace' || event.key === 'Delete') && !mod) {
            if (this.#readonly)
                return;
            event.preventDefault();
            this.#deleteSelectedBlocks();
            return;
        }
        if (mod && key === 'd') {
            event.preventDefault();
            this.#duplicateSelectedBlocks();
        }
    }
    #duplicateSelectedBlocks() {
        if (this.#readonly || this.#selectedBlockIds.size === 0)
            return;
        const { doc, duplicatedIds } = duplicateBlocks(this.store.doc, this.#selectedBlockIds);
        if (duplicatedIds.length === 0)
            return;
        const firstDup = duplicatedIds[0];
        const lastDup = duplicatedIds[duplicatedIds.length - 1];
        this.#commit(doc, {
            anchor: { blockId: firstDup, offset: 0 },
            focus: { blockId: lastDup, offset: 0 },
        }, { restore: false });
        this.#setBlockSelection(duplicatedIds, firstDup, lastDup);
    }
    #deleteSelectedBlocks() {
        if (this.#readonly || this.#selectedBlockIds.size === 0)
            return;
        const { doc: nextDoc, focusBlockId } = removeBlocks(this.store.doc, this.#selectedBlockIds);
        this.clearBlockSelection();
        const focusBlock = focusBlockId ? findBlock(nextDoc.blocks, focusBlockId) : null;
        if (focusBlock && isTextualBlock(focusBlock)) {
            const caret = { blockId: focusBlock.id, offset: runsLength(focusBlock.text) };
            this.#commit(nextDoc, caretSelection(caret));
            this.#focusBlock(caret.blockId, caret.offset);
            return;
        }
        const point = focusBlock ? { blockId: focusBlock.id, offset: 0 } : null;
        this.#commit(nextDoc, point ? caretSelection(point) : null, { restore: false });
        if (focusBlock) {
            this.#setBlockSelection([focusBlock.id], focusBlock.id, focusBlock.id);
        }
    }
    #copyBlocksToEvent(event, blocks) {
        writeClipboardData(event.clipboardData, serializeBlocksForClipboard(blocks, this.#resolveDatabase));
    }
    #copySelectedBlocks(event, cut) {
        event.preventDefault();
        const blocks = selectedTopLevelBlocks(this.store.doc.blocks, this.#selectedBlockIds);
        if (blocks.length === 0)
            return;
        this.#copyBlocksToEvent(event, blocks);
        if (cut && !this.#readonly) {
            this.#deleteSelectedBlocks();
        }
    }
    #pasteInBlockSelection(event) {
        event.preventDefault();
        if (this.#readonly)
            return;
        const selected = selectedTopLevelBlocks(this.store.doc.blocks, this.#selectedBlockIds);
        if (selected.length === 0)
            return;
        const lastSelected = selected[selected.length - 1];
        const image = Array.from(event.clipboardData?.files ?? []).find(file => file.type.startsWith('image/'));
        if (image) {
            if (this.#options.uploadImage) {
                void this.#uploadImage(lastSelected.id, image, new Set(selected.map(block => block.id)));
            }
            return;
        }
        const payload = readClipboardPayload(event, !!this.#options.sanitizeMediaUrl);
        if (!payload)
            return;
        const blocks = this.#sanitizeMediaBlocks(payload.blocks);
        if (blocks.length === 0)
            return;
        const copies = blocks.map(duplicateBlockTree);
        const inserted = insertBlocksAfter(this.store.doc, lastSelected.id, copies);
        const { doc: nextDoc } = removeBlocks(inserted, new Set(selected.map(b => b.id)));
        this.clearBlockSelection();
        const lastCopy = copies[copies.length - 1];
        if (isTextualBlock(lastCopy)) {
            const caret = { blockId: lastCopy.id, offset: runsLength(lastCopy.text) };
            this.#commit(nextDoc, caretSelection(caret));
            this.#focusBlock(caret.blockId, caret.offset);
            return;
        }
        const pastedIds = copies.map(b => b.id);
        this.#commit(nextDoc, {
            anchor: { blockId: pastedIds[0], offset: 0 },
            focus: { blockId: pastedIds[pastedIds.length - 1], offset: 0 },
        }, { restore: false });
        this.#setBlockSelection(pastedIds, pastedIds[0], pastedIds[pastedIds.length - 1]);
    }
    #adjacentTextBlock(blockId, direction) {
        const blocks = visibleBlocks(this.doc.blocks, this.#display.revealed);
        const index = blocks.findIndex(block => block.id === blockId);
        if (index >= 0) {
            for (let i = index + direction; blocks[i]; i += direction)
                if (isTextualBlock(blocks[i]))
                    return blocks[i];
        }
        return null;
    }
    #sanitizeMediaBlocks(blocks) {
        return this.#options.sanitizeMediaUrl ? sanitizeBlocksMedia(blocks, this.#checkMedia) : blocks;
    }
    #insertBlocks(blocks) {
        blocks = this.#sanitizeMediaBlocks(blocks);
        if (blocks.length === 0 || this.#readonly)
            return;
        const selection = this.#currentSelection();
        let doc = this.store.doc;
        let caretPoint = null;
        if (selection && !isCollapsed(selection)) {
            const deleted = applyDeletion(doc, selection);
            doc = deleted.doc;
            caretPoint = deleted.caret;
        }
        const focused = this.#focusedBlockId;
        const fallbackBlock = doc.blocks[doc.blocks.length - 1];
        const point = caretPoint ??
            (focused
                ? this.#pointFromCaret(focused)
                : fallbackBlock
                    ? { blockId: fallbackBlock.id, offset: runsLength(fallbackBlock.text) }
                    : null);
        if (!point)
            return;
        const block = findBlock(doc.blocks, point.blockId);
        if (!block)
            return;
        const length = runsLength(block.text);
        const inserted = blocks.map(blockItem => duplicateBlockTree(blockItem));
        const first = inserted[0];
        if (!first)
            return;
        let caret;
        if (!isTextualBlock(block)) {
            doc = insertBlocksAfter(doc, block.id, inserted);
            const last = inserted[inserted.length - 1] ?? block;
            caret = { blockId: last.id, offset: runsLength(last.text) };
            this.#commit(doc, caretSelection(caret));
            this.#focusBlock(caret.blockId, caret.offset);
            return;
        }
        if (point.offset === 0 && length === 0) {
            doc = updateBlock(doc, block.id, () => ({
                ...first,
                id: block.id,
                children: [...first.children, ...block.children],
            }));
            doc = insertBlocksAfter(doc, block.id, inserted.slice(1));
            const last = inserted[inserted.length - 1];
            caret = { blockId: block.id, offset: runsLength(first.text) };
            if (inserted.length > 1 && last)
                caret = { blockId: last.id, offset: runsLength(last.text) };
        }
        else {
            const head = sliceRuns(block.text, 0, point.offset);
            const tail = sliceRuns(block.text, point.offset, length);
            doc = replaceBlockText(doc, block.id, head);
            const list = [...inserted];
            if (tail.length > 0) {
                list.push(createBlock(block.type === 'code' ? 'paragraph' : block.type, {
                    text: tail,
                    props: block.props,
                }));
            }
            doc = insertBlocksAfter(doc, block.id, list);
            const last = inserted[inserted.length - 1];
            caret = { blockId: last?.id ?? block.id, offset: runsLength(last?.text ?? []) };
        }
        this.#commit(doc, caretSelection(caret));
        this.#focusBlock(caret.blockId, caret.offset);
    }
    /** ---- marks & toolbar ---- */
    #updateToolbar() {
        if (this.#readonly || this.#menu.isOpen) {
            this.#toolbar.hide();
            return;
        }
        const selection = this.#currentSelection();
        if (!selection || isCollapsed(selection)) {
            this.#toolbarDismissedKey = null;
            this.#toolbar.hide();
            return;
        }
        const key = selectionKey(selection);
        if (this.#toolbarDismissedKey !== null) {
            if (this.#toolbarDismissedKey === key) {
                this.#toolbar.hide();
                return;
            }
            this.#toolbarDismissedKey = null;
        }
        const rect = selectionRect(this.root);
        if (!rect) {
            this.#toolbar.hide();
            return;
        }
        const range = blockRange(this.doc.blocks, selection);
        const block = range ? range.flat[range.startIndex] : null;
        if (!range || !block) {
            this.#toolbar.hide();
            return;
        }
        const { start, end, flat, startIndex, endIndex } = range;
        const state = markStateInRange(block.text, start.offset, startIndex === endIndex ? end.offset : runsLength(block.text));
        // The toolbar displays a color only when the entire selection shares it.
        for (let index = startIndex + 1; index <= endIndex && (state.highlight || state.color); index += 1) {
            const current = flat[index];
            const part = markStateInRange(current.text, 0, index === endIndex ? end.offset : runsLength(current.text));
            if (state.highlight !== part.highlight)
                delete state.highlight;
            if (state.color !== part.color)
                delete state.color;
        }
        this.#toolbar.show(rect, state, block.props.align ?? 'left', block.type, block.props.level);
    }
    #selectionBlockIds(selection, fallbackToFocused = false) {
        if (!selection) {
            return fallbackToFocused && this.#focusedBlockId
                ? [this.#focusedBlockId]
                : [];
        }
        if (isCollapsed(selection))
            return [selection.focus.blockId];
        const range = blockRange(this.doc.blocks, selection);
        if (!range)
            return [];
        return range.flat
            .slice(range.startIndex, range.endIndex + 1)
            .map(block => block.id);
    }
    #applyTurnInto(type, level) {
        if (this.#readonly)
            return;
        const selection = this.#currentSelection() ?? this.#lastSelection;
        if (!selection)
            return;
        const ids = this.#selectionBlockIds(selection);
        if (ids.length === 0)
            return;
        let doc = this.store.doc;
        for (const id of ids) {
            doc = setBlockType(doc, id, type, level ? { level } : {});
        }
        this.#commit(doc, selection);
        this.#updateToolbar();
    }
    #applyAlignment(align) {
        if (this.#readonly)
            return;
        const selection = this.#currentSelection() ?? this.#lastSelection;
        const ids = this.#selectionBlockIds(selection, true);
        if (ids.length === 0)
            return;
        const caret = selection ??
            (this.#focusedBlockId
                ? caretSelection({ blockId: this.#focusedBlockId, offset: 0 })
                : null);
        let doc = this.store.doc;
        for (const id of ids)
            doc = setBlockAlign(doc, id, align);
        this.#commit(doc, caret);
        this.#updateToolbar();
    }
    #alignBlockAt(blockId, align, offset) {
        const next = setBlockAlign(this.store.doc, blockId, align);
        const caret = { blockId, offset };
        this.#commit(next, caretSelection(caret));
        this.#focusBlock(blockId, offset);
    }
    #applyValueMark(transform) {
        if (this.#readonly)
            return;
        if (this.#transformSelection(transform))
            this.#updateToolbar();
    }
    #applyHighlight(highlight) {
        this.#applyValueMark((runs, from, to) => setHighlightInRange(runs, from, to, highlight));
    }
    #applyTextColor(color) {
        this.#applyValueMark((runs, from, to) => setTextColorInRange(runs, from, to, color));
    }
    #transformSelection(transform) {
        const selection = this.#currentSelection() ?? this.#lastSelection;
        if (!selection || isCollapsed(selection))
            return false;
        const range = blockRange(this.doc.blocks, selection);
        if (!range)
            return false;
        const { start, end, flat, startIndex, endIndex } = range;
        let doc = this.store.doc;
        for (let index = startIndex; index <= endIndex; index += 1) {
            const block = flat[index];
            const from = index === startIndex ? start.offset : 0;
            const to = index === endIndex ? end.offset : runsLength(block.text);
            doc = replaceBlockText(doc, block.id, transform(block.text, from, to));
        }
        this.#commit(doc, selection);
        return true;
    }
    #toggleMark(key) {
        if (this.#readonly)
            return;
        const selection = this.#currentSelection() ?? this.#lastSelection;
        if (!selection)
            return;
        if (isCollapsed(selection)) {
            const block = findBlock(this.store.doc.blocks, selection.anchor.blockId);
            if (!block)
                return;
            const base = this.#pendingMarks ?? marksAt(block.text, selection.anchor.offset) ?? {};
            const next = { ...base };
            // Typing after an atomic chip must not extend the reference.
            delete next.mention;
            delete next.page;
            if (next[key])
                delete next[key];
            else
                next[key] = true;
            this.#pendingMarks = next;
            this.#lastSelectionKey = selectionKey(selection);
            this.#toolbar.update(next, block.props.align ?? 'left', block.type, block.props.level);
            this.#toolbar.hide();
            return;
        }
        const changed = this.#transformSelection((runs, from, to) => toggleMarkInRange(runs, from, to, key));
        if (changed)
            this.#updateToolbar();
    }
    #toggleLink() {
        if (this.#readonly)
            return;
        const selection = this.#currentSelection();
        if (!selection || isCollapsed(selection))
            return;
        const rect = selectionRect(this.root);
        if (!rect)
            return;
        const range = blockRange(this.doc.blocks, selection);
        if (!range)
            return;
        const { start, end, flat, startIndex, endIndex } = range;
        const block = flat[startIndex];
        const initial = markStateInRange(block.text, start.offset, startIndex === endIndex ? end.offset : runsLength(block.text)).link;
        this.#toolbar.hide();
        this.#linkPopover.show(rect, initial, value => {
            if (this.#readonly)
                return;
            this.#restoreSelection(selection);
            if (value === undefined)
                return;
            const link = value ? normalizeLink(value) : null;
            this.#transformSelection((runs, from, to) => applyMarkPatch(runs, from, to, { link }));
        });
    }
    /** ---- mentions ---- */
    async #openMentionMenu(blockId, offset) {
        const provider = this.#options.mentionProvider;
        if (!provider || this.#readonly)
            return;
        this.#slash = null;
        this.#pageLink = null;
        const mention = {
            blockId,
            start: offset,
            end: offset + 1,
            query: '',
        };
        this.#mention = mention;
        let items;
        try {
            items = await Promise.resolve(provider.search(''));
        }
        catch {
            if (this.#mention === mention)
                this.#mention = null;
            return;
        }
        if (this.#mention !== mention)
            return;
        if (this.#readonly || !this.#canOpenQuery(blockId, offset)) {
            this.#mention = null;
            return;
        }
        this.#menu.open({
            items: this.#mentionMenuItems(items, mention),
            anchor: rectAnchor(this.#caretRect(blockId)),
            filterable: true,
            query: mention.query,
            width: 280,
            onClose: () => {
                if (this.#mention === mention)
                    this.#mention = null;
            },
        });
        // The query may have advanced while the initial search was in flight.
        if (mention.query.length > 0)
            this.#syncMentionMenu(true);
    }
    #scheduleQuerySync() {
        if (this.#querySyncQueued || (!this.#mention && !this.#pageLink))
            return;
        this.#querySyncQueued = true;
        queueMicrotask(() => {
            this.#querySyncQueued = false;
            if (this.#mention)
                this.#syncMentionMenu();
            else if (this.#pageLink)
                this.#syncPageLinkMenu();
        });
    }
    #canOpenQuery(blockId, start) {
        return this.#body.contains(this.root.activeElement) && this.#queryCaret(blockId) >= start;
    }
    #queryCaret(blockId) {
        const selection = this.#currentSelection();
        return selection && isCollapsed(selection) && selection.anchor.blockId === blockId
            ? selection.anchor.offset : -1;
    }
    #wordQuery(state, end) {
        if (end <= state.start)
            return null;
        const block = findBlock(this.doc.blocks, state.blockId);
        if (!block)
            return null;
        const query = plainText(block.text).slice(state.start + 1, end);
        return /\s/u.test(query) ? null : query;
    }
    #syncMentionMenu(forceSearch = false) {
        const mention = this.#mention;
        if (!mention)
            return;
        const end = this.#queryCaret(mention.blockId);
        const query = this.#wordQuery(mention, end);
        if (query === null) {
            if (this.#mention === mention)
                this.#mention = null;
            this.#menu.close();
            return;
        }
        const queryChanged = query !== mention.query;
        mention.end = end;
        mention.query = query;
        if (!this.#menu.isOpen)
            return;
        this.#menu.setQuery(query);
        const provider = this.#options.mentionProvider;
        if (!provider || (!forceSearch && !queryChanged))
            return;
        const token = ++this.#mentionQueryToken;
        void Promise.resolve(provider.search(query))
            .then(items => {
            if (this.#mention !== mention || token !== this.#mentionQueryToken) {
                return;
            }
            this.#menu.setItems(this.#mentionMenuItems(items, mention));
        })
            .catch(() => undefined);
    }
    #mentionMenuItems(items, mention) {
        return items.map(item => ({
            label: item.label,
            icon: 'user',
            group: this.t('Mentions'),
            keywords: [item.id, ...(item.keywords ?? [])],
            action: () => this.#insertMention(mention, item),
        }));
    }
    #insertMention(mention, item) {
        const block = findBlock(this.store.doc.blocks, mention.blockId);
        if (!block)
            return;
        const end = Math.min(mention.end, runsLength(block.text));
        const runs = deleteTextRange(block.text, mention.start, end);
        const text = `@${item.label}`;
        const nextRuns = insertTextAt(runs, mention.start, text, {
            mention: {
                id: item.id,
                label: item.label,
                ...(item.kind ? { kind: item.kind } : {}),
            },
        });
        const next = replaceBlockText(this.store.doc, mention.blockId, nextRuns);
        this.#mention = null;
        const caret = {
            blockId: mention.blockId,
            offset: mention.start + text.length,
        };
        this.#commit(next, caretSelection(caret));
        this.#focusBlock(mention.blockId, caret.offset);
    }
    /** ---- page links (`[[` & `/page`) ---- */
    async #openPageLinkMenu(blockId, startOffset, mode) {
        const provider = this.#options.pageProvider;
        if (!provider || this.#readonly)
            return;
        const triggerLength = mode === 'inline' ? 2 : 0;
        const state = {
            blockId,
            start: startOffset,
            end: startOffset + triggerLength,
            query: '',
            triggerLength,
            mode,
            items: [],
        };
        this.#slash = null;
        this.#mention = null;
        this.#pageLink = state;
        const epoch = this.#docEpoch;
        let items;
        try {
            items = await Promise.resolve(provider.search(''));
        }
        catch {
            if (this.#pageLink === state)
                this.#pageLink = null;
            return;
        }
        if (this.#destroyed || this.#readonly || epoch !== this.#docEpoch || this.#pageLink !== state) {
            return;
        }
        if (!this.#canOpenQuery(blockId, state.start + state.triggerLength)) {
            this.#pageLink = null;
            return;
        }
        state.items = items;
        this.#menu.open({
            items: this.#pageLinkMenuItems(items, state),
            anchor: rectAnchor(this.#caretRect(blockId)),
            filterable: true,
            query: state.query,
            width: 300,
            onClose: () => {
                if (this.#pageLink === state)
                    this.#pageLink = null;
            },
        });
        if (state.query.length > 0)
            this.#syncPageLinkMenu(true);
    }
    #syncPageLinkMenu(forceSearch = false) {
        const state = this.#pageLink;
        if (!state)
            return;
        const end = this.#queryCaret(state.blockId);
        const block = end >= 0 ? findBlock(this.doc.blocks, state.blockId) : undefined;
        const minEnd = state.start + state.triggerLength;
        const text = block ? plainText(block.text) : '';
        const triggerOk = state.triggerLength === 0 || text.slice(state.start, state.start + 2) === '[[';
        const query = block && end >= minEnd ? text.slice(minEnd, end) : '';
        if (!block || !triggerOk || end < minEnd || query.includes('\n')) {
            if (this.#pageLink === state)
                this.#pageLink = null;
            this.#menu.close();
            return;
        }
        state.end = end;
        if (state.mode === 'inline' && query.endsWith(']]')) {
            const target = query.slice(0, -2).trim();
            const lowerTarget = target.toLowerCase();
            const exact = lowerTarget
                ? state.items.find(item => (item.title.trim() || this.t('Untitled page')).toLowerCase() === lowerTarget)
                : undefined;
            if (exact) {
                this.#menu.close(false);
                this.#insertPageLinkFromState(state, exact);
                return;
            }
            const provider = this.#options.pageProvider;
            const snapshot = { ...state, end };
            const expectedSlice = text.slice(snapshot.start, snapshot.end);
            if (this.#pageLink === state)
                this.#pageLink = null;
            this.#menu.close();
            if (target && provider) {
                void this.#resolveClosingBracketPageLink(snapshot, target, expectedSlice);
            }
            return;
        }
        const searchQuery = state.mode === 'inline' ? query.replace(/\]+$/u, '') : query;
        const queryChanged = searchQuery !== state.query;
        state.query = searchQuery;
        if (!this.#menu.isOpen)
            return;
        this.#menu.setQuery(searchQuery);
        const provider = this.#options.pageProvider;
        if (!provider || (!forceSearch && !queryChanged)) {
            if (queryChanged) {
                this.#menu.setItems(this.#pageLinkMenuItems(state.items, state));
            }
            return;
        }
        const token = ++this.#pageLinkQueryToken;
        const epoch = this.#docEpoch;
        void Promise.resolve(provider.search(searchQuery))
            .then(items => {
            if (this.#destroyed ||
                this.#readonly ||
                epoch !== this.#docEpoch ||
                this.#pageLink !== state ||
                token !== this.#pageLinkQueryToken) {
                return;
            }
            state.items = items;
            this.#menu.setItems(this.#pageLinkMenuItems(items, state));
        })
            .catch(() => undefined);
    }
    #pageLinkMenuItems(items, state) {
        const out = items.map(page => {
            const title = page.title.trim() || this.t('Untitled page');
            const iconText = page.icon?.trim();
            return {
                label: title,
                icon: iconText ? { text: iconText } : 'page',
                group: this.t('Pages'),
                keywords: [page.id, title],
                action: () => this.#insertPageLinkFromState(state, page),
            };
        });
        const provider = this.#options.pageProvider;
        const trimmed = state.query.trim();
        const hasExact = trimmed.length > 0 &&
            items.some(item => (item.title.trim() || this.t('Untitled page')).toLowerCase() === trimmed.toLowerCase());
        if (provider?.create && trimmed.length > 0 && !hasExact) {
            out.push({
                label: this.t('Create "{name}"', trimmed),
                description: this.t('New page'),
                icon: 'plus',
                group: this.t('Create'),
                keywords: [trimmed, 'create', 'new'],
                action: () => void this.#createAndInsertPage(state, trimmed),
            });
        }
        return out;
    }
    #insertPageLinkFromState(state, page, preserveExternalSelection = false) {
        const pageId = page.id.trim();
        if (!pageId)
            return;
        const pageTitle = page.title.trim() || 'Untitled page';
        const pageIcon = page.icon?.trim();
        const block = findBlock(this.store.doc.blocks, state.blockId);
        if (!block)
            return;
        const end = Math.min(state.end, runsLength(block.text));
        const runs = deleteTextRange(block.text, state.start, end);
        if (!preserveExternalSelection || this.#pageLink === state) {
            this.#pageLink = null;
        }
        const selectionBefore = preserveExternalSelection
            ? this.#selectedBlockIds.size === 0
                ? this.#currentSelection()
                : null
            : null;
        const touchesSelection = !preserveExternalSelection ||
            (selectionBefore !== null &&
                (selectionBefore.anchor.blockId === state.blockId ||
                    selectionBefore.focus.blockId === state.blockId));
        if (state.mode === 'block') {
            const cleaned = replaceBlockText(this.store.doc, state.blockId, runs);
            const updatedBlock = findBlock(cleaned.blocks, state.blockId);
            let next;
            let targetBlockId;
            if (updatedBlock && updatedBlock.type === 'paragraph' && runsLength(updatedBlock.text) === 0) {
                next = setBlockType(cleaned, state.blockId, 'page', {
                    pageId,
                    pageTitle,
                    ...(pageIcon ? { pageIcon } : {}),
                });
                targetBlockId = state.blockId;
            }
            else {
                const pageBlock = createBlock('page', {
                    props: {
                        pageId,
                        pageTitle,
                        ...(pageIcon ? { pageIcon } : {}),
                    },
                });
                next = insertBlockRelative(cleaned, state.blockId, pageBlock, 'after');
                targetBlockId = pageBlock.id;
            }
            if (touchesSelection) {
                const point = { blockId: targetBlockId, offset: 0 };
                this.#commit(next, caretSelection(point), { restore: false });
                this.#focusBlock(targetBlockId, 0);
            }
            else {
                this.#commit(next, selectionBefore, { restore: false });
            }
            return;
        }
        const nextRuns = insertTextAt(runs, state.start, pageTitle, {
            page: {
                id: pageId,
                title: pageTitle,
                ...(pageIcon ? { icon: pageIcon } : {}),
            },
        });
        const next = replaceBlockText(this.store.doc, state.blockId, nextRuns);
        if (!preserveExternalSelection) {
            const caret = {
                blockId: state.blockId,
                offset: state.start + pageTitle.length,
            };
            this.#commit(next, caretSelection(caret));
            this.#focusBlock(state.blockId, caret.offset);
            return;
        }
        const delta = pageTitle.length - (end - state.start);
        const adjustPoint = (point) => {
            if (point.blockId !== state.blockId || point.offset <= state.start) {
                return point;
            }
            if (point.offset >= end) {
                return { blockId: point.blockId, offset: Math.max(0, point.offset + delta) };
            }
            return { blockId: point.blockId, offset: state.start + pageTitle.length };
        };
        const nextSelection = selectionBefore
            ? {
                anchor: adjustPoint(selectionBefore.anchor),
                focus: adjustPoint(selectionBefore.focus),
            }
            : null;
        this.#commit(next, nextSelection, { restore: touchesSelection });
    }
    async #resolveClosingBracketPageLink(snapshot, target, expectedSlice) {
        const provider = this.#options.pageProvider;
        if (!provider || this.#readonly)
            return;
        const epoch = this.#docEpoch;
        let items;
        try {
            items = await Promise.resolve(provider.search(target));
        }
        catch {
            return;
        }
        if (this.#destroyed || this.#readonly || epoch !== this.#docEpoch)
            return;
        const lowerTarget = target.toLowerCase();
        const exact = items.find(item => (item.title.trim() || this.t('Untitled page')).toLowerCase() === lowerTarget);
        if (!exact?.id)
            return;
        const block = findBlock(this.store.doc.blocks, snapshot.blockId);
        if (!block)
            return;
        const currentText = plainText(block.text);
        if (snapshot.end > currentText.length ||
            currentText.slice(snapshot.start, snapshot.end) !== expectedSlice) {
            return;
        }
        this.#insertPageLinkFromState(snapshot, exact, true);
    }
    async #createAndInsertPage(state, title) {
        const provider = this.#options.pageProvider;
        if (!provider?.create || this.#readonly)
            return;
        const blockBefore = findBlock(this.store.doc.blocks, state.blockId);
        if (!blockBefore)
            return;
        const textBefore = plainText(blockBefore.text);
        const snapshot = {
            ...state,
            end: Math.min(state.end, textBefore.length),
        };
        const epoch = this.#docEpoch;
        try {
            const created = await Promise.resolve(provider.create(title));
            if (this.#destroyed || this.#readonly || epoch !== this.#docEpoch)
                return;
            if (!created?.id)
                return;
            const blockAfter = findBlock(this.store.doc.blocks, snapshot.blockId);
            if (!blockAfter || plainText(blockAfter.text) !== textBefore)
                return;
            this.#insertPageLinkFromState(snapshot, created, true);
        }
        catch {
            // Host creation errors leave the document unchanged.
        }
    }
    async #createSlashPage(blockId, offset) {
        const provider = this.#options.pageProvider;
        if (!provider?.create || this.#readonly)
            return;
        const blockBefore = findBlock(this.store.doc.blocks, blockId);
        if (!blockBefore)
            return;
        const textBefore = plainText(blockBefore.text);
        const typeBefore = blockBefore.type;
        const epoch = this.#docEpoch;
        try {
            const created = await Promise.resolve(provider.create('Untitled'));
            if (this.#destroyed || this.#readonly || epoch !== this.#docEpoch)
                return;
            if (!created?.id)
                return;
            const blockAfter = findBlock(this.store.doc.blocks, blockId);
            if (!blockAfter ||
                blockAfter.type !== typeBefore ||
                plainText(blockAfter.text) !== textBefore) {
                return;
            }
            this.#insertPageLinkFromState({
                blockId,
                start: offset,
                end: offset,
                query: '',
                triggerLength: 0,
                mode: 'block',
                items: [],
            }, created, true);
        }
        catch {
            // Host creation errors leave the document unchanged.
        }
    }
    /** ---- slash menu ---- */
    #openSlashMenu(blockId, slashOffset) {
        this.#mention = null;
        this.#pageLink = null;
        const slash = { blockId, start: slashOffset, end: slashOffset + 1 };
        this.#slash = slash;
        const afterQuery = (run) => (...args) => {
            this.#removeSlashQuery(slash);
            run(...args);
        };
        const rect = this.#caretRect(blockId);
        const pageProvider = this.#options.pageProvider;
        const items = buildSlashMenuItems({
            t: this.t,
            convert: afterQuery((type, props) => this.#convertBlock(blockId, type, props)),
            insertText: text => this.#insertSlashText(slash, blockId, text),
            alignBlock: afterQuery(align => this.#alignBlockAt(blockId, align, slashOffset)),
            moveBlock: afterQuery(position => this.#moveBlockVertically(blockId, position, slashOffset)),
            copyBlock: afterQuery(() => this.#copyBlockToClipboard(blockId, slashOffset)),
            ...(pageProvider && {
                linkPage: afterQuery(() => {
                    this.#focusBlock(blockId, slashOffset);
                    void this.#openPageLinkMenu(blockId, slashOffset, 'block');
                }),
            }),
            ...(pageProvider?.create && {
                createPage: afterQuery(() => {
                    this.#focusBlock(blockId, slashOffset);
                    void this.#createSlashPage(blockId, slashOffset);
                }),
            }),
        });
        if (this.#slashBlocks.size && !slashOffset) {
            const block = findBlock(this.doc.blocks, blockId);
            if (block?.type === 'paragraph' && !block.children.length && plainText(block.text) === '/') {
                for (const command of this.#slashBlocks.values()) {
                    items.push({
                        label: command.label,
                        ...(command.group && { group: command.group }),
                        ...(command.keywords && { keywords: command.keywords }),
                        icon: 'file',
                        action: () => this.#insertSlashBlock(slash, command),
                    });
                }
            }
        }
        this.#menu.open({
            items,
            anchor: rectAnchor(rect),
            filterable: true,
            query: '',
            width: 330,
            onClose: () => {
                this.#slash = null;
            },
        });
    }
    #insertSlashBlock(slash, command) {
        const { blockId, end } = slash;
        const doc = this.doc;
        const canInsert = () => !this.#readonly && !this.#composing && !this.#destroyed &&
            this.doc === doc && this.#slashBlocks.get(command.id) === command && this.#queryCaret(blockId) === end;
        const block = findBlock(doc.blocks, blockId);
        if (!canInsert() || block?.type !== 'paragraph' || block.children.length ||
            plainText(block.text) !== '/' + this.#menu.query)
            return;
        const card = command.create();
        if (!canInsert() || !isCustomBlockType(card.type))
            return;
        const tree = flattenBlocks([card]);
        const ids = new Set(tree.map(child => child.id));
        if (ids.size !== tree.length || flattenBlocks(doc.blocks).some(child => ids.has(child.id)))
            return;
        const clean = replaceBlockText(doc, blockId, []);
        const caret = caretSelection({ blockId, offset: 0 });
        // A collaboration adapter owns undo snapshots and records changes as separate transactions.
        if (this.#disconnect) {
            this.store.update(() => clean, { history: false, selection: caret });
            if (this.doc !== clean || this.#readonly || this.#destroyed)
                return;
        }
        this.store.update(() => insertBlockRelative(clean, blockId, card, 'before'), {
            undoBase: { doc: clean, selection: caret },
            selection: caret,
        });
        this.#focusBlock(blockId, 0);
    }
    #syncSlashMenu() {
        const slash = this.#slash;
        if (!slash || this.#composing)
            return;
        if (!this.#menu.isOpen) {
            this.#slash = null;
            return;
        }
        const end = this.#queryCaret(slash.blockId);
        const query = this.#wordQuery(slash, end);
        if (query === null) {
            this.#menu.close();
            return;
        }
        slash.end = end;
        this.#menu.setQuery(query);
    }
    #removeSlashQuery(slash) {
        const block = findBlock(this.store.doc.blocks, slash.blockId);
        if (!block)
            return;
        const length = runsLength(block.text);
        const end = Math.min(slash.end, length);
        const runs = deleteTextRange(block.text, slash.start, end);
        const next = replaceBlockText(this.store.doc, slash.blockId, runs);
        this.#slash = null;
        this.store.update(() => next, {
            history: false,
            selection: caretSelection({ blockId: slash.blockId, offset: slash.start }),
        });
    }
    #insertSlashText(slash, blockId, text) {
        const offset = slash.start;
        this.#removeSlashQuery(slash);
        const block = findBlock(this.store.doc.blocks, blockId);
        if (!block)
            return;
        const next = replaceBlockText(this.store.doc, blockId, insertTextAt(block.text, offset, text));
        const caret = { blockId, offset: offset + text.length };
        this.#commit(next, caretSelection(caret));
        this.#focusBlock(blockId, caret.offset);
    }
    #copyBlockLink(blockId) {
        const link = this.getBlockLink(blockId);
        if (!link)
            return;
        void writePlainTextToClipboard(link);
    }
    #deleteBlock(blockId) {
        const flat = flattenBlocks(this.store.doc.blocks);
        if (flat.length <= 1) {
            const block = findBlock(this.store.doc.blocks, blockId);
            if (!block)
                return;
            if (block.type !== 'paragraph') {
                // A document always keeps one block. Deleting the only table/image/heading
                // should leave a blank paragraph rather than silently doing nothing.
                const paragraph = createBlock('paragraph', { id: blockId });
                const next = updateBlock(this.store.doc, blockId, () => paragraph);
                const caret = { blockId, offset: 0 };
                this.#commit(next, caretSelection(caret));
                this.#focusBlock(blockId, 0);
                return;
            }
            this.#commit(replaceBlockText(this.store.doc, blockId, []), caretSelection({ blockId, offset: 0 }));
            return;
        }
        const location = locateBlock(this.store.doc.blocks, blockId);
        const previous = location && location.index > 0 ? location.siblings[location.index - 1] : null;
        const next = location?.siblings[location.index + 1] ?? null;
        let doc = this.store.doc;
        const children = findBlock(doc.blocks, blockId)?.children ?? [];
        if (children.length > 0)
            doc = insertBlocksAfter(doc, blockId, children);
        doc = removeBlocks(doc, new Set([blockId])).doc;
        const caret = { blockId: previous?.id ?? next?.id ?? flat[0]?.id ?? blockId, offset: 0 };
        this.#commit(doc, caretSelection(caret));
        this.#focusBlock(caret.blockId, caret.offset);
    }
    /** ---- selection plumbing ---- */
    #handleSelectionChange() {
        if (this.#destroyed || this.#composing)
            return;
        const selection = this.#currentSelection();
        this.#lastSelection = selection;
        if (selection) {
            this.store.setSelection(selection);
            this.#focusedBlockId = selection.focus.blockId;
        }
        else {
            this.#focusedBlockId = null;
        }
        const key = selection ? selectionKey(selection) : '';
        if (key !== this.#lastSelectionKey && !this.#toolbar.isVisible) {
            this.#pendingMarks = undefined;
        }
        this.#lastSelectionKey = key;
        this.#updateToolbar();
        this.#syncSlashMenu();
        this.#syncMentionMenu();
        this.#syncPageLinkMenu();
        this.#syncPlaceholders();
        this.#options.onSelectionChange?.(selection);
    }
    #caretRect(blockId) {
        const element = this.#findView(blockId)?.textElement;
        return element ? caretRect(element) : new DOMRect();
    }
}
function appendParagraphAfter(doc, blockId) {
    const block = createBlock('paragraph');
    return { doc: insertBlockRelative(doc, blockId, block, 'after'), block };
}
