import { duplicateBlockTree } from "../core/index.js";
import { serializeBlocksForClipboard } from './clipboard.js';
export function writeClipboardData(data, payload) {
    if (!data)
        return;
    data.setData('text/plain', payload.text);
    data.setData('text/html', payload.html);
    data.setData('application/x-nobita+json', payload.json);
}
export async function writeBlocksToClipboard(blocks, resolveDatabase) {
    const payload = serializeBlocksForClipboard(blocks, resolveDatabase, blocks.map(duplicateBlockTree));
    if (await writeModernClipboard(payload, true))
        return;
    if (writeLegacyClipboard(payload.text, payload))
        return;
    if (await writeModernClipboard(payload, false))
        return;
    try {
        await navigator.clipboard?.writeText(payload.text);
    }
    catch {
        // Clipboard access can be denied; leave the document untouched.
    }
}
async function writeModernClipboard(payload, includeJson) {
    const clipboard = navigator.clipboard;
    if (!clipboard?.write || typeof ClipboardItem === 'undefined')
        return false;
    const data = {
        'text/plain': new Blob([payload.text], { type: 'text/plain' }),
        'text/html': new Blob([payload.html], { type: 'text/html' }),
    };
    if (includeJson) {
        data['application/x-nobita+json'] = new Blob([payload.json], {
            type: 'application/x-nobita+json',
        });
    }
    try {
        await clipboard.write([new ClipboardItem(data)]);
        return true;
    }
    catch {
        return false;
    }
}
function writeLegacyClipboard(text, payload) {
    if (typeof document.execCommand !== 'function' || !document.body) {
        return false;
    }
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.left = '-9999px';
    field.style.top = '0';
    field.style.opacity = '0';
    field.style.pointerEvents = 'none';
    const onCopy = (event) => {
        if (!payload || !event.clipboardData)
            return;
        event.preventDefault();
        writeClipboardData(event.clipboardData, payload);
    };
    if (payload)
        document.addEventListener('copy', onCopy, true);
    document.body.append(field);
    try {
        field.focus();
        field.select();
        return document.execCommand('copy');
    }
    catch {
        return false;
    }
    finally {
        field.remove();
        document.removeEventListener('copy', onCopy, true);
    }
}
export async function writePlainTextToClipboard(text) {
    if (typeof navigator.clipboard?.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(text);
            return;
        }
        catch {
            // Fall through to the legacy path.
        }
    }
    writeLegacyClipboard(text);
}
