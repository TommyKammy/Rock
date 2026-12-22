import { el } from './dom.js';
export function styleInstaller(styles) {
    const editorSheets = new WeakMap();
    return (root, signal) => {
        const doc = root.ownerDocument;
        const Sheet = doc.defaultView?.CSSStyleSheet;
        const adopted = root.adoptedStyleSheets;
        if (!adopted || !Sheet?.prototype.replaceSync) {
            root.prepend(el('style', undefined, styles));
            return;
        }
        let sheet = editorSheets.get(doc);
        if (!sheet) {
            sheet = new Sheet();
            sheet.replaceSync(styles);
            editorSheets.set(doc, sheet);
        }
        if (adopted.includes(sheet))
            return;
        // Keep the host's styles later in the cascade.
        root.adoptedStyleSheets = [sheet, ...adopted];
        signal.addEventListener('abort', () => {
            root.adoptedStyleSheets = root.adoptedStyleSheets.filter(candidate => candidate !== sheet);
        });
    };
}
