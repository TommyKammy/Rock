// Quote PDF generator powered by @pdfme/generator (MIT) and @pdfme/schemas (MIT).
// Loads a CJK font from ROCK_PDF_FONT_PATH (or OS TTF/OTF paths) when available; otherwise uses
// @pdfme's bundled fallback font with safe ASCII transliteration of labels/non-ASCII glyphs so
// PDF export never crashes in minimal headless environments.
import { existsSync, readFileSync } from 'node:fs';
import { BLANK_PDF, type Font, type Template } from '@pdfme/common';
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
  '/usr/share/fonts/opentype/noto/NotoSansJP-Regular.otf',
  '/usr/share/fonts/truetype/noto/NotoSansJP-Regular.ttf',
  '/usr/share/fonts/truetype/fonts-japanese-gothic.ttf',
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
  // Replace non-printable/non-ASCII glyphs when using fallback font to avoid fontkit encoding failures.
  return cleaned.replace(/[^\x09\x0A\x20-\x7E]/g, '?');
};

const ROUNDING_LABELS: Record<'floor' | 'round' | 'ceil', { ja: string; en: string }> = {
  floor: { ja: '切り捨て', en: 'floor' },
  round: { ja: '四捨五入', en: 'half-up' },
  ceil: { ja: '切り上げ', en: 'ceil' },
};

/** Generates an A4 PDF byte buffer for a quote that has already passed Rock authorization/RLS checks. */
export async function generateQuotePdf(input: QuotePdfInput): Promise<Uint8Array> {
  const cjk = loadCjkFont();
  const hasCjk = Boolean(cjk);
  const fontName = cjk ? cjk.name : undefined;
  const fontOpt: Font | undefined = cjk ? { [cjk.name]: { data: cjk.data, fallback: true } } : undefined;
  const styleFont = fontName ? { fontName } : {};

  const lineRows = input.lines.slice(0, 40).map((l) => {
    const rate = `${Math.round(l.tax_rate_bp / 100)}%`;
    const disc = l.discount_bp > 0 ? `-${(l.discount_bp / 100).toFixed(l.discount_bp % 100 === 0 ? 0 : 2)}%` : '0%';
    return `${String(l.line_no).padStart(2, '0')}  ${safeText(l.description, hasCjk).slice(0, 42)}  |  qty ${l.quantity}  |  ${formatYen(l.unit_price, hasCjk)}  |  disc ${disc}  |  tax ${rate}  |  ${formatYen(l.net_amount, hasCjk)}`;
  });
  if (input.lines.length > 40) {
    lineRows.push(`... (${input.lines.length - 40} more lines)`);
  }

  const taxLines = input.tax_breakdown.map(
    (b) => `${hasCjk ? '税率' : 'Tax'} ${Math.round(b.tax_rate_bp / 100)}%: ${hasCjk ? '対象額' : 'base'} ${formatYen(b.taxable_amount, hasCjk)} / ${hasCjk ? '税額' : 'tax'} ${formatYen(b.tax_amount, hasCjk)}`,
  );

  const heading = hasCjk ? '御見積書' : 'QUOTE';
  const summaryText = [
    `${hasCjk ? '定価小計' : 'List Subtotal'}: ${formatYen(input.subtotal, hasCjk)}`,
    `${hasCjk ? '値引き合計' : 'Discount'}: -${formatYen(input.discount_total, hasCjk)}`,
    `${hasCjk ? '税抜合計' : 'Subtotal (excl. tax)'}: ${formatYen(input.total, hasCjk)}`,
    ...taxLines,
    `${hasCjk ? '消費税合計' : 'Tax Total'} (${hasCjk ? ROUNDING_LABELS[input.tax_rounding].ja : ROUNDING_LABELS[input.tax_rounding].en}): ${formatYen(input.tax_total, hasCjk)}`,
    `${hasCjk ? '税込合計' : 'Grand Total (incl. tax)'}: ${formatYen(input.grand_total, hasCjk)}`,
  ].join('\n');

  const metaText = [
    `${hasCjk ? '見積番号' : 'Quote No'}: ${safeText(input.quote_number, hasCjk)}`,
    `${hasCjk ? '件名' : 'Title'}: ${safeText(input.title || '-', hasCjk)}`,
    `${hasCjk ? '商談' : 'Deal'}: ${safeText(input.deal_name, hasCjk)}`,
    `${hasCjk ? '担当' : 'Owner'}: ${safeText(input.owner_name, hasCjk)}`,
    `${hasCjk ? '状態' : 'Status'}: ${safeText(input.status, hasCjk)}`,
    `${hasCjk ? '有効期限' : 'Valid Until'}: ${safeText(input.valid_until ?? '-', hasCjk)}`,
  ].join('\n');

  const template: Template = {
    basePdf: BLANK_PDF,
    schemas: [
      [
        { name: 'heading', type: 'text', position: { x: 15, y: 15 }, width: 180, height: 12, fontSize: 18, ...styleFont },
        { name: 'divider1', type: 'line', position: { x: 15, y: 29 }, width: 180, height: 0.5, color: '#333333' },
        { name: 'meta', type: 'text', position: { x: 15, y: 34 }, width: 180, height: 34, fontSize: 10, lineHeight: 1.4, ...styleFont },
        { name: 'linesHeading', type: 'text', position: { x: 15, y: 74 }, width: 180, height: 8, fontSize: 11, ...styleFont },
        { name: 'divider2', type: 'line', position: { x: 15, y: 83 }, width: 180, height: 0.3, color: '#888888' },
        { name: 'lines', type: 'text', position: { x: 15, y: 87 }, width: 180, height: 110, fontSize: 8.5, lineHeight: 1.45, ...styleFont },
        { name: 'divider3', type: 'line', position: { x: 15, y: 202 }, width: 180, height: 0.3, color: '#888888' },
        { name: 'summary', type: 'text', position: { x: 95, y: 207 }, width: 100, height: 42, fontSize: 9.5, lineHeight: 1.45, alignment: 'right', ...styleFont },
        { name: 'notes', type: 'text', position: { x: 15, y: 254 }, width: 180, height: 28, fontSize: 8.5, lineHeight: 1.35, ...styleFont },
      ],
    ],
  };

  const inputs = [
    {
      heading,
      divider1: '',
      meta: metaText,
      linesHeading: hasCjk ? '明細' : 'Line Items',
      divider2: '',
      lines: lineRows.join('\n'),
      divider3: '',
      summary: summaryText,
      notes: input.notes ? `${hasCjk ? '備考' : 'Notes'}: ${safeText(input.notes, hasCjk).slice(0, 600)}` : '',
    },
  ];

  const pdfBytes = await generate({
    template,
    inputs,
    plugins: { text, line },
    ...(fontOpt ? { options: { font: fontOpt } } : {}),
  });
  return pdfBytes;
}
