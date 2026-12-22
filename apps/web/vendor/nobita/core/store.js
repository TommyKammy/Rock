import { findBlock } from './doc.js';
const DEFAULT_HISTORY_LIMIT = 200;
const DEFAULT_MERGE_WINDOW = 700;
/**
 * Small transactional document store. Updates are immutable path copies, so a
 * snapshot for undo costs almost nothing and renderers can skip unchanged
 * branches by reference.
 */
export class EditorStore {
    #doc;
    #selection = null;
    #undo = [];
    #redo = [];
    #listeners = new Set();
    #selectionListeners = new Set();
    #historyLimit;
    #mergeWindow;
    #lastEntry = null;
    #destroyed = false;
    constructor(doc, options = {}) {
        this.#doc = doc;
        this.#historyLimit = options.historyLimit ?? DEFAULT_HISTORY_LIMIT;
        this.#mergeWindow = options.mergeWindowMs ?? DEFAULT_MERGE_WINDOW;
    }
    get doc() {
        return this.#doc;
    }
    get selection() {
        return this.#selection;
    }
    #historyAdapter = null;
    setHistoryAdapter(adapter) {
        this.#historyAdapter = adapter;
        this.#undo = [];
        this.#redo = [];
        this.#lastEntry = null;
    }
    applyRemote(doc, remap, source = 'remote', historySelection) {
        let selection = historySelection === undefined ? this.selection : historySelection;
        if (historySelection === undefined && selection && remap) {
            const anchor = remap(selection.anchor), focus = remap(selection.focus);
            selection = anchor && focus ? { anchor, focus } : null;
        }
        this.update(() => doc, { source, history: false, selection });
    }
    get canUndo() {
        if (this.#historyAdapter)
            return !!this.#historyAdapter.undo && (this.#historyAdapter.canUndo ?? true);
        return this.#undo.length > 0;
    }
    get canRedo() {
        if (this.#historyAdapter)
            return !!this.#historyAdapter.redo && (this.#historyAdapter.canRedo ?? true);
        return this.#redo.length > 0;
    }
    subscribe(listener) {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }
    subscribeSelection(listener) {
        this.#selectionListeners.add(listener);
        return () => this.#selectionListeners.delete(listener);
    }
    setSelection(selection) {
        if (sameSelection(this.#selection, selection))
            return;
        this.#selection = selection;
        for (const listener of this.#selectionListeners)
            listener(selection);
    }
    /** Replace the document, e.g. when opening another page. Clears history by default. */
    replaceDoc(doc, options = {}) {
        if (doc === this.#doc)
            return;
        if (this.#historyAdapter && this.#doc.id !== doc.id)
            throw new Error('Disconnect collaboration before changing document IDs');
        const previous = this.#doc;
        const previousSelection = this.#selection;
        this.#doc = doc;
        this.#selection = null;
        this.#lastEntry = null;
        if (!this.#historyAdapter && options.history && previous !== doc) {
            this.#undo.push({
                before: previous,
                after: doc,
                selectionBefore: null,
                selectionAfter: null,
                time: Date.now(),
            });
            this.#trim();
            this.#redo = [];
        }
        else {
            this.#undo = [];
            this.#redo = [];
        }
        this.#emit({ doc, previous, previousSelection, selection: null, source: 'replace' });
    }
    update(mutator, options = {}) {
        if (this.#destroyed)
            return this.#doc;
        const previous = this.#doc;
        const next = mutator(previous);
        if (next === previous) {
            if (options.selection !== undefined)
                this.setSelection(options.selection);
            return previous;
        }
        const selectionBefore = this.#selection;
        const selectionAfter = options.selection === undefined ? this.#selection : options.selection;
        const now = Date.now();
        if (!this.#historyAdapter && options.history !== false) {
            const mergeKey = options.mergeKey;
            const last = this.#undo[this.#undo.length - 1];
            const canMerge = mergeKey !== undefined &&
                last !== undefined &&
                last === this.#lastEntry &&
                last.mergeKey === mergeKey &&
                now - last.time <= this.#mergeWindow &&
                this.#redo.length === 0;
            if (canMerge) {
                last.after = next;
                last.selectionAfter = selectionAfter;
                last.time = now;
            }
            else {
                const entry = {
                    before: options.undoBase?.doc ?? previous,
                    after: next,
                    selectionBefore: options.undoBase ? options.undoBase.selection : selectionBefore,
                    selectionAfter,
                    time: now,
                    ...(mergeKey ? { mergeKey } : {}),
                };
                this.#undo.push(entry);
                this.#lastEntry = entry;
                this.#trim();
                this.#redo = [];
            }
        }
        else {
            this.#lastEntry = null;
        }
        this.#doc = next;
        if (options.selection !== undefined)
            this.#selection = selectionAfter;
        this.#emit({
            doc: next,
            previous,
            previousSelection: selectionBefore,
            selection: this.#selection,
            source: options.source ?? 'update',
        });
        return next;
    }
    undo() {
        if (this.#historyAdapter)
            return this.canUndo && (this.#historyAdapter.undo?.() ?? false);
        const entry = this.#undo.pop();
        if (!entry)
            return false;
        this.#redo.push(entry);
        this.#lastEntry = null;
        const previous = this.#doc;
        this.#doc = entry.before;
        this.#selection = entry.selectionBefore;
        this.#emit({ doc: entry.before, previous, selection: this.#selection, source: 'undo' });
        return true;
    }
    redo() {
        if (this.#historyAdapter)
            return this.canRedo && (this.#historyAdapter.redo?.() ?? false);
        const entry = this.#redo.pop();
        if (!entry)
            return false;
        this.#undo.push(entry);
        this.#lastEntry = null;
        const previous = this.#doc;
        this.#doc = entry.after;
        this.#selection = entry.selectionAfter;
        this.#emit({ doc: entry.after, previous, selection: this.#selection, source: 'redo' });
        return true;
    }
    /** True when a block still exists; useful before restoring a stale selection. */
    hasBlock(id) {
        return findBlock(this.#doc.blocks, id) !== null;
    }
    destroy() {
        this.#destroyed = true;
        this.#listeners.clear();
        this.#selectionListeners.clear();
    }
    #trim() {
        while (this.#undo.length > this.#historyLimit)
            this.#undo.shift();
    }
    #emit(change) {
        for (const listener of this.#listeners)
            listener(change);
    }
}
export function samePoint(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return a.blockId === b.blockId && a.offset === b.offset;
}
export function sameSelection(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return samePoint(a.anchor, b.anchor) && samePoint(a.focus, b.focus);
}
