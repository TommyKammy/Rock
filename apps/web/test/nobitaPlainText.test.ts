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
