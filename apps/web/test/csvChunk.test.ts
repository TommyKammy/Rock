import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHUNK_MAX_JSON_BYTES, CHUNK_MAX_ROWS, CLIENT_MAX_ROWS, buildErrorCsv, remapChunkErrors, splitCsvIntoChunks } from '../src/lib/csvChunk.ts';

test('splitCsvIntoChunks handles BOM, CRLF, quoted commas, multiline fields, and escaped quotes', () => {
  const csv = [
    '\uFEFFname,notes',
    '"Corp, A","line1\nline2 ""quoted"""',
    'Corp B,"simple, note"',
  ].join('\r\n') + '\r\n';
  const result = splitCsvIntoChunks(csv);
  assert.equal(result.totalRows, 2);
  assert.equal(result.chunks.length, 1);
  assert.equal(result.chunks[0].startRow, 2);
  assert.equal(result.chunks[0].rowCount, 2);
  assert.match(result.chunks[0].csv, /^name,notes\n"Corp, A","line1\nline2 ""quoted"""\nCorp B,"simple, note"$/);
});

test('splitCsvIntoChunks splits 20,000 rows into 10 chunks and remaps error row numbers accurately', () => {
  const lines = ['code,name,unitPrice'];
  for (let i = 1; i <= CLIENT_MAX_ROWS; i += 1) {
    lines.push(`P-${i},Product ${i},100`);
  }
  const result = splitCsvIntoChunks(lines.join('\n'));
  assert.equal(result.totalRows, 20_000);
  assert.equal(result.chunks.length, 10);
  assert.equal(result.chunks[0].startRow, 2);
  assert.equal(result.chunks[0].rowCount, CHUNK_MAX_ROWS);
  assert.equal(result.chunks[1].startRow, 2002);
  assert.equal(result.chunks[9].startRow, 18002);
  assert.equal(result.chunks[9].rowCount, CHUNK_MAX_ROWS);

  // Header is repeated on every chunk.
  for (const chunk of result.chunks) {
    assert.ok(chunk.csv.startsWith('code,name,unitPrice\n'));
  }

  // Row 3 in chunk 2 (index 1, startRow 2002) maps to original file row 2003.
  const remapped = remapChunkErrors([{ row: 2, message: 'errA' }, { row: 3, message: 'errB' }], result.chunks[1].startRow);
  assert.deepEqual(remapped, [
    { row: 2002, message: 'errA' },
    { row: 2003, message: 'errB' },
  ]);

  const errCsv = buildErrorCsv([{ row: 2003, message: '定価が不正, "abc"' }]);
  assert.ok(errCsv.startsWith('\uFEFF行番号,エラー内容\r\n'));
  assert.ok(errCsv.includes('2003,"定価が不正, ""abc"""'));
});

test('splitCsvIntoChunks rejects 20,001 data rows and unclosed quotes', () => {
  const lines = ['code,name'];
  for (let i = 1; i <= CLIENT_MAX_ROWS + 1; i += 1) {
    lines.push(`P-${i},Product ${i}`);
  }
  assert.throws(() => splitCsvIntoChunks(lines.join('\n')), /20,000/);
  assert.throws(() => splitCsvIntoChunks('code,name\n"unclosed,ok'), /引用符/);
});

test('splitCsvIntoChunks keeps JSON-escaped backslash-heavy chunks within CHUNK_MAX_JSON_BYTES', () => {
  const lines = ['companyName,notes'];
  const backslashes = '\\'.repeat(4000);
  for (let i = 1; i <= 300; i += 1) {
    lines.push(`Corp ${i},${backslashes}`);
  }
  const result = splitCsvIntoChunks(lines.join('\n'));
  assert.ok(result.chunks.length >= 2, 'expected backslash-heavy CSV to split by JSON byte size');
  for (const chunk of result.chunks) {
    const jsonBytes = new TextEncoder().encode(JSON.stringify({ csv: chunk.csv, dryRun: true })).length;
    assert.ok(jsonBytes <= CHUNK_MAX_JSON_BYTES + 100, `chunk JSON bytes ${jsonBytes} exceeded limit`);
  }
});
