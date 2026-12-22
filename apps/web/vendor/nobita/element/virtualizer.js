/** Negative entries represent omitted height, positive/zero entries are document indices. */
export function windowLayout(offsets, first, end, pins) {
    const indices = new Set(pins);
    for (let i = first; i < end; i++)
        indices.add(i);
    const layout = [];
    let cursor = 0;
    for (const i of [...indices].sort((a, b) => a - b)) {
        if (i > cursor)
            layout.push(offsets[cursor] - offsets[i]);
        layout.push(i);
        cursor = i + 1;
    }
    if (cursor < offsets.length - 1)
        layout.push(offsets[cursor] - offsets[offsets.length - 1]);
    return layout;
}
function scrollParent(body, observer) {
    for (let node = body.parentNode; node; node = node instanceof ShadowRoot ? node.host : node.parentNode) {
        if (node !== document.body &&
            node !== document.documentElement &&
            node instanceof HTMLElement &&
            /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) {
            observer.observe(node);
            if (node.scrollHeight > node.clientHeight)
                return node;
        }
    }
    return window;
}
const estimates = {
    heading: 44,
    code: 120,
    table: 240,
    database: 240,
};
// A single edit copies one path through the tree. For a bulk replacement,
// rebuilding directly avoids comparing two whole snapshots before indexing.
function sameLayoutOnEdit(previous, next, topLevel = true) {
    if (previous === next)
        return true;
    if (previous.length !== next.length)
        return false;
    let edit = -1;
    for (let i = 0; i < next.length; i++) {
        if (previous[i] === next[i])
            continue;
        if (edit >= 0)
            return false;
        edit = i;
    }
    if (edit < 0)
        return true;
    const a = previous[edit];
    const b = next[edit];
    // Only types directly in this window contribute to its estimated offsets.
    return (a.id === b.id &&
        'children' in a && 'children' in b &&
        (!topLevel || a.type === b.type) &&
        sameLayoutOnEdit(a.children, b.children, false));
}
export class Virtualizer {
    body;
    overscan;
    viewport;
    #parent = window;
    // A nested list is often built detached. Check its actual parent before
    // anchoring, outside ResizeObserver delivery (observing a shallower node
    // in the callback itself creates a resize loop warning in WebKit).
    #checkParent = true;
    #containers = new ResizeObserver(() => {
        this.#checkParent = true;
        this.#schedule();
    });
    #observer;
    #heights = new Map();
    #pending = new Map();
    #blocks = [];
    #indices = new Map();
    #offsets = new Float64Array(1);
    #frame = 0;
    #schedule = () => {
        if (!this.#frame)
            this.#frame = requestAnimationFrame(() => {
                if (this.#checkParent) {
                    this.#checkParent = false;
                    if (scrollParent(this.body, this.#containers) !== this.#parent)
                        this.rebindParent();
                }
                this.#frame = 0;
                this.refresh();
            });
    };
    constructor(body, overscan, viewport) {
        this.body = body;
        this.overscan = overscan;
        this.viewport = viewport;
        viewport.windows.add(this);
        window.addEventListener('resize', this.#schedule);
        this.#observer = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const el = entry.target;
                const style = getComputedStyle(el);
                const height = (entry.borderBoxSize[0]?.blockSize ?? el.offsetHeight) +
                    parseFloat(style.marginTop) +
                    parseFloat(style.marginBottom);
                const id = el.dataset.blockId ?? el.dataset.rowId;
                if (height > 0 && this.#heights.get(id) !== height) {
                    this.#pending.set(id, height);
                    this.#schedule();
                }
            }
        });
        this.rebindParent();
        this.body.style.overflowAnchor = 'none';
    }
    refresh;
    rebindParent() {
        this.#parent.removeEventListener('scroll', this.#schedule);
        this.#containers.disconnect();
        this.#parent = scrollParent(this.body, this.#containers);
        this.#parent.addEventListener('scroll', this.#schedule, { passive: true });
        this.#containers.observe(this.body);
        this.#schedule();
    }
    anchor(views) {
        const top = this.#parent instanceof HTMLElement
            ? this.#parent.getBoundingClientRect().top
            : 0;
        const bottom = top +
            (this.#parent instanceof HTMLElement
                ? this.#parent.clientHeight
                : innerHeight);
        const scroller = this.#parent instanceof HTMLElement ? this.#parent : document.documentElement;
        // A jump to the end can replace a whole gap with taller, wrapped rows.
        if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1)
            return () => { scroller.scrollTop = scroller.scrollHeight; };
        for (const { element } of views) {
            const rect = element.getBoundingClientRect();
            if (rect.bottom > top && rect.top < bottom) {
                return () => {
                    if (element.isConnected)
                        this.#parent.scrollBy(0, element.getBoundingClientRect().top - rect.top);
                };
            }
        }
    }
    has(id) {
        return this.#indices.has(id);
    }
    observe(el) {
        this.#observer.observe(el);
    }
    unobserve(el) {
        this.#observer.unobserve(el);
    }
    destroy() {
        this.viewport.windows.delete(this);
        this.#containers.disconnect();
        this.#observer.disconnect();
        this.#parent.removeEventListener('scroll', this.#schedule);
        window.removeEventListener('resize', this.#schedule);
        cancelAnimationFrame(this.#frame);
        this.body.style.overflowAnchor = '';
    }
    #at(y) {
        let left = 0, right = this.#blocks.length;
        while (left < right) {
            const mid = (left + right) >>> 1;
            if (this.#offsets[mid + 1] <= y)
                left = mid + 1;
            else
                right = mid;
        }
        return left;
    }
    layout(blocks, pins) {
        const parent = this.#parent;
        const top = (parent instanceof HTMLElement
            ? parent.getBoundingClientRect().top + parent.clientTop
            : 0) - this.body.getBoundingClientRect().top;
        const height = parent instanceof HTMLElement ? parent.clientHeight : window.innerHeight;
        const changed = blocks !== this.#blocks;
        const anchor = this.#at(top);
        const rebuild = changed && !sameLayoutOnEdit(this.#blocks, blocks);
        this.#blocks = blocks;
        let delta = 0;
        if (rebuild || this.#pending.size) {
            for (const [id, h] of this.#pending) {
                const previous = this.#heights.get(id);
                if (!changed &&
                    previous !== undefined &&
                    this.#indices.get(id) < anchor)
                    delta += h - previous;
                this.#heights.set(id, h);
            }
            this.#pending.clear();
            if (rebuild) {
                this.#indices.clear();
                const index = (b, i) => {
                    this.#indices.set(b.id, i);
                    if ('children' in b)
                        for (const child of b.children)
                            index(child, i);
                };
                blocks.forEach(index);
                for (const id of this.#heights.keys())
                    if (!this.#indices.has(id))
                        this.#heights.delete(id);
                if (this.#offsets.length !== blocks.length + 1)
                    this.#offsets = new Float64Array(blocks.length + 1);
            }
            for (let i = 0; i < blocks.length; i++) {
                const b = blocks[i];
                this.#offsets[i + 1] =
                    this.#offsets[i] +
                        (this.#heights.get(b.id) ??
                            ('children' in b ? (estimates[b.type] ?? 32) + b.children.length * 32 : 34));
            }
        }
        if (delta)
            parent.scrollBy(0, delta);
        const fixed = [];
        for (const id of pins) {
            const i = id && this.#indices.get(id);
            if (typeof i === 'number') {
                fixed.push(i);
                if (i > 0)
                    fixed.push(i - 1);
                if (i + 1 < blocks.length)
                    fixed.push(i + 1);
            }
        }
        return windowLayout(this.#offsets, this.#at(top + delta - this.overscan), Math.min(blocks.length, this.#at(top + delta + height + this.overscan) + 1), fixed);
    }
}
export function windowThreshold({ virtualize }, fallback) {
    if (virtualize === false)
        return Infinity;
    return typeof virtualize === 'object' ? virtualize.threshold ?? fallback : fallback;
}
// One reconciler for the editor body, child lists and ungrouped table rows.
// Each window owns its measurements and releases its observers on eviction.
export class ViewList extends Map {
    #virtual;
    #layout;
    #gaps = [];
    reveal(id) {
        if (!this.has(id))
            this.#virtual?.refresh([id]);
    }
    destroy(evicted = false) {
        this.#virtual?.destroy();
        for (const view of this.values())
            view.destroy(evicted);
        this.clear();
    }
    sync(body, items, viewport, render, preserve = true, rowPins, onRefresh = viewport.syncBlockSelection) {
        const option = viewport.virtualize;
        const config = typeof option === 'object' ? option : undefined;
        const refresh = (pins) => {
            const virtual = this.#virtual;
            const layout = !viewport.isPrinting && virtual
                ? virtual.layout(items, [...(rowPins ? rowPins() : viewport.blockPins()), ...(pins ?? [])])
                : undefined;
            if (pins && layout && layout.length === this.#layout?.length &&
                layout.every((n, i) => n === this.#layout[i]))
                return;
            this.#layout = layout;
            const restore = pins && virtual?.anchor(this.values());
            for (const gap of this.#gaps)
                gap.remove();
            this.#gaps.length = 0;
            if (this.size) {
                const ids = new Set(layout ? layout.filter(i => i >= 0).map(i => items[i].id) : items.map(b => b.id));
                for (const [id, view] of this) {
                    if (ids.has(id))
                        continue;
                    virtual?.unobserve(view.element);
                    view.destroy((!!pins || preserve) && !!layout && !!virtual?.has(id));
                    this.delete(id);
                }
            }
            let cursor = body.firstChild;
            const insert = (index) => {
                if (index < 0) {
                    const gap = document.createElement(rowPins ? 'tr' : 'div');
                    gap.contentEditable = 'false';
                    gap.setAttribute('aria-hidden', 'true');
                    gap.style.height = -index + 'px';
                    body.insertBefore(gap, cursor);
                    this.#gaps.push(gap);
                    return;
                }
                const id = items[index].id;
                const view = render(index, this.get(id));
                this.set(id, view);
                if (view.element === cursor)
                    cursor = cursor.nextSibling;
                else
                    body.insertBefore(view.element, cursor);
                if (layout)
                    virtual.observe(view.element);
            };
            if (layout)
                layout.forEach(insert);
            else
                for (let i = 0; i < items.length; i++)
                    insert(i);
            restore?.();
            if (pins)
                onRefresh();
        };
        // Also window wide branches whose immediate children would collectively
        // mount hundreds of nodes, even if each sibling list is short.
        const threshold = windowThreshold(viewport, 300);
        if (rowPins || items.length >= threshold ||
            (items.length > 1 && option !== false && items.reduce((n, item) => n + ('children' in item ? item.children.length : 0), items.length) >= threshold)) {
            this.#virtual ??= new Virtualizer(body, Math.max(0, config?.overscanPx ?? 800), viewport);
            this.#virtual.refresh = (pins = []) => refresh(pins);
        }
        else {
            this.#virtual?.destroy();
            this.#virtual = undefined;
        }
        refresh();
    }
}
