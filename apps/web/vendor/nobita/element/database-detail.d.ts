import { type FieldContext } from './database-fields.js';
import type { DatabaseView } from './database-view.js';
type DatabaseDetailContext = FieldContext & Pick<DatabaseView, 'element' | 'data' | 'query' | 'navigationRows' | 'commitRowPage' | 'history'>;
/** Manages the record page modal dialog, focus trap, field editors, and page body. */
export declare class DatabaseDetailController {
    #private;
    constructor(ctx: DatabaseDetailContext);
    get element(): HTMLElement | null;
    get rowId(): string | null;
    destroy(): void;
    close(options?: {
        restoreFocus?: boolean;
        keepTrigger?: boolean;
    }): void;
    open(rowId: string): void;
    sync(): void;
}
export {};
