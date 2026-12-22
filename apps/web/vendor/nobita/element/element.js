import { EditorBase } from './editor.js';
import { EditorHost } from './element-host.js';
import { styles } from './styles.js';
import { styleInstaller } from './install-styles.js';
import { DatabaseView } from './database-view.js';
import { SimpleTableView } from './table-view.js';
const installStyles = styleInstaller(styles);
export class NobitaEditor extends EditorBase {
    constructor(host, options = {}) {
        super(host, options, { table: SimpleTableView, database: DatabaseView }, installStyles);
    }
}
export class NobitaEditorElement extends EditorHost {
    constructor() {
        super(createEditor);
    }
}
export function defineNobitaEditor(tagName = 'nobita-editor') {
    if (typeof customElements === 'undefined')
        return;
    if (customElements.get(tagName))
        return;
    customElements.define(tagName, NobitaEditorElement);
}
export function createEditor(container, options = {}) {
    return new NobitaEditor(container, options);
}
