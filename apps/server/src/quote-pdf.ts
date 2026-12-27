// Quote PDF generator powered by @pdfme/generator (MIT) and @pdfme/schemas (MIT).
// Dynamically paginates all quote lines and long notes across A4 pages so printed totals always match
// line items with zero truncation. Loads a CJK font from ROCK_PDF_FONT_PATH (or OS TTF/OTF paths) when
// available; otherwise uses @pdfme's bundled fallback font with safe ASCII sanitization.
import { existsSync, readFileSync } from 'node:fs';
import { BLANK_PDF, type Font, type Schema, type Template } from '@pdfme/common';
import { generate } from '@pdfme/generator';
import { line, text } from '@pdfme/schemas';

export type QuotePdfLine = {
  line_no: number;
  description: string;
  quantity: number;
  unit_price: number;
  discount_bp: number;
  net_amount: number;
  tax_rate_bp: number;
};

export type QuotePdfTaxBreakdown = {
  tax_rate_bp: number;
  taxable_amount: number;
  tax_amount: number;
};

export type QuotePdfInput = {
  quote_number: string;
  title: string;
  deal_name: string;
  owner_name: string;
  status: string;
  valid_until: string | null;
  notes: string;
  subtotal: number;
  discount_total: number;
  total: number;
  tax_rounding: 'floor' | 'round' | 'ceil';
  tax_total: number;
  grand_total: number;
  tax_breakdown: QuotePdfTaxBreakdown[];
  lines: QuotePdfLine[];
  confirmed_at: string | null;
};

const CANDIDATE_CJK_FONTS = [
  '/usr/share/fonts/opentype/ipafont-gothic/ipagp.ttf',
  '/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf',
  '/usr/share/fonts/truetype/fonts-japanese-gothic.ttf',
  '/usr/share/fonts/opentype/noto/NotoSansJP-Regular.otf',
  '/usr/share/fonts/truetype/noto/NotoSansJP-Regular.ttf',
  '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
  '/Library/Fonts/Arial Unicode.ttf',
];

let cachedFont: { data: Uint8Array<ArrayBuffer>; name: string } | null | undefined;

function readFontBytes(path: string): Uint8Array<ArrayBuffer> {
  const buf = readFileSync(path);
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

function loadCjkFont(): { data: Uint8Array<ArrayBuffer>; name: string } | null {
  const configured = process.env.ROCK_PDF_FONT_PATH?.trim();
  if (configured) {
    if (existsSync(configured) && /\.(ttf|otf)$/i.test(configured)) {
      return { data: readFontBytes(configured), name: 'RockCJK' };
    }
    return null;
  }
  if (cachedFont !== undefined) return cachedFont;
  for (const path of CANDIDATE_CJK_FONTS) {
    if (existsSync(path)) {
      try {
        cachedFont = { data: readFontBytes(path), name: 'RockCJK' };
        return cachedFont;
      } catch {
        // try next candidate
      }
    }
  }
  cachedFont = null;
  return null;
}

const formatYen = (amount: number, unicode: boolean): string =>
  `${unicode ? '¥' : 'JPY '}${Math.trunc(amount).toLocaleString('en-US')}`;

const safeText = (value: string, hasCjk: boolean): string => {
  const cleaned = String(value ?? '').replace(/\r\n/g, '\n');
  if (hasCjk) return cleaned;
  return cleaned.replace(/[^\x09\x0A\x20-\x7E]/g, '?');
};

function wrapText(str: string, maxUnits: number): string[] {
  const out: string[] = [];
  for (const rawLine of str.split('\n')) {
    if (rawLine.length === 0) {
      out.push('');
      continue;
    }
    let idx = 0;
    while (idx < rawLine.length) {
      out.push(rawLine.slice(idx, idx + maxUnits));
      idx += maxUnits;
    }
  }
  return out.length ? out : [''];
}

const ROUNDING_LABELS: Record<'floor' | 'round' | 'ceil', { ja: string; en: string }> = {
  floor: { ja: '切り捨て', en: 'floor' },
  round: { ja: '四捨五入', en: 'half-up' },
  ceil: { ja: '切り上げ', en: 'ceil' },
};

/** Fails closed when input contains non-ASCII text and no CJK font is available, preventing '?' data loss. */
const hasNonAscii = (input: QuotePdfInput): boolean => {
  const parts = [input.quote_number, input.title, input.deal_name, input.owner_name, input.status, input.notes, ...input.lines.map((l) => l.description)];
  return parts.some((s) => /[^\x09\x0A\x0D\x20-\x7E]/.test(String(s ?? '')));
};

/** Generates a multi-page A4 PDF byte buffer containing ALL lines and full notes without truncation. */
export async function generateQuotePdf(input: QuotePdfInput): Promise<Uint8Array> {
  const cjk = loadCjkFont();
  const hasCjk = Boolean(cjk);
  if (!hasCjk && hasNonAscii(input)) {
    throw new Error('PDF_CJK_FONT_MISSING');
  }
  const fontName = cjk ? cjk.name : undefined;
  const fontOpt: Font | undefined = cjk ? { [cjk.name]: { data: cjk.data, fallback: true } } : undefined;
  const styleFont = fontName ? { fontName } : {};

  // Build wrapped text rows with conservative character limits so even wide glyphs ('W' / CJK) never
  // force secondary wrapping inside @pdfme that could overflow the page box.
  const wrapWidth = hasCjk ? 36 : 48;
  const detailRows: string[] = [];
  for (const l of input.lines) {
    const rate = `${Math.round(l.tax_rate_bp / 100)}%`;
    const disc = l.discount_bp > 0 ? `-${(l.discount_bp / 100).toFixed(l.discount_bp % 100 === 0 ? 0 : 2)}%` : '0%';
    const fullDesc = safeText(l.description, hasCjk);
    const wrappedDesc = wrapText(fullDesc, wrapWidth);
    detailRows.push(`${String(l.line_no).padStart(3, '0')}  ${wrappedDesc[0]}`);
    for (let i = 1; i < wrappedDesc.length; i += 1) {
      detailRows.push(`     ${wrappedDesc[i]}`);
    }
    detailRows.push(`     qty ${l.quantity}  |  unit ${formatYen(l.unit_price, hasCjk)}  |  disc ${disc}  |  tax ${rate}  |  net ${formatYen(l.net_amount, hasCjk)}`);
  }

  const taxLines = input.tax_breakdown.map(
    (b) => `${hasCjk ? '税率' : 'Tax'} ${Math.round(b.tax_rate_bp / 100)}%: ${hasCjk ? '対象額' : 'base'} ${formatYen(b.taxable_amount, hasCjk)} / ${hasCjk ? '税額' : 'tax'} ${formatYen(b.tax_amount, hasCjk)}`,
  );

  const summaryRows = [
    `${hasCjk ? '定価小計' : 'List Subtotal'}: ${formatYen(input.subtotal, hasCjk)}`,
    `${hasCjk ? '値引き合計' : 'Discount'}: -${formatYen(input.discount_total, hasCjk)}`,
    `${hasCjk ? '税抜合計' : 'Subtotal (excl. tax)'}: ${formatYen(input.total, hasCjk)}`,
    ...taxLines,
    `${hasCjk ? '消費税合計' : 'Tax Total'} (${hasCjk ? ROUNDING_LABELS[input.tax_rounding].ja : ROUNDING_LABELS[input.tax_rounding].en}): ${formatYen(input.tax_total, hasCjk)}`,
    `${hasCjk ? '税込合計' : 'Grand Total (incl. tax)'}: ${formatYen(input.grand_total, hasCjk)}`,
  ];

  const noteRows = input.notes
    ? [hasCjk ? '備考:' : 'Notes:', ...wrapText(safeText(input.notes, hasCjk), wrapWidth)]
    : [];

  const heading = hasCjk ? '御見積書' : 'QUOTE';
  // Put metadata INSIDE the paginated body flow so even 200-char titles never overlap line items.
  const metaRows = [
    ...wrapText(`${hasCjk ? '見積番号' : 'Quote No'}: ${safeText(input.quote_number, hasCjk)}`, wrapWidth),
    ...wrapText(`${hasCjk ? '件名' : 'Title'}: ${safeText(input.title || '-', hasCjk)}`, wrapWidth),
    ...wrapText(`${hasCjk ? '商談' : 'Deal'}: ${safeText(input.deal_name, hasCjk)}`, wrapWidth),
    ...wrapText(`${hasCjk ? '担当' : 'Owner'}: ${safeText(input.owner_name, hasCjk)}`, wrapWidth),
    `${hasCjk ? '状態' : 'Status'}: ${safeText(input.status, hasCjk)}`,
    `${hasCjk ? '有効期限' : 'Valid Until'}: ${safeText(input.valid_until ?? '-', hasCjk)}`,
  ];

  const linesPerPage = 42;
  const allBodyLines: string[] = [
    ...metaRows,
    '',
    hasCjk ? '【明細】' : '[Line Items]',
    ...detailRows,
    '',
    hasCjk ? '【合計】' : '[Summary]',
    ...summaryRows,
    ...(noteRows.length ? ['', ...noteRows] : []),
  ];

  const pages: string[][] = [];
  for (let cursor = 0; cursor < allBodyLines.length || pages.length === 0; cursor += linesPerPage) {
    pages.push(allBodyLines.slice(cursor, cursor + linesPerPage));
  }

  // Uniform A4 page schema (header + divider + generous body box) with one input entry per page.
  const pageSchema: Schema[] = [
    { name: 'header', type: 'text', position: { x: 15, y: 14 }, width: 180, height: 9, fontSize: 12, ...styleFont },
    { name: 'divider1', type: 'line', position: { x: 15, y: 24 }, width: 180, height: 0.4, color: '#333333' },
    { name: 'body', type: 'text', position: { x: 15, y: 29 }, width: 180, height: 250, fontSize: 8.5, lineHeight: 1.4, ...styleFont },
  ];

  const pageInputs = pages.map((lines, idx) => ({
    header: `${heading}  ${safeText(input.quote_number, hasCjk)}  (${idx + 1}/${pages.length})`,
    divider1: '',
    body: lines.join('\n'),
  }));

  const template: Template = { basePdf: BLANK_PDF, schemas: [pageSchema] };
  return generate({
    template,
    inputs: pageInputs,
    plugins: { text, line },
    ...(fontOpt ? { options: { font: fontOpt } } : {}),
  });
}
