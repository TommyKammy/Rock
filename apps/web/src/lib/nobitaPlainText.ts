import { blocksToPlainText, createBlock, createDoc, findBlock, flattenBlocks, insertBlocksAfter, isTextualBlock, updateBlock, type Doc } from '../../vendor/nobita/core/index.js';
import { applyDeletion } from '../../vendor/nobita/element/selection.js';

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
 * Inserts literal clipboard/typed text at a caret/range in any textual block (top-level or nested child).
 * The first line continues the block at the caret. Further lines become paragraph siblings inserted after the block;
 * if the original block has indented children they move to the last inserted line so they never split the pasted lines.
 * Returns null for block types this path does not handle (caller should fall back to Nobita).
 */
export function insertLiteralText(doc: Doc, blockId: string, start: number, end: number, rawText: string): LiteralInsertion | null {
  const block = findBlock(doc.blocks, blockId);
  if (!block || !isTextualBlock(block) || block.type === 'code') return null;
  const current = blockText(block);
  const from = clamp(Math.min(start, end), 0, current.length);
  const to = clamp(Math.max(start, end), from, current.length);
  const lines = normalizeInput(rawText).split('\n');
  const before = current.slice(0, from);
  const after = current.slice(to);
  if (lines.length === 1) {
    const nextText = before + lines[0] + after;
    const nextDoc = updateBlock(doc, block.id, (b) => ({ ...b, text: [{ text: nextText }] }));
    return { doc: nextDoc, blockId: block.id, offset: before.length + lines[0].length };
  }
  const movedChildren = block.children;
  const parentUpdated = updateBlock(doc, block.id, (b) => ({
    ...b, text: [{ text: before + lines[0] }], ...(movedChildren.length ? { children: [] } : {}),
  }));
  const inserted = paragraphBlocks(lines.slice(1, -1));
  const lastText = lines[lines.length - 1] + after;
  const last = createBlock('paragraph', { text: lastText, ...(movedChildren.length ? { children: movedChildren } : {}) });
  inserted.push(last);
  const nextDoc = insertBlocksAfter(parentUpdated, block.id, inserted);
  return { doc: nextDoc, blockId: last.id, offset: lines[lines.length - 1].length };
}

/**
 * Replaces block-selection items (top-level or nested) with literal paragraphs. Every selected block and its
 * descendants are removed; the replacements take the first selected block's position among its siblings.
 */
export function replaceBlocksWithLiteralText(doc: Doc, selectedIds: readonly string[], rawText: string): LiteralInsertion | null {
  if (selectedIds.length === 0) return null;
  const flat = flattenBlocks(doc.blocks);
  const selected = new Set<string>(selectedIds);
  const expand = (block: Block) => {
    if (!selected.has(block.id)) return;
    for (const child of block.children) { selected.add(child.id); expand(child); }
  };
  for (const block of flat) expand(block);
  if (!flat.some((b) => selected.has(b.id))) return null;
  const replacement = paragraphBlocks(normalizeInput(rawText).split('\n'));
  const inserted = { done: false };
  const transform = (list: Block[]): { blocks: Block[]; changed: boolean } => {
    let changed = false; const out: Block[] = [];
    for (const block of list) {
      if (selected.has(block.id)) {
        changed = true;
        if (!inserted.done) { out.push(...replacement); inserted.done = true; }
        continue;
      }
      if (block.children.length > 0) {
        const nested = transform(block.children);
        if (nested.changed) { changed = true; out.push({ ...block, children: nested.blocks }); continue; }
      }
      out.push(block);
    }
    return { blocks: changed ? out : list, changed };
  };
  const result = transform(doc.blocks);
  if (!result.changed || !inserted.done) return null;
  const last = replacement[replacement.length - 1];
  return { doc: { ...doc, blocks: result.blocks }, blockId: last.id, offset: blockText(last).length };
}

/**
 * Replaces an editor text selection with literal text. Nobita's tree-aware applyDeletion first removes the
 * selected range (preserving unselected descendants and removing selected children); the literal text is then
 * inserted at its caret. This handles selections inside one block or spanning multiple indented blocks.
 */
export function replaceLiteralSelection(doc: Doc, selection: TextSelection, rawText: string): LiteralInsertion | null {
  const anchor = selection.anchor; const focus = selection.focus;
  if (!anchor?.blockId || !focus?.blockId) return null;
  const startBlock = findBlock(doc.blocks, anchor.blockId);
  const endBlock = findBlock(doc.blocks, focus.blockId);
  if (!startBlock || !endBlock) return null;
  const deleted = applyDeletion(doc, {
    anchor: { blockId: anchor.blockId, offset: anchor.offset ?? 0 },
    focus: { blockId: focus.blockId, offset: focus.offset ?? 0 },
  });
  if (!deleted.caret) return null;
  return insertLiteralText(deleted.doc, deleted.caret.blockId, deleted.caret.offset, deleted.caret.offset, rawText);
}
