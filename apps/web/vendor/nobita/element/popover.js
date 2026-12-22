import { dismissFloating, placeFloating } from './floating.js';
/**
 * Shared floating list used by the toolbar menus.
 *
 * It owns positioning, outside-click dismissal, keyboard navigation and event
 * delegation. Rows are plain buttons; a single click listener handles all of
 * them, so menus with many entries do not add per-row listeners.
 */
export class PopoverList {
    element;
    onHide = null;
    #overlay;
    #rows;
    #selectable;
    #selected = new Set();
    #focusIndex = -1;
    #dismiss = null;
    #onPick = null;
    #visible = false;
    constructor(overlay, options) {
        this.#overlay = overlay;
        this.#rows = [...options.rows];
        this.#selectable = options.selectable ?? false;
        this.element = document.createElement('div');
        this.element.className =
            `nb-popover ${options.className ?? ''}`.trim();
        this.element.setAttribute('role', 'menu');
        this.element.setAttribute('aria-label', options.ariaLabel);
        let section;
        for (const row of this.#rows) {
            if (row.section && row.section !== section) {
                const heading = document.createElement('div');
                heading.className = 'nb-popover-heading';
                heading.textContent = row.section;
                this.element.append(heading);
                section = row.section;
            }
            row.element.dataset.rowKey = row.key;
            this.element.append(row.element);
        }
        this.element.addEventListener('pointerdown', event => {
            const target = event.target;
            if (target?.closest('[data-row-key]'))
                event.preventDefault();
        });
        this.element.addEventListener('click', event => {
            const target = event.target?.closest('[data-row-key]');
            if (!target)
                return;
            const row = this.#rows.find(entry => entry.element === target);
            if (!row)
                return;
            event.preventDefault();
            this.#pick(row);
        });
    }
    get isVisible() {
        return this.#visible;
    }
    show(anchor, trigger, onPick) {
        this.hide();
        this.#onPick = onPick;
        const selected = this.#rows.findIndex(row => this.#selected.has(row.key));
        this.#focusIndex = selected >= 0 ? selected : -1;
        this.#render();
        this.#overlay.append(this.element);
        this.#visible = true;
        this.element.style.visibility = 'hidden';
        this.#position(anchor);
        this.element.style.visibility = '';
        this.#dismiss = dismissFloating({
            element: this.element,
            trigger,
            onDismiss: () => this.hide(),
        });
        window.addEventListener('keydown', this.#onKeyDown, true);
    }
    setSelected(keys) {
        this.#selected = new Set(keys);
        if (this.#visible)
            this.#renderSelection();
    }
    hide() {
        if (!this.#visible)
            return;
        this.#visible = false;
        this.element.remove();
        this.#onPick = null;
        this.#dismiss?.();
        this.#dismiss = null;
        window.removeEventListener('keydown', this.#onKeyDown, true);
        this.onHide?.();
    }
    #position(anchor) {
        placeFloating(this.element, anchor, {
            align: 'center',
            side: 'below',
            gap: 6,
            margin: 8,
        });
    }
    #render() {
        this.#renderSelection();
        this.#renderFocus();
    }
    #renderSelection() {
        if (!this.#selectable)
            return;
        for (const row of this.#rows) {
            const selected = this.#selected.has(row.key);
            row.element.dataset.selected = String(selected);
            row.element.setAttribute('aria-checked', String(selected));
        }
    }
    #renderFocus() {
        this.#rows.forEach((row, index) => {
            row.element.dataset.focus = String(index === this.#focusIndex);
        });
    }
    #moveFocus(delta) {
        const count = this.#rows.length;
        if (count === 0)
            return;
        if (this.#focusIndex < 0) {
            this.#focusIndex = delta > 0 ? 0 : count - 1;
        }
        else {
            this.#focusIndex = (this.#focusIndex + delta + count) % count;
        }
        this.#renderFocus();
        this.#rows[this.#focusIndex]?.element.scrollIntoView({
            block: 'nearest',
        });
    }
    #pick(row) {
        const onPick = this.#onPick;
        this.hide();
        onPick?.(row.value);
    }
    #onKeyDown = (event) => {
        if (!this.#visible)
            return;
        let handled = true;
        switch (event.key) {
            case 'ArrowDown':
            case 'ArrowRight':
                this.#moveFocus(1);
                break;
            case 'ArrowUp':
            case 'ArrowLeft':
                this.#moveFocus(-1);
                break;
            case 'Home':
                this.#focusIndex = 0;
                this.#renderFocus();
                break;
            case 'End':
                this.#focusIndex = this.#rows.length - 1;
                this.#renderFocus();
                break;
            case 'Enter':
            case ' ': {
                const row = this.#rows[this.#focusIndex];
                if (row)
                    this.#pick(row);
                break;
            }
            case 'Escape':
                this.hide();
                break;
            default:
                handled = false;
        }
        if (handled) {
            event.preventDefault();
            event.stopPropagation();
        }
    };
}
