import { closestElement, el } from './dom.js';
/** One captured pointer owns its markers and window listeners. The editor
 * decides which targets are legal and commits the drop to the current doc. */
export function startBlockDrag(down, handle, blockId, overlay, actions) {
    const { pointerId, clientX, clientY } = down;
    const root = overlay.getRootNode();
    const source = closestElement(handle, '.nb-block');
    const line = el('div', 'nb-drop-line');
    const events = new AbortController();
    const options = { signal: events.signal, capture: true };
    let moved = false;
    let target = null;
    let position;
    function clear() {
        target?.classList.remove('nb-drop-child');
        target = null;
        position = undefined;
        line.remove();
    }
    function move(event) {
        if (event.pointerId !== pointerId)
            return;
        if (!moved) {
            if (Math.hypot(event.clientX - clientX, event.clientY - clientY) < 5)
                return;
            moved = true;
            source?.classList.add('nb-dragging');
            actions.start();
        }
        const hit = root.elementFromPoint?.(event.clientX, event.clientY);
        clear();
        const block = hit && closestElement(hit, '.nb-block');
        if (!block?.dataset.blockId || !actions.canDrop(block.dataset.blockId))
            return;
        target = block;
        const row = block.querySelector(':scope > .nb-row') ?? block;
        const rect = row.getBoundingClientRect();
        if (event.clientX > rect.left + 40 && event.clientY > rect.top - 4 && event.clientY < rect.bottom + 4) {
            position = 'child';
            block.classList.add('nb-drop-child');
            return;
        }
        const before = event.clientY < rect.top + rect.height / 2;
        position = before ? 'before' : 'after';
        line.style.left = rect.left + 'px';
        line.style.width = rect.width + 'px';
        line.style.top = (before ? rect.top : rect.bottom) - 1 + 'px';
        overlay.append(line);
    }
    function finish(event) {
        if (event && event.pointerId !== pointerId)
            return;
        events.abort();
        try {
            handle.releasePointerCapture?.(pointerId);
        }
        catch {
            // The pointer may already have been released.
        }
        const id = target?.dataset.blockId;
        const drop = event?.type === 'pointerup' ? (moved ? position : 'click') : undefined;
        clear();
        source?.classList.remove('nb-dragging');
        actions.finish(id ?? blockId, drop);
    }
    window.addEventListener('pointermove', move, options);
    window.addEventListener('pointerup', finish, options);
    window.addEventListener('pointercancel', finish, options);
    try {
        handle.setPointerCapture?.(pointerId);
    }
    catch {
        // Synthetic or already-released pointers are fine without capture.
    }
    return { blockId, cancel: finish };
}
