export function isCustomBlockType(type) {
    return type.startsWith('custom:');
}
/**
 * Inline character formatting. Missing keys mean "off", which keeps serialized
 * documents small and diffs stable.
 */
export const PALETTE_COLORS = [
    'red',
    'orange',
    'yellow',
    'green',
    'teal',
    'blue',
    'purple',
    'grey',
];
export function isHighlightColor(value) {
    return (typeof value === 'string' &&
        PALETTE_COLORS.includes(value));
}
export const isTextColor = isHighlightColor;
/** Marks that are simple on/off toggles. */
export const BOOLEAN_MARK_KEYS = [
    'bold',
    'italic',
    'underline',
    'strike',
    'code',
];
export const DOC_VERSION = 1;
export const isTextualBlock = (block) => block.type !== 'divider' &&
    block.type !== 'image' &&
    block.type !== 'database' &&
    block.type !== 'table' &&
    block.type !== 'page' && !isCustomBlockType(block.type);
export const isListBlock = (block) => block.type === 'bulleted' || block.type === 'numbered' || block.type === 'todo';
