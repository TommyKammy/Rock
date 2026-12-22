import { type IconName } from './icons.js';
export interface ButtonOptions {
    text?: string;
    icon?: IconName;
    label?: string;
    labelClass?: string;
    title?: string;
    ariaLabel?: string;
    disabled?: boolean;
    dataset?: Record<string, string>;
}
/** Create a type="button" element with common attributes. */
export declare function btn(className?: string, options?: ButtonOptions): HTMLButtonElement;
