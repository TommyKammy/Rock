import { blocksToPlainText, createBlock, createDoc, type Doc } from '../../vendor/nobita/core/index.js';

/**
 * Converts Rock's stored plain text to a Nobita document literally: every line becomes a paragraph block.
 * No Markdown parsing happens here, so characters such as *, [, ], #, >, backslashes and URLs are preserved.
 */
export function docFromPlainText(text: string): Doc {
  const normalized = (text ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks = lines.map((line) => createBlock('paragraph', { text: line }));
  return createDoc({ title: '', blocks: blocks.length ? blocks : [createBlock('paragraph')] });
}

function blockLiteralText(block: Doc['blocks'][number]): string {
  if (block.type === 'paragraph') {
    const own = block.text.map((run) => run.text).join('');
    const children = block.children.length ? block.children.map(blockLiteralText).join('\n') : '';
    return children ? own + '\n' + children : own;
  }
  // Rich blocks created in the editor keep their familiar Markdown-like text representation.
  return blocksToPlainText([block]);
}

/**
 * Converts the edited document back to Rock's plain-text storage without dropping blank lines or altering literal text.
 * Inline formatting is intentionally not persisted (Rock stores plain text); block text itself is never reinterpreted.
 */
export function plainTextFromDoc(doc: Doc): string {
  return doc.blocks.map(blockLiteralText).join('\n');
}
