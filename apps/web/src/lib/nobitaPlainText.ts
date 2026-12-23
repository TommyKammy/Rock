import { blocksToPlainText, createBlock, createDoc, isTextualBlock, type Doc } from '../../vendor/nobita/core/index.js';

type Block = Doc['blocks'][number];
type Point = { blockId?: string; offset?: number };
export type TextSelection = { anchor?: Point; focus?: Point };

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

const blockText = (block: Block): string => block.text.map((run) => run.text).join('');
const normalizeInput = (raw: string): string => raw.replace(/\r\n?/g, '\n');
const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(value, max));
const paragraphBlocks = (lines: string[]): Block[] => lines.map((line) => createBlock('paragraph', { text: line }));

/**
 * Inserts literal clipboard/typed text into a top-level textual block, keeping every line as plain text.
 * The first pasted line continues the current block (replacing the selected range); following lines become
 * new paragraph blocks inserted right after it, and the unselected suffix moves to the end of the last line.
 * Returns null for block types this path does not handle (caller should fall back to Nobita).
 */
export function insertLiteralText(doc: Doc, blockId: string, start: number, end: number, rawText: string): LiteralInsertion | null {
  const index = doc.blocks.findIndex((b) => b.id === blockId);
  if (index < 0) return null;
  const block = doc.blocks[index];
  if (!isTextualBlock(block) || block.type === 'code') return null;
  const current = blockText(block);
  const from = clamp(Math.min(start, end), 0, current.length);
  const to = clamp(Math.max(start, end), from, current.length);
  const lines = normalizeInput(rawText).split('\n');
  const before = current.slice(0, from);
  const after = current.slice(to);
  const nextBlocks = [...doc.blocks];
  if (lines.length === 1) {
    const nextText = before + lines[0] + after;
    nextBlocks[index] = { ...block, text: [{ text: nextText }] } as Block;
    return { doc: { ...doc, blocks: nextBlocks }, blockId: block.id, offset: before.length + lines[0].length };
  }
  nextBlocks[index] = { ...block, text: [{ text: before + lines[0] }] } as Block;
  const inserted = paragraphBlocks(lines.slice(1, -1));
  const lastText = lines[lines.length - 1] + after;
  const last = createBlock('paragraph', { text: lastText });
  inserted.push(last);
  nextBlocks.splice(index + 1, 0, ...inserted);
  return { doc: { ...doc, blocks: nextBlocks }, blockId: last.id, offset: lines[lines.length - 1].length };
}

/**
 * Replaces selected top-level blocks (Nobita block-selection mode, e.g. Cmd+A twice) with literal paragraphs.
 */
export function replaceBlocksWithLiteralText(doc: Doc, selectedIds: readonly string[], rawText: string): LiteralInsertion | null {
  const ids = new Set(selectedIds);
  const selected = doc.blocks.filter((b) => ids.has(b.id));
  if (selected.length === 0) return null;
  const firstIndex = doc.blocks.findIndex((b) => ids.has(b.id));
  const lines = normalizeInput(rawText).split('\n');
  const replacement = paragraphBlocks(lines);
  const nextBlocks: Block[] = [];
  for (let i = 0; i < doc.blocks.length; i += 1) {
    if (i === firstIndex) nextBlocks.push(...replacement);
    if (!ids.has(doc.blocks[i].id)) nextBlocks.push(doc.blocks[i]);
  }
  const last = replacement[replacement.length - 1];
  return { doc: { ...doc, blocks: nextBlocks }, blockId: last.id, offset: blockText(last).length };
}

/**
 * Replaces an editor selection with literal text. Same-block ranges continue in place; ranges spanning
 * multiple top-level blocks keep the unselected prefix/suffix and turn the selected span into plain paragraphs.
 */
export function replaceLiteralSelection(doc: Doc, selection: TextSelection, rawText: string): LiteralInsertion | null {
  const anchor = selection.anchor; const focus = selection.focus;
  if (!anchor?.blockId || !focus?.blockId) return null;
  if (anchor.blockId === focus.blockId) {
    const a = anchor.offset ?? 0; const f = focus.offset ?? 0;
    return insertLiteralText(doc, anchor.blockId, Math.min(a, f), Math.max(a, f), rawText);
  }
  const anchorIndex = doc.blocks.findIndex((b) => b.id === anchor.blockId);
  const focusIndex = doc.blocks.findIndex((b) => b.id === focus.blockId);
  if (anchorIndex < 0 || focusIndex < 0) return null;
  const forward = anchorIndex < focusIndex;
  const startIndex = forward ? anchorIndex : focusIndex;
  const endIndex = forward ? focusIndex : anchorIndex;
  const startOffset = forward ? (anchor.offset ?? 0) : (focus.offset ?? 0);
  const endOffset = forward ? (focus.offset ?? 0) : (anchor.offset ?? 0);
  const startBlock = doc.blocks[startIndex]; const endBlock = doc.blocks[endIndex];
  if (!isTextualBlock(startBlock) || !isTextualBlock(endBlock) || startBlock.type === 'code' || endBlock.type === 'code') return null;
  const startText = blockText(startBlock); const endText = blockText(endBlock);
  const before = startText.slice(0, clamp(startOffset, 0, startText.length));
  const after = endText.slice(clamp(endOffset, 0, endText.length));
  const lines = normalizeInput(rawText).split('\n');
  const head = { ...startBlock, text: [{ text: before + lines[0] }] } as Block;
  const tail = doc.blocks.slice(endIndex + 1);
  if (lines.length === 1) {
    head.text = [{ text: before + lines[0] + after }];
    return { doc: { ...doc, blocks: [...doc.blocks.slice(0, startIndex), head, ...tail] }, blockId: startBlock.id, offset: before.length + lines[0].length };
  }
  const middle = paragraphBlocks(lines.slice(1, -1));
  const last = createBlock('paragraph', { text: lines[lines.length - 1] + after });
  const next = [...doc.blocks.slice(0, startIndex), head, ...middle, last, ...tail];
  return { doc: { ...doc, blocks: next }, blockId: last.id, offset: lines[lines.length - 1].length };
}
