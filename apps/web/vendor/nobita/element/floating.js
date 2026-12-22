import { imeKey } from './dom.js';
/** Existing header buttons remain the keyboard target, including after a grid rebuild. */
export function resizeKeys(button, selector, change) {
    button.setAttribute('aria-keyshortcuts', 'Alt+ArrowLeft Alt+ArrowRight');
    button.addEventListener('keydown', event => {
        if (!event.altKey || imeKey(event) || !['ArrowLeft', 'ArrowRight'].includes(event.key))
            return;
        event.preventDefault();
        event.stopPropagation();
        const root = button.getRootNode();
        const index = Array.from(root.querySelectorAll(selector)).indexOf(button);
        change(event.key === 'ArrowRight' ? 10 : -10);
        root.querySelectorAll(selector)[index]?.focus();
    });
}
/** Build a zero-size FloatingAnchor at viewport cursor coordinates. */
export function pointAnchor(x, y) {
    return { left: x, right: x, top: y, bottom: y };
}
/** Position a fixed panel next to an anchor and keep it inside the viewport. */
export function placeFloating(element, anchor, options = {}) {
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const marginX = options.marginX ?? options.margin ?? 8;
    const marginY = options.marginY ?? options.margin ?? 8;
    const gap = options.gap ?? 6;
    const align = options.align ?? 'start';
    const side = options.side ?? 'below';
    const fallback = options.fallback ?? 'flip';
    let left = align === 'center'
        ? anchor.left + (anchor.right - anchor.left) / 2 - width / 2
        : anchor.left;
    left = Math.max(marginX, Math.min(left, window.innerWidth - width - marginX));
    let top;
    if (side === 'above') {
        top = anchor.top - height - gap;
        if (top < marginY)
            top = anchor.bottom + gap;
    }
    else {
        top = anchor.bottom + gap;
        if (top + height > window.innerHeight - marginY) {
            const above = anchor.top - height - gap;
            top =
                fallback === 'clamp' && above < marginY
                    ? Math.max(marginY, window.innerHeight - height - marginY)
                    : Math.max(marginY, above);
        }
    }
    element.style.left = `${Math.round(left)}px`;
    element.style.top = `${Math.round(top)}px`;
}
/**
 * Close a floating panel on outside pointerdown, scroll or resize.
 * Returns a cleanup function that removes every listener it registered.
 */
export function dismissFloating(options) {
    const pointerTarget = options.pointerTarget ?? window;
    const events = new AbortController();
    const { signal } = events;
    const capture = { signal, capture: true };
    const onPointer = (event) => {
        const path = event.composedPath();
        if (path.includes(options.element) ||
            (options.trigger && path.includes(options.trigger))) {
            return;
        }
        options.onDismiss();
    };
    pointerTarget.addEventListener('pointerdown', onPointer, capture);
    if (options.scroll) {
        const onScroll = (event) => {
            if (!options.dismissOnInsideScroll &&
                event.composedPath().includes(options.element)) {
                return;
            }
            options.onDismiss();
        };
        window.addEventListener('scroll', onScroll, { ...capture, passive: true });
    }
    if (options.resize)
        window.addEventListener('resize', () => options.onDismiss(), { signal });
    if (options.escape !== false) {
        const onKeyDown = (event) => {
            if (event.key !== 'Escape' || imeKey(event))
                return;
            event.preventDefault();
            event.stopPropagation();
            options.onDismiss(event);
        };
        window.addEventListener('keydown', onKeyDown, capture);
    }
    return () => events.abort();
}
/** Attach window-level pointermove/up/cancel drag listeners scoped to `parentSignal`. */
export function beginWindowDrag(parentSignal, onMove, onFinish, onCancel) {
    if (parentSignal.aborted)
        return;
    const controller = new AbortController();
    const { signal } = controller;
    parentSignal.addEventListener('abort', () => {
        onCancel?.();
        controller.abort();
    }, { once: true, signal });
    window.addEventListener('pointermove', onMove, { signal });
    const finish = (event) => {
        controller.abort();
        onFinish(event);
    };
    window.addEventListener('pointerup', finish, { signal });
    window.addEventListener('pointercancel', finish, { signal });
}
/** Mount, position, and register outside-dismiss listeners for an anchored popover. */
export function openAnchoredPopover(options) {
    const element = document.createElement('div');
    element.className = options.className;
    element.append(options.content);
    options.host.append(element);
    const rect = options.anchor instanceof Element
        ? options.anchor.getBoundingClientRect()
        : options.anchor;
    placeFloating(element, rect, options.place);
    const cleanup = dismissFloating({
        element,
        onDismiss: options.onDismiss,
        ...options.dismiss,
    });
    return { element, cleanup };
}
