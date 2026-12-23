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

import { createBlock, createDoc, findBlock } from '../vendor/nobita/core/index.js';
import { insertLiteralText, replaceBlocksWithLiteralText, replaceLiteralSelection } from '../src/lib/nobitaPlainText.ts';

const tree = (items: { text: string; children?: { text: string }[] }[]) => createDoc({ title: '', blocks: items.map((x) => createBlock('paragraph', { text: x.text, ...(x.children ? { children: x.children.map((c) => createBlock('paragraph', { text: c.text })) } : {}) })) });

test('block selection replacement drops all selected blocks and inserts literal paragraphs', () => {
  const doc = docFromPlainText('aaa\nbbb\nccc');
  const r = replaceBlocksWithLiteralText(doc, doc.blocks.map((b) => b.id), '置換1\n\n- 5*3*2')!;
  assert.equal(plainTextFromDoc(r.doc), '置換1\n\n- 5*3*2');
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

test('indented children survive range deletion and never split pasted lines (A/B/D)', () => {
  const a = tree([{ text: '件名' }, { text: '担当', children: [{ text: '詳細メモ' }] }, { text: '末尾' }]);
  const ra = replaceLiteralSelection(a, { anchor: { blockId: a.blocks[0].id, offset: 0 }, focus: { blockId: a.blocks[1].id, offset: 2 } }, 'X')!;
  assert.equal(plainTextFromDoc(ra.doc), 'X\n詳細メモ\n末尾');
  const b = tree([{ text: 'a', children: [{ text: 'child' }] }, { text: 'b' }, { text: 'end' }]);
  const rb = replaceLiteralSelection(b, { anchor: { blockId: b.blocks[0].id, offset: 0 }, focus: { blockId: b.blocks[1].id, offset: 1 } }, 'X')!;
  assert.equal(plainTextFromDoc(rb.doc), 'X\nend');
  const d = tree([{ text: 'a', children: [{ text: 'child' }] }, { text: 'b' }]);
  const rd = insertLiteralText(d, d.blocks[0].id, 1, 1, '1\n2')!;
  assert.equal(plainTextFromDoc(rd.doc), 'a1\n2\nchild\nb');
  assert.equal(findBlock(rd.doc.blocks, rd.blockId)?.children.length, 1);
});

test('block selection removes selected nested children too (C) and nested paste stays literal', () => {
  const c = tree([{ text: 'a', children: [{ text: 'child' }] }, { text: 'b' }, { text: 'end' }]);
  const childId = c.blocks[0].children[0].id;
  const rc = replaceBlocksWithLiteralText(c, [childId, c.blocks[1].id], 'X')!;
  assert.equal(plainTextFromDoc(rc.doc), 'a\nX\nend');
  const nested = tree([{ text: 'parent', children: [{ text: 'child' }] }]);
  const nestedId = nested.blocks[0].children[0].id;
  const pasted = '- 5*3*2\n\n[x](https://e.com)';
  const rn = insertLiteralText(nested, nestedId, 5, 5, pasted)!;
  assert.equal(plainTextFromDoc(rn.doc), 'parent\nchild' + pasted);
});

test('rich numbered lists keep sequential numbers, including nested items and mixed paragraphs', () => {
  const list = createDoc({ title: '', blocks: [
    createBlock('numbered', { text: 'A' }), createBlock('numbered', { text: 'B' }), createBlock('numbered', { text: 'C' }),
  ] });
  assert.equal(plainTextFromDoc(list), '1. A\n2. B\n3. C');
  const nested = createDoc({ title: '', blocks: [
    createBlock('numbered', { text: 'A', children: [createBlock('numbered', { text: '子1' }), createBlock('numbered', { text: '子2' })] }),
    createBlock('numbered', { text: 'B' }),
  ] });
  assert.equal(plainTextFromDoc(nested), '1. A\n  1. 子1\n  2. 子2\n2. B');
  const mixed = createDoc({ title: '', blocks: [
    createBlock('paragraph', { text: '前置き' }), createBlock('numbered', { text: 'A' }), createBlock('numbered', { text: 'B' }), createBlock('paragraph', { text: 'まとめ' }),
  ] });
  assert.equal(plainTextFromDoc(mixed), '前置き\n1. A\n2. B\nまとめ');
});

test('literal insertion keeps blank lines, suffix text and selection replacement intact', () => {
  const atEnd = docFromPlainText('abc');
  const r1 = insertLiteralText(atEnd, atEnd.blocks[0].id, 3, 3, 'X\n\nY')!;
  assert.equal(plainTextFromDoc(r1.doc), 'abcX\n\nY');
  assert.equal(r1.blockId, r1.doc.blocks[2].id); assert.equal(r1.offset, 1);
  const middle = docFromPlainText('abcdef');
  const r2 = insertLiteralText(middle, middle.blocks[0].id, 3, 3, '1\n2')!;
  assert.equal(plainTextFromDoc(r2.doc), 'abc1\n2def');
  const selected = docFromPlainText('abcdef');
  assert.equal(plainTextFromDoc(insertLiteralText(selected, selected.blocks[0].id, 2, 4, 'X\nY')!.doc), 'abX\nYef');
  const single = docFromPlainText('abcd');
  assert.equal(plainTextFromDoc(insertLiteralText(single, single.blocks[0].id, 2, 2, 'XY')!.doc), 'abXYcd');
  const pastedRich = '- 資料: [見積](https://example.com/x)\n- 数量 5*3*2'; const empty = docFromPlainText('');
  const r3 = insertLiteralText(empty, empty.blocks[0].id, 0, 0, pastedRich)!;
  assert.equal(plainTextFromDoc(r3.doc), pastedRich);
  assert.ok(r3.doc.blocks.every((b) => b.type === 'paragraph'));
});

test('issue #63 regression: nested range replacement keeps unselected descendants in document order', () => {
  const loss = createDoc({ title: '', blocks: [
    createBlock('paragraph', { text: '件名' }),
    createBlock('paragraph', { text: '担当', children: [createBlock('paragraph', { text: 'メモ1' }), createBlock('paragraph', { text: 'メモ2' })] }),
    createBlock('paragraph', { text: '末尾' }),
  ] });
  const r1 = replaceLiteralSelection(loss, {
    anchor: { blockId: loss.blocks[0].id, offset: 0 },
    focus: { blockId: loss.blocks[1].children[0].id, offset: 3 },
  }, 'X')!;
  assert.equal(plainTextFromDoc(r1.doc), 'X\nメモ2\n末尾');

  const order = createDoc({ title: '', blocks: [
    createBlock('paragraph', { text: 'a', children: [
      createBlock('paragraph', { text: 'c1', children: [createBlock('paragraph', { text: 'g' })] }),
      createBlock('paragraph', { text: 'c2' }),
    ] }),
    createBlock('paragraph', { text: 'z' }),
  ] });
  const r2 = replaceLiteralSelection(order, {
    anchor: { blockId: order.blocks[0].id, offset: 0 },
    focus: { blockId: order.blocks[0].children[0].id, offset: 2 },
  }, 'X')!;
  assert.equal(plainTextFromDoc(r2.doc), 'X\ng\nc2\nz');

  const nestedStart = createDoc({ title: '', blocks: [
    createBlock('paragraph', { text: 'a' }),
    createBlock('paragraph', { text: 'b', children: [createBlock('paragraph', { text: 'c1' }), createBlock('paragraph', { text: 'c2' })] }),
    createBlock('paragraph', { text: 'z' }),
  ] });
  const r3 = replaceLiteralSelection(nestedStart, {
    anchor: { blockId: nestedStart.blocks[0].id, offset: 0 },
    focus: { blockId: nestedStart.blocks[1].children[0].id, offset: 2 },
  }, 'X')!;
  assert.equal(plainTextFromDoc(r3.doc), 'X\nc2\nz');
});
