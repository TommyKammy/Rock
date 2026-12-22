import { selectionOffsets, setSelectionOffsets } from './dom.js';
/** The IME owns the title DOM until it commits or cancels. The store may
 * continue receiving changes to both the body and the title in the meantime. */
export function bindTitleInput(title, root, store) {
    let composition;
    function sync(reset = false) {
        if (reset)
            composition = undefined;
        if (!composition && title.textContent !== store.doc.title)
            title.textContent = store.doc.title;
    }
    function save(value) {
        if (title.contentEditable === 'false')
            return;
        value = value.replace(/\r?\n/gu, ' ');
        store.update(doc => doc.title === value ? doc : { ...doc, title: value }, {
            mergeKey: 'title',
            source: 'title',
        });
    }
    title.addEventListener('input', event => {
        if (!composition && !event.isComposing)
            save(title.textContent);
    });
    title.addEventListener('compositionstart', () => {
        const offsets = selectionOffsets(title);
        if (offsets && title.isContentEditable) {
            composition = { base: store.doc.title, from: offsets.start, to: offsets.end };
        }
    });
    title.addEventListener('compositionend', event => {
        if (!composition)
            return;
        const { base, from, to } = composition;
        composition = undefined;
        const current = store.doc.title;
        if (event.data && current === base) {
            save(title.textContent);
            return;
        }
        // Titles are a single shared field. Align to the unchanged side of the
        // selection. On overlap retain the peer's edit and append our input.
        let start = from, end = to;
        if (current !== base) {
            if (current.endsWith(base.slice(from))) {
                start += current.length - base.length;
                end += current.length - base.length;
            }
            else if (!current.startsWith(base.slice(0, to))) {
                start = end = current.length;
            }
        }
        if (event.data) {
            save(current.slice(0, start) + event.data + current.slice(end));
            start = end = start + event.data.length;
        }
        sync();
        if (root.activeElement === title)
            setSelectionOffsets(title, start, end);
    });
    return sync;
}
