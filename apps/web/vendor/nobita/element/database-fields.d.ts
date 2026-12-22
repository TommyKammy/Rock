import { type DatabaseCell, type DatabaseColumn, type DatabaseRow } from "../core/index.js";
import type { DatabaseView } from './database-view.js';
export type FieldContext = Pick<DatabaseView, 'host' | 't' | 'readonly' | 'richText' | 'popovers' | 'currentCell' | 'commitCell' | 'commitTextRuns'>;
type Surface = 'grid' | 'detail';
export declare function checkboxField(ctx: FieldContext, row: DatabaseRow, column: DatabaseColumn, signal: AbortSignal, surface: Surface): HTMLButtonElement;
export declare function updateButton(ctx: FieldContext, button: HTMLButtonElement, column: DatabaseColumn, cell: DatabaseCell | undefined, surface: Surface): void;
export declare function pickerField(ctx: FieldContext, row: DatabaseRow, column: DatabaseColumn, signal: AbortSignal, surface: Surface): {
    button: HTMLButtonElement;
    open: () => void;
};
export declare function valueField(ctx: FieldContext, row: DatabaseRow, column: DatabaseColumn, signal: AbortSignal, surface: Surface, activate?: (input: HTMLInputElement) => void): HTMLInputElement;
export declare function textField(ctx: FieldContext, row: DatabaseRow, column: DatabaseColumn, signal: AbortSignal, surface: Surface): HTMLDivElement;
export declare function updateTextField(ctx: FieldContext, field: HTMLElement, cell: DatabaseCell | undefined, surface: Surface): void;
export {};
