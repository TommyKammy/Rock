export { styles } from './table-styles.js';
import type { Translate } from './dictionary.js';
import type { PageInfo, TableData } from "../core/index.js";
export interface TableHost {
    readonly t: Translate;
    readonly readonly: boolean;
    resolvePage?: (pageId: string) => PageInfo | null;
    commit(data: TableData, options?: {
        mergeKey?: string;
    }): void;
    undo(): void;
    redo(): void;
    leaveGrid(backwards: boolean): boolean;
    focusAfterHistory(): void;
}
export declare class SimpleTableView {
    #private;
    readonly element: HTMLElement;
    constructor(host: TableHost, data: TableData);
    update(data: TableData): void;
    setReadonly(readonly: boolean): void;
    focusFirstCell(): void;
    focusCell(rowId: string, columnId: string, at?: 'start' | 'end'): void;
    destroy(): void;
    render(): void;
}
