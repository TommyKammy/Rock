import { el } from './dom.js';
import { dismissFloating, placeFloating } from './floating.js';
import { createIcon } from './icons.js';
function normalize(value) {
    return value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/gu, '');
}
// Labels support ordered subsequences (e.g. "hd1" for "Heading 1").
function matchesLabel(label, needle) {
    const plain = normalize(label);
    let cursor = 0;
    for (const char of needle) {
        const found = plain.indexOf(char, cursor);
        if (found < 0)
            return false;
        cursor = found + char.length;
    }
    return true;
}
export class Menu {
    t;
    composing;
    element;
    #root;
    #overlay;
    #items = [];
    #filtered = [];
    #active = 0;
    #open = false;
    #filterable = false;
    #query = '';
    #onClose;
    #dismiss = null;
    #owner = null;
    constructor(root, overlay, t, composing) {
        this.t = t;
        this.composing = composing;
        this.#root = root;
        this.#overlay = overlay;
        this.element = el('div', 'nb-menu');
        this.element.id = 'nb-menu';
        this.element.setAttribute('role', 'menu');
        this.element.tabIndex = -1;
        this.element.addEventListener('mousemove', event => {
            const target = event.target?.closest('[data-index]');
            if (!target)
                return;
            const index = Number(target.dataset.index ?? '-1');
            if (index >= 0)
                this.#setActive(index);
        });
        this.element.addEventListener('pointerdown', event => {
            // A native click on touch follows release and is suppressed for scroll/cancel.
            if (event.pointerType === 'touch')
                return;
            event.preventDefault();
            this.#activate(event);
        });
        this.element.addEventListener('click', event => this.#activate(event));
    }
    #activate(event) {
        const target = event.target?.closest('[data-index]');
        if (!target)
            return;
        const index = Number(target.dataset.index ?? '-1');
        const item = this.#filtered[index];
        if (item)
            this.#run(item);
    }
    get query() {
        return this.#query;
    }
    get isOpen() {
        return this.#open;
    }
    open(options) {
        this.close(false);
        this.#items = options.items;
        this.#filterable = options.filterable ?? false;
        this.#query = options.query ?? '';
        this.#owner = this.#root.activeElement;
        this.#owner?.setAttribute('aria-controls', this.element.id);
        this.#onClose = options.onClose;
        this.element.style.width = `${options.width ?? 322}px`;
        this.element.style.visibility = 'hidden';
        this.element.style.left = '0px';
        this.element.style.top = '0px';
        this.#overlay.append(this.element);
        this.#filter();
        this.#position(options.anchor);
        this.element.style.visibility = '';
        this.#open = true;
        this.#root.addEventListener('keydown', this.#onKeyDown, true);
        this.#dismiss = dismissFloating({
            element: this.element,
            pointerTarget: this.#root,
            escape: false,
            scroll: true,
            resize: true,
            onDismiss: () => this.close(),
        });
    }
    /** Replace the candidate list while the menu is open. */
    setItems(items) {
        this.#items = [...items];
        this.#filter();
        if (this.#open)
            this.#repositionToAnchor();
    }
    setQuery(query) {
        if (!this.#filterable)
            return;
        if (query === this.#query)
            return;
        this.#query = query;
        this.#filter();
        this.#open && this.#repositionToAnchor();
    }
    close(notify = true) {
        if (!this.#open)
            return;
        this.#open = false;
        this.#announce();
        this.#owner?.removeAttribute('aria-controls');
        this.#owner = null;
        this.element.remove();
        this.#root.removeEventListener('keydown', this.#onKeyDown, true);
        this.#dismiss?.();
        this.#dismiss = null;
        const callback = this.#onClose;
        this.#onClose = undefined;
        if (notify)
            callback?.();
    }
    #anchorRect = null;
    #position(anchor) {
        this.#anchorRect = anchor;
        this.#repositionToAnchor();
    }
    #repositionToAnchor() {
        const anchor = this.#anchorRect;
        if (!anchor)
            return;
        placeFloating(this.element, anchor, {
            align: 'start',
            side: 'below',
            gap: 6,
            margin: 10,
            fallback: 'clamp',
        });
    }
    #filter() {
        const query = normalize(this.#query);
        this.#filtered = query ? this.#items.filter(item => matchesLabel(item.label, query) ||
            (item.englishLabel && matchesLabel(item.englishLabel, query)) ||
            item.keywords?.some(keyword => normalize(keyword).includes(query))) : this.#items;
        this.#active = Math.min(this.#active, Math.max(0, this.#filtered.length - 1));
        this.#render();
    }
    #render() {
        const fragment = document.createDocumentFragment();
        if (this.#filtered.length === 0) {
            this.#announce();
            fragment.append(el('div', 'nb-menu-empty', this.t('No results')));
            this.element.replaceChildren(fragment);
            return;
        }
        let currentGroup;
        this.#filtered.forEach((item, index) => {
            if (item.group && item.group !== currentGroup) {
                currentGroup = item.group;
                fragment.append(el('div', 'nb-menu-group', item.group));
            }
            const row = el('div', 'nb-menu-item');
            row.dataset.index = String(index);
            row.dataset.active = String(index === this.#active);
            row.setAttribute('role', 'menuitem');
            row.id = `nb-menu-item-${index}`;
            const icon = el('span', 'nb-menu-icon');
            icon.append(typeof item.icon === 'string'
                ? createIcon(item.icon)
                : el('span', undefined, item.icon.text));
            const copy = el('span', 'nb-menu-copy');
            copy.append(el('span', 'nb-menu-label', item.label));
            if (item.description) {
                copy.append(el('span', 'nb-menu-desc', item.description));
            }
            row.append(icon, copy);
            if (item.shortcut) {
                row.append(el('span', 'nb-menu-key', item.shortcut));
            }
            fragment.append(row);
        });
        this.element.replaceChildren(fragment);
        this.#announce(this.#active);
    }
    #announce(index) {
        for (const node of [this.element, this.#owner]) {
            if (index === undefined)
                node?.removeAttribute('aria-activedescendant');
            else
                node?.setAttribute('aria-activedescendant', `nb-menu-item-${index}`);
        }
    }
    #setActive(index) {
        if (index === this.#active)
            return;
        this.#active = index;
        this.#announce(index);
        for (const child of Array.from(this.element.querySelectorAll('[data-index]'))) {
            child.dataset.active = String(Number(child.dataset.index) === index);
        }
        const active = this.element.querySelector(`[data-index="${index}"]`);
        active?.scrollIntoView({ block: 'nearest' });
    }
    #run(item) {
        this.close();
        item.action();
    }
    #onKeyDown = (event) => {
        if (!this.#open || this.composing(event))
            return;
        const count = this.#filtered.length;
        const key = event.key;
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', 'Escape', 'Tab'].includes(key))
            return;
        event.preventDefault();
        event.stopPropagation();
        if (key === 'Escape')
            this.close();
        else if (key === 'Enter') {
            const item = this.#filtered[this.#active];
            if (item)
                this.#run(item);
        }
        else if (count && key !== 'Tab') {
            const delta = key === 'ArrowDown' ? 1 : -1;
            this.#setActive(key === 'Home' ? 0 : key === 'End' ? count - 1 : (this.#active + delta + count) % count);
        }
    };
}
