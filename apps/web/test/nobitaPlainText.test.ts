import assert from 'node:assert/strict';
import { test } from 'node:test';
import { docFromPlainText, plainTextFromDoc } from '../src/lib/nobitaPlainText.ts';

const roundtrip = (text: string) => plainTextFromDoc(docFromPlainText(text));

test('plain text converts to literal paragraphs and round-trips without silently changing characters', () => {
  const cases = [
    '5*3*2', '[資料](https://example.com/x)', '段落1\n\n段落2', '3) C', 'C:\\temp\\*x',
    '# 見出しではない', '- 箇条書きではない', '> 引用ではない', '1. numbered-looking', 'a\n\nb\n', '先頭\n\n\n末尾',
    'https://example.com/a_b?x=1&y=2', '**太字**と__下線__と~~取消~~', '絵文字😀と全角　空白', '', '  前後の空白  ',
  ];
  for (const value of cases) assert.equal(roundtrip(value), value, JSON.stringify(value));
  assert.equal(roundtrip('a\r\nb\r\n'), 'a\nb\n', 'legacy CRLF is normalized to LF');
});

test('paragraphs map to lines and blank lines stay empty paragraphs', () => {
  const doc = docFromPlainText('one\n\ntwo');
  assert.equal(doc.blocks.length, 3);
  assert.ok(doc.blocks.every((b) => b.type === 'paragraph'));
  assert.deepEqual(doc.blocks.map((b) => b.text.map((r) => r.text).join('')), ['one', '', 'two']);
  assert.equal(plainTextFromDoc(doc), 'one\n\ntwo');
});

test('editing one paragraph keeps literal markdown-like text in untouched paragraphs', () => {
  const doc = docFromPlainText('5*3*2 = 30\n\n[資料](https://example.com/x)');
  doc.blocks[2].text = [{ text: '[資料](https://example.com/y)' }];
  assert.equal(plainTextFromDoc(doc), '5*3*2 = 30\n\n[資料](https://example.com/y)');
});

import { createBlock, createDoc } from '../vendor/nobita/core/index.js';
import { insertLiteralText } from '../src/lib/nobitaPlainText.ts';

test('rich numbered lists keep sequential numbers, including nested items and mixed paragraphs', () => {
  const list = createDoc({ title: '', blocks: [
    createBlock('numbered', { text: 'A' }),
    createBlock('numbered', { text: 'B' }),
    createBlock('numbered', { text: 'C' }),
  ] });
  assert.equal(plainTextFromDoc(list), '1. A\n2. B\n3. C');
  const nested = createDoc({ title: '', blocks: [
    createBlock('numbered', { text: 'A', children: [createBlock('numbered', { text: '子1' }), createBlock('numbered', { text: '子2' })] }),
    createBlock('numbered', { text: 'B' }),
  ] });
  assert.equal(plainTextFromDoc(nested), '1. A\n  1. 子1\n  2. 子2\n2. B');
  const mixed = createDoc({ title: '', blocks: [
    createBlock('paragraph', { text: '前置き' }),
    createBlock('numbered', { text: 'A' }),
    createBlock('numbered', { text: 'B' }),
    createBlock('paragraph', { text: 'まとめ' }),
  ] });
  assert.equal(plainTextFromDoc(mixed), '前置き\n1. A\n2. B\nまとめ');
});

test('literal insertion keeps blank lines, suffix text and selection replacement intact', () => {
  const atEnd = docFromPlainText('abc');
  const r1 = insertLiteralText(atEnd, atEnd.blocks[0].id, 3, 3, 'X\n\nY')!;
  assert.equal(plainTextFromDoc(r1.doc), 'abcX\n\nY');
  assert.deepEqual(r1.doc.blocks.map((b) => b.type), ['paragraph', 'paragraph', 'paragraph']);
  assert.equal(r1.blockId, r1.doc.blocks[2].id); assert.equal(r1.offset, 1);
  const middle = docFromPlainText('abcdef');
  const r2 = insertLiteralText(middle, middle.blocks[0].id, 3, 3, '1\n2')!;
  assert.equal(plainTextFromDoc(r2.doc), 'abc1\n2def');
  assert.equal(r2.offset, 1);
  const selected = docFromPlainText('abcdef');
  assert.equal(plainTextFromDoc(insertLiteralText(selected, selected.blocks[0].id, 2, 4, 'X\nY')!.doc), 'abX\nYef');
  const single = docFromPlainText('abcd');
  assert.equal(plainTextFromDoc(insertLiteralText(single, single.blocks[0].id, 2, 2, 'XY')!.doc), 'abXYcd');
  const pastedRich = '- 資料: [見積](https://example.com/x)\n- 数量 5*3*2'; const empty = docFromPlainText('');
  const r3 = insertLiteralText(empty, empty.blocks[0].id, 0, 0, pastedRich)!;
  assert.equal(plainTextFromDoc(r3.doc), pastedRich);
  assert.ok(r3.doc.blocks.every((b) => b.type === 'paragraph'));
});

import { replaceBlocksWithLiteralText, replaceLiteralSelection } from '../src/lib/nobitaPlainText.ts';

test('block selection replacement drops all selected blocks and inserts literal paragraphs', () => {
  const doc = docFromPlainText('aaa\nbbb\nccc');
  const r = replaceBlocksWithLiteralText(doc, doc.blocks.map((b) => b.id), '置換1\n\n- 5*3*2')!;
  assert.equal(plainTextFromDoc(r.doc), '置換1\n\n- 5*3*2');
  assert.deepEqual(r.doc.blocks.map((b) => b.type), ['paragraph', 'paragraph', 'paragraph']);
  const middle = docFromPlainText('上\n中1\n中2\n下');
  const r2 = replaceBlocksWithLiteralText(middle, [middle.blocks[1].id, middle.blocks[2].id], '新1\n新2')!;
  assert.equal(plainTextFromDoc(r2.doc), '上\n新1\n新2\n下');
});

test('multi-block text selection replacement keeps prefix/suffix literally without Markdown parsing', () => {
  const doc = docFromPlainText('pre aaa\nbbb\nccc suf');
  const r = replaceLiteralSelection(doc, { anchor: { blockId: doc.blocks[0].id, offset: 4 }, focus: { blockId: doc.blocks[2].id, offset: 3 } }, '段落1\n\n- 資料: [見積](https://example.com/x)\n- 5*3*2')!;
  assert.equal(plainTextFromDoc(r.doc), 'pre 段落1\n\n- 資料: [見積](https://example.com/x)\n- 5*3*2 suf');
  const oneLine = docFromPlainText('one\ntwo');
  const r2 = replaceLiteralSelection(oneLine, { anchor: { blockId: oneLine.blocks[0].id, offset: 0 }, focus: { blockId: oneLine.blocks[1].id, offset: 3 } }, 'X')!;
  assert.equal(plainTextFromDoc(r2.doc), 'X');
});
