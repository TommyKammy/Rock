import { blocksToPlainText, createBlock, createDoc, isTextualBlock, type Doc } from '../../vendor/nobita/core/index.js';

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

/**
 * Serializes blocks to plain text. Paragraphs stay literal (including blank lines). Contiguous rich blocks
 * (for example numbered lists or nested list items) are handed to Nobita together so list numbering is kept.
 */
function blocksLiteralText(blocks: Doc['blocks']): string {
  const out: string[] = [];
  let rich: Doc['blocks'] = [];
  const flushRich = () => {
    if (!rich.length) return;
    out.push(blocksToPlainText(rich));
    rich = [];
  };
  for (const block of blocks) {
    if (block.type === 'paragraph') {
      flushRich();
      const own = block.text.map((run) => run.text).join('');
      const children = block.children.length ? blocksLiteralText(block.children) : '';
      out.push(children ? own + '\n' + children : own);
    } else {
      rich.push(block);
    }
  }
  flushRich();
  return out.join('\n');
}

/**
 * Converts the edited document back to Rock's plain-text storage without dropping blank lines or altering literal text.
 * Inline formatting is intentionally not persisted (Rock stores plain text); block text itself is never reinterpreted.
 */
export function plainTextFromDoc(doc: Doc): string {
  return blocksLiteralText(doc.blocks);
}

export type LiteralInsertion = { doc: Doc; blockId: string; offset: number };

/**
 * Inserts literal clipboard/typed text into a top-level textual block, keeping every line as plain text.
 * The first pasted line continues the current block (replacing the selected range); following lines become
 * new paragraph blocks inserted right after it, and the unselected suffix moves to the end of the last line.
 * Returns null for selections that this simple editor path does not handle (caller should fall back to Nobita).
 */
export function insertLiteralText(doc: Doc, blockId: string, start: number, end: number, rawText: string): LiteralInsertion | null {
  const index = doc.blocks.findIndex((b) => b.id === blockId);
  if (index < 0) return null;
  const block = doc.blocks[index];
  if (block.children.length > 0 || !isTextualBlock(block) || block.type === 'code') return null;
  const current = block.text.map((run) => run.text).join('');
  const from = Math.max(0, Math.min(start, end, current.length));
  const to = Math.max(from, Math.max(start, end));
  const boundedTo = Math.min(to, current.length);
  const normalized = rawText.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const before = current.slice(0, from);
  const after = current.slice(boundedTo);
  const nextBlocks = [...doc.blocks];
  if (lines.length === 1) {
    const nextText = before + lines[0] + after;
    nextBlocks[index] = { ...block, text: [{ text: nextText }] } as typeof block;
    return { doc: { ...doc, blocks: nextBlocks }, blockId: block.id, offset: before.length + lines[0].length };
  }
  nextBlocks[index] = { ...block, text: [{ text: before + lines[0] }] } as typeof block;
  const inserted = lines.slice(1, -1).map((line) => createBlock('paragraph', { text: line }));
  const lastText = lines[lines.length - 1] + after;
  const last = createBlock('paragraph', { text: lastText });
  inserted.push(last);
  nextBlocks.splice(index + 1, 0, ...inserted);
  return { doc: { ...doc, blocks: nextBlocks }, blockId: last.id, offset: lines[lines.length - 1].length };
}
