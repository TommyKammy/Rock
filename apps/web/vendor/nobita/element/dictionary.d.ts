import type { ja } from './locales/ja.js';
/** English UI messages are the stable keys. Omitted messages keep their English wording. */
export type NobitaDictionary = Readonly<Partial<Record<keyof typeof ja, string>>>;
export type Translate = (message: string, value?: string | number) => string;
export declare function createTranslator(dictionary?: NobitaDictionary): Translate;
