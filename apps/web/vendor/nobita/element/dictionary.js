export function createTranslator(dictionary) {
    const messages = dictionary && Object.assign(Object.create(null), dictionary);
    return (key, value) => {
        const message = messages?.[key] ?? key;
        return value === undefined ? message : message.replace(/\{(?:name|count)\}/gu, () => String(value));
    };
}
