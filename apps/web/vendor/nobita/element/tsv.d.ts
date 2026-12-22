/** Spreadsheet-friendly TSV helpers shared by the table and database views. */
export { tsvCell } from "../core/index.js";
/** Parse TSV, including quoted tabs, newlines and escaped quotes. */
export declare function parseTsv(source: string): string[][];
