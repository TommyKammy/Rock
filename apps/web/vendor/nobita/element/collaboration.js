import { diffDocs, sameSelection, } from "../core/index.js";
import { domPointToOffset, nativeSelection, offsetToDomPoint, selectionEndpoints } from './dom.js';
export function connect(adapter, store, root, overlay, restore, takeMarks) {
    const events = new AbortController(), capture = { capture: true, signal: events.signal };
    let composing = null;
    let compositionElement = null;
    let composingCell;
    let cellCopy;
    let initial;
    const block = (id) => root.querySelector('[data-block-id="' + CSS.escape(id) + '"]');
    const bodyText = (id) => block(id)?.querySelector('.nb-text');
    function cellText(id, row, col) {
        return block(id)?.querySelector(`[data-row-id="${CSS.escape(row)}"][data-column-id="${CSS.escape(col)}"] :is(.nb-table-cell,.nb-db-rich-text)`);
    }
    function targetOf(cell) {
        const detail = cell?.closest('[data-record-owner]')?.dataset;
        const rowId = detail?.rowId ??
            cell?.closest('[data-row-id]')?.dataset.rowId;
        const columnId = cell?.closest('[data-column-id]')?.dataset.columnId;
        const id = detail?.recordOwner ??
            cell?.closest('[data-block-id]')?.dataset.blockId;
        return { detail, rowId, columnId, id };
    }
    // Each remote offset map applies to one update. Follow both endpoints
    // through every update, even while the IME owns the visible cell.
    function trackCell(cell, anchor, focus) {
        const { detail, rowId, columnId, id } = targetOf(cell);
        if (!id || !rowId || (!columnId && !cell.matches('.nb-db-page-text')))
            return;
        return {
            remap({ remapCellOffset, remapPageOffset }) {
                if (anchor === null || focus === null)
                    return;
                const map = (offset) => columnId
                    ? remapCellOffset?.(id, rowId, columnId, offset)
                    : remapPageOffset?.(id, rowId, offset);
                const nextAnchor = map(anchor), nextFocus = map(focus);
                if (nextAnchor === undefined || nextFocus === undefined)
                    return;
                anchor = nextAnchor;
                focus = nextFocus;
                return true;
            },
            restore() {
                if (anchor === null || focus === null)
                    return;
                const el = cell.isConnected
                    ? cell
                    : detail
                        ? root.querySelector(`[data-record-owner="${CSS.escape(id)}"][data-row-id="${CSS.escape(rowId)}"] ${columnId ? `[data-column-id="${CSS.escape(columnId)}"] .nb-db-rich-text` : '.nb-db-page-text'}`)
                        : columnId
                            ? cellText(id, rowId, columnId)
                            : null;
                if (!el)
                    return;
                el.focus({ preventScroll: true });
                const a = offsetToDomPoint(el, anchor), f = offsetToDomPoint(el, focus);
                nativeSelection(root)?.setBaseAndExtent(a.node, a.offset, f.node, f.offset);
            },
        };
    }
    const receive = (update) => {
        if (composing) {
            composingCell?.remap(update);
            return;
        }
        const { doc, remapPoint, history, historySelection } = update;
        const active = root.activeElement?.classList.contains('nb-body');
        const cell = root.activeElement?.closest('.nb-table-cell,.nb-db-rich-text');
        const sel = selectionEndpoints(root);
        let range;
        if (cell && sel && cell.contains(sel.anchorNode) && cell.contains(sel.focusNode)) {
            range = trackCell(cell, domPointToOffset(cell, sel.anchorNode, sel.anchorOffset), domPointToOffset(cell, sel.focusNode, sel.focusOffset));
            if (!range?.remap(update))
                range = undefined;
        }
        store.applyRemote(doc, remapPoint, history, historySelection);
        range?.restore();
        if (active)
            restore();
    };
    store.setHistoryAdapter(adapter);
    store.applyRemote(adapter.getDoc());
    const remote = adapter.subscribe(receive);
    const local = store.subscribe((change) => {
        if (change.source !== 'remote' &&
            change.source !== 'undo' &&
            change.source !== 'redo')
            adapter.applyLocalChange(change, diffDocs(change.previous, change.doc));
    });
    const inputSelector = '.nb-text,.nb-table-cell,.nb-db-rich-text';
    root.addEventListener('compositionstart', (event) => {
        const sel = selectionEndpoints(root);
        if (!sel)
            return;
        const node = sel.anchorNode;
        const text = (node instanceof Element ? node : node.parentElement)?.closest(inputSelector);
        const { id, rowId: row, columnId: col } = targetOf(text);
        if (!text ||
            !id ||
            !text.contains(sel.focusNode) ||
            text.closest('[contenteditable=false]') === text)
            return;
        const a = domPointToOffset(text, node, sel.anchorOffset), b = domPointToOffset(text, sel.focusNode, sel.focusOffset);
        if (!text.classList.contains('nb-text') &&
            !(row && (col || text.matches('.nb-db-page-text'))))
            return;
        const base = {
            ...(a > b && { backward: true }),
            blockId: id,
            from: Math.min(a, b),
            to: Math.max(a, b),
        };
        composing = row
            ? { ...base, rowId: row, ...(col && { columnId: col }) }
            : base;
        if (row) {
            composingCell = trackCell(text, a, b);
            if (a !== b)
                cellCopy = text.cloneNode(true);
        }
        if (row && a === b) {
            const target = composing;
            text.dispatchEvent(new CustomEvent('nb-composition-marks', {
                detail: (offset, marks) => {
                    if (offset === a)
                        target.pendingMarks = marks;
                },
            }));
        }
        if (!row) {
            const marks = takeMarks();
            if (marks && a === b)
                composing.pendingMarks = marks;
        }
        initial = adapter.getDoc();
        compositionElement = text;
        adapter.beginComposition(composing);
        event.stopPropagation();
    }, capture);
    for (const type of ['beforeinput', 'input'])
        root.addEventListener(type, (e) => {
            if (composing)
                e.stopPropagation();
        }, capture);
    root.addEventListener('compositionend', (e) => {
        if (!composing)
            return;
        e.stopPropagation();
        const original = compositionElement;
        compositionElement = null;
        const target = composing, data = e.data;
        composing = null;
        const update = data
            ? adapter.commitComposition(data)
            : adapter.cancelComposition();
        const point = update.remapPoint?.({
            blockId: target.blockId,
            offset: target.from,
        });
        // Chrome can drop the original selection from the DOM on cancel.
        // Repair the draft first, then let the latest document win on render.
        const cancelled = !data && composingCell;
        if (cancelled && cellCopy)
            original?.replaceChildren(...cellCopy.childNodes);
        composingCell = undefined;
        cellCopy = undefined;
        if (data || update.doc !== initial)
            store.applyRemote(update.doc);
        initial = undefined;
        if (cancelled) {
            cancelled.restore();
            return;
        }
        if (!data && target.rowId === undefined) {
            const start = { blockId: target.blockId, offset: target.from };
            const end = { ...start, offset: target.to };
            restore(update.historySelection === undefined
                ? (target.backward ? { anchor: end, focus: start } : { anchor: start, focus: end })
                : update.historySelection, target.blockId);
            return;
        }
        const text = target.rowId === undefined
            ? bodyText(point?.blockId ?? target.blockId)
            : original?.isConnected
                ? original
                : target.columnId !== undefined
                    ? cellText(target.blockId, target.rowId, target.columnId)
                    : null;
        if (text) {
            const p = offsetToDomPoint(text, point?.offset ?? target.from);
            nativeSelection(root)?.collapse(p.node, p.offset);
        }
    }, capture);
    const layer = document.createElement('div');
    overlay.append(layer);
    let peers = [];
    const draw = () => {
        layer.replaceChildren();
        const origin = overlay.getBoundingClientRect();
        for (const { selection, user } of peers) {
            if (!selection)
                continue;
            const a = bodyText(selection.anchor.blockId), b = bodyText(selection.focus.blockId);
            if (!a || !b)
                continue;
            const start = offsetToDomPoint(a, selection.anchor.offset), end = offsetToDomPoint(b, selection.focus.offset);
            const range = document.createRange();
            range.setStart(start.node, start.offset);
            range.collapse(true);
            if (range.comparePoint(end.node, end.offset) < 0) {
                range.setStart(end.node, end.offset);
                range.setEnd(start.node, start.offset);
            }
            else
                range.setEnd(end.node, end.offset);
            for (const rect of range.getClientRects()) {
                const mark = document.createElement('div');
                mark.title = user.name;
                mark.className = 'nb-peer-selection';
                Object.assign(mark.style, {
                    position: 'absolute',
                    pointerEvents: 'none',
                    backgroundColor: user.color,
                    opacity: range.collapsed ? '1' : '.25',
                    top: rect.top - origin.top + 'px',
                    left: rect.left - origin.left + 'px',
                    width: Math.max(2, rect.width) + 'px',
                    height: rect.height + 'px',
                });
                layer.append(mark);
            }
        }
    };
    const presence = adapter.subscribePresence?.((p) => {
        peers = p;
        draw();
    });
    let advertised = null;
    const publish = (s) => {
        if (sameSelection(s, advertised))
            return;
        advertised = s;
        adapter.setLocalPresence?.({
            user: { name: '', color: '#597ad4' },
            selection: s,
            focusedBlockId: s?.focus.blockId ?? null,
        });
    };
    const selection = store.subscribeSelection(publish);
    const refresh = store.subscribe((change) => {
        if (root.activeElement)
            publish(change.selection);
        if (peers.length)
            draw();
    });
    root.addEventListener('focusout', (e) => {
        if (!root.contains(e.relatedTarget)) {
            advertised = null;
            adapter.setLocalPresence?.(null);
        }
    }, capture);
    root.addEventListener('scroll', draw, capture);
    window.addEventListener('scroll', draw, capture);
    window.addEventListener('resize', draw, { signal: events.signal });
    return () => {
        events.abort();
        const canceled = composing ? adapter.cancelComposition() : undefined;
        composing = null;
        remote();
        local();
        refresh();
        presence?.();
        selection();
        adapter.setLocalPresence?.(null);
        layer.remove();
        store.setHistoryAdapter(null);
        if (canceled)
            store.applyRemote(canceled.doc, canceled.remapPoint);
    };
}
