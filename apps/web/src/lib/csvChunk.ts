export const CLIENT_MAX_ROWS = 20_000;
export const CLIENT_MAX_BYTES = 20 * 1024 * 1024;
export const CHUNK_MAX_ROWS = 2_000;
export const CHUNK_MAX_BYTES = 1_500_000;
export const CHUNK_MAX_JSON_BYTES = 2_000_000;

export type CsvChunk = {
  csv: string;
  /** 1-indexed file record number of the first data row in this chunk (header is row 1, first data row is row 2). */
  startRow: number;
  rowCount: number;
};

export type CsvChunkSplitResult = {
  totalRows: number;
  chunks: CsvChunk[];
};

export type CsvRowError = { row: number; message: string };

const encoder = new TextEncoder();
const utf8Bytes = (s: string): number => encoder.encode(s).length;

/**
 * Splits raw RFC-4180 CSV text into complete raw record strings (without trailing CRLF/LF).
 * Handles UTF-8 BOM, quoted commas/newlines, and escaped quotes ("").
 * Blank lines outside quotes are skipped while keeping non-empty records verbatim.
 */
function splitRawCsvRecords(rawCsv: string): { header: string; dataRecords: string[] } {
  const text = rawCsv.charCodeAt(0) === 0xfeff ? rawCsv.slice(1) : rawCsv;
  const records: string[] = [];
  let start = 0;
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      const rec = text.slice(start, i);
      if (rec.trim() !== '') records.push(rec);
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      start = i + 1;
    }
  }
  if (inQuotes) {
    throw new Error('CSVの引用符（"）が閉じられていません。');
  }
  const tail = text.slice(start);
  if (tail.trim() !== '') records.push(tail);

  if (records.length === 0) {
    throw new Error('CSVのヘッダー行がありません。');
  }
  return { header: records[0], dataRecords: records.slice(1) };
}

export function splitCsvIntoChunks(rawCsv: string): CsvChunkSplitResult {
  if (!rawCsv.trim()) {
    throw new Error('CSVデータが空です。');
  }
  const { header, dataRecords } = splitRawCsvRecords(rawCsv);
  if (dataRecords.length > CLIENT_MAX_ROWS) {
    throw new Error(`一度に取り込めるのは最大 ${CLIENT_MAX_ROWS.toLocaleString('ja-JP')} 行までです（現在 ${dataRecords.length.toLocaleString('ja-JP')} 行）。`);
  }
  if (dataRecords.length === 0) {
    return { totalRows: 0, chunks: [{ csv: header, startRow: 2, rowCount: 0 }] };
  }

  const headerBytes = utf8Bytes(header) + 1; // + '\n'
  const headerJsonBytes = utf8Bytes(JSON.stringify(header + '\n'));
  if (headerBytes > CHUNK_MAX_BYTES || headerJsonBytes > CHUNK_MAX_JSON_BYTES) {
    throw new Error('CSVのヘッダー行が大きすぎます。');
  }

  const chunks: CsvChunk[] = [];
  let buf: string[] = [];
  let bufBytes = headerBytes;
  let bufJsonBytes = headerJsonBytes;
  let chunkStartRow = 2;

  for (let i = 0; i < dataRecords.length; i += 1) {
    const rec = dataRecords[i];
    const recBytes = utf8Bytes(rec) + 1;
    // Account for JSON escaping (e.g. backslashes, quotes, control chars) plus newline escape "\\n".
    const recJsonBytes = utf8Bytes(JSON.stringify(rec)) + 2;
    if (headerBytes + recBytes > CHUNK_MAX_BYTES || headerJsonBytes + recJsonBytes > CHUNK_MAX_JSON_BYTES) {
      throw new Error(`${i + 2}行目のデータが大きすぎます（1チャンク上限 1.5MB / JSON 2MB 超過）。`);
    }
    if (buf.length > 0 && (buf.length >= CHUNK_MAX_ROWS || bufBytes + recBytes > CHUNK_MAX_BYTES || bufJsonBytes + recJsonBytes > CHUNK_MAX_JSON_BYTES)) {
      chunks.push({
        csv: header + '\n' + buf.join('\n'),
        startRow: chunkStartRow,
        rowCount: buf.length,
      });
      buf = [];
      bufBytes = headerBytes;
      bufJsonBytes = headerJsonBytes;
      chunkStartRow = i + 2;
    }
    buf.push(rec);
    bufBytes += recBytes;
    bufJsonBytes += recJsonBytes;
  }

  if (buf.length > 0) {
    chunks.push({
      csv: header + '\n' + buf.join('\n'),
      startRow: chunkStartRow,
      rowCount: buf.length,
    });
  }

  return { totalRows: dataRecords.length, chunks };
}

export function remapChunkErrors(errors: CsvRowError[], startRow: number): CsvRowError[] {
  return errors.map((e) => ({
    row: startRow + (e.row - 2),
    message: e.message,
  }));
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return '"' + value.replaceAll('"', '""') + '"';
  }
  return value;
}

export function buildErrorCsv(errors: CsvRowError[]): string {
  const lines = ['行番号,エラー内容'];
  for (const e of errors) {
    lines.push(`${e.row},${escapeCsvCell(e.message)}`);
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
