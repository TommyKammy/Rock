import { el } from './dom.js';
import { createIcon } from './icons.js';
/** Create a type="button" element with common attributes. */
export function btn(className, options = {}) {
    const button = document.createElement('button');
    button.type = 'button';
    if (className)
        button.className = className;
    if (options.icon !== undefined)
        button.append(createIcon(options.icon));
    else if (options.text !== undefined)
        button.textContent = options.text;
    if (options.label !== undefined)
        button.append(el('span', options.labelClass, options.label));
    if (options.title)
        button.title = options.title;
    if (options.ariaLabel)
        button.setAttribute('aria-label', options.ariaLabel);
    if (options.disabled !== undefined)
        button.disabled = options.disabled;
    if (options.dataset) {
        for (const [key, value] of Object.entries(options.dataset)) {
            button.dataset[key] = value;
        }
    }
    return button;
}
