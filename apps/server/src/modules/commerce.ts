// CPQ-lite commerce module: product catalog, quotes with snapshot pricing, and discount approvals.
// Business data lives in Rock PostgreSQL. Draflow (when ROCK_APPROVAL_ENGINE=draflow) only coordinates the wait;
// Rock's own approval record, content hash and recalculation decide whether a quote may be confirmed.
import type { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { Decimal } from 'decimal.js';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, dealForUpdate, dealReadablePredicate, dealWritablePredicate, ownerVisiblePredicate, type Ctx } from '../access.ts';
import { emitEvent, readWithDeniedAudit, recordAudit, recordDenied, recordDeniedIfExists, throwDenied, writeWithDeniedAudit } from '../audit.ts';
import { assertAllowed, check, validatePatch } from '../authz.ts';
import { bad, bool, integer, isUuid, oneOf, only, optionalDay, text, uuid } from '../validation.ts';
import { readJson, requireId } from '../http.ts';
import { logServerError, newErrorId } from '../error-response.ts';
import { discountThresholdBp, twoStepApprovalAmount } from '../approval-config.ts';
import {
  approvalEngine, deliverDraflowDecision, executeDraflowDelivery, startDraflowApproval,
  type ApprovalEngine, type ApprovalRow,
} from '../draflow.ts';
import { generateQuotePdf } from '../quote-pdf.ts';

export { discountThresholdBp };

export type TaxRounding = 'floor' | 'round' | 'ceil';
export type TaxBreakdownRow = { tax_rate_bp: number; taxable_amount: number; tax_amount: number };
const TAX_ROUNDINGS = ['floor', 'round', 'ceil'] as const;
const TAX_RATES_BP = new Set([0, 800, 1000]);
const DECIMAL_ROUNDING: Record<TaxRounding, Decimal.Rounding> = {
  floor: Decimal.ROUND_DOWN,
  round: Decimal.ROUND_HALF_UP,
  ceil: Decimal.ROUND_UP,
};

function todayJst(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function parseTaxRounding(raw: unknown): TaxRounding {
  if (raw === undefined || raw === null || raw === '') return 'floor';
  return oneOf(raw, TAX_ROUNDINGS, '消費税の端数処理');
}

function parseTaxRateBp(raw: unknown, label: string): number {
  if (raw === undefined || raw === null || raw === '') return 0;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || ![0, 8, 10].includes(raw)) {
    throw bad(`${label}の消費税率は 0 / 8 / 10 のいずれかを指定してください。`);
  }
  return raw * 100;
}

export function computeTaxBreakdown(
  lines: Array<{ net_amount: number; tax_rate_bp: number }>,
  rounding: TaxRounding = 'floor',
): { tax_total: number; tax_breakdown: TaxBreakdownRow[] } {
  const buckets = new Map<number, bigint>();
  for (const l of lines) {
    const rate = TAX_RATES_BP.has(l.tax_rate_bp) ? l.tax_rate_bp : 0;
    buckets.set(rate, (buckets.get(rate) ?? 0n) + BigInt(l.net_amount));
  }
  const mode = DECIMAL_ROUNDING[rounding] ?? Decimal.ROUND_DOWN;
  const breakdown: TaxBreakdownRow[] = [];
  let taxTotal = 0n;
  for (const rate of [...buckets.keys()].sort((a, b) => b - a)) {
    const taxable = buckets.get(rate) ?? 0n;
    if (rate === 0) {
      breakdown.push({ tax_rate_bp: 0, taxable_amount: Number(taxable), tax_amount: 0 });
      continue;
    }
    const taxDec = new Decimal(taxable.toString()).mul(rate).div(10000).toDecimalPlaces(0, mode);
    const tax = BigInt(taxDec.toFixed(0));
    taxTotal += tax;
    breakdown.push({ tax_rate_bp: rate, taxable_amount: Number(taxable), tax_amount: Number(tax) });
  }
  if (taxTotal > MAX_MONEY) throw new HttpError(422, '消費税額の上限（1兆円）を超えています。');
  return { tax_total: Number(taxTotal), tax_breakdown: breakdown };
}

type Row = Record<string, any> & { id: string; version: number; tenant_id: string };
type Dto = Record<string, any>;
export const QUOTE_STATUSES = ['draft', 'pending_approval', 'approved', 'rejected', 'confirmed', 'cancelled'] as const;
export const APPROVAL_STATUSES = ['pending_dispatch', 'pending', 'approved', 'rejected', 'superseded', 'failed'] as const;
const OPEN_DEAL_STAGES = ['contact', 'discovery', 'proposal', 'negotiation'];
const OPEN_APPROVAL_SQL = "('pending_dispatch', 'pending')";
const MAX_MONEY = 1_000_000_000_000n;

const cloneValue = <T,>(v: T): T => structuredClone(v);

export type BillingCycle = 'one_time' | 'monthly' | 'annual';
export type ApprovalReason = 'free_form_line' | 'discount_threshold' | 'below_min_price' | 'approval_required';
const BILLING_CYCLES = ['one_time', 'monthly', 'annual'] as const;

function parseBillingCycle(raw: unknown, label = '課金周期'): BillingCycle {
  if (raw === undefined || raw === null || raw === '') return 'one_time';
  return oneOf(raw, BILLING_CYCLES, label);
}

export function canReadProductCost(ctx: Ctx): boolean {
  return check(ctx, 'Product', 'read').fields.includes('cost_price');
}

function isManagerOrAdmin(ctx: Ctx): boolean {
  const roles = ctx.roles ?? [];
  return roles.includes('manager') || roles.includes('admin');
}

function formatApprovalReasons(raw: unknown, canSeeCost: boolean): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const r = String(item);
    const mapped = !canSeeCost && r === 'margin_floor' ? 'approval_required' : r;
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

/** Policy identity includes the discount threshold and line-level minimum unit price rule so any policy change invalidates old approvals. */
export function discountPolicyVersion(thresholdBp = discountThresholdBp()): string {
  return `rock-discount-v3:threshold_bp=${thresholdBp};rule=(free_form_line||discount_total*10000>subtotal*${thresholdBp}||below_min_price)`;
}

type PricedLine = {
  line_no: number; product_id: string | null; description: string; quantity: number;
  base_list_unit_price: number; price_book_unit_price: number | null;
  list_unit_price: number; min_unit_price: number | null; unit_price: number; discount_bp: number;
  gross_amount: number; discount_amount: number; net_amount: number; tax_rate_bp: number;
  cost_unit_price: number; billing_cycle: BillingCycle;
};
type QuoteFields = {
  quote_number: string; title: string; valid_until: string | null; notes: string;
  content_revision: number; tax_rounding?: TaxRounding;
  price_book_id?: string | null; hash_version?: number;
};

/** SHA-256 of the canonical quote header + ordered lines. v3 replaces cost_unit_price with min_unit_price; v1/v2 remain for legacy confirmed quotes. */
export function quoteContentHash(
  fields: QuoteFields,
  lines: Array<Omit<PricedLine, 'tax_rate_bp' | 'base_list_unit_price' | 'price_book_unit_price' | 'min_unit_price' | 'cost_unit_price' | 'billing_cycle'> & {
    tax_rate_bp?: number;
    base_list_unit_price?: number;
    price_book_unit_price?: number | null;
    min_unit_price?: number | null;
    cost_unit_price?: number;
    billing_cycle?: BillingCycle;
  }>,
): string {
  const ordered = [...lines].sort((a, b) => a.line_no - b.line_no);
  const taxRounding = fields.tax_rounding ?? 'floor';
  if (fields.hash_version === 3) {
    const payload = {
      version: 3,
      quote: {
        quote_number: fields.quote_number, title: fields.title, validUntil: fields.valid_until ?? null,
        notes: fields.notes, content_revision: fields.content_revision,
        tax_rounding: taxRounding,
        price_book_id: fields.price_book_id ?? null,
      },
      lines: ordered.map((l) => [
        l.line_no, l.product_id, l.description, l.quantity,
        l.base_list_unit_price ?? l.list_unit_price,
        l.price_book_unit_price ?? null,
        l.min_unit_price ?? null,
        l.unit_price, l.discount_bp, l.gross_amount, l.discount_amount, l.net_amount,
        l.tax_rate_bp ?? 0, l.billing_cycle ?? 'one_time',
      ]),
    };
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }
  const useV2 = fields.hash_version === 2
    || (fields.hash_version === undefined && (
      Boolean(fields.price_book_id)
      || ordered.some((l) => (l.cost_unit_price ?? 0) > 0
        || (l.price_book_unit_price ?? null) !== null
        || (l.billing_cycle ?? 'one_time') !== 'one_time'
        || (l.base_list_unit_price !== undefined && l.base_list_unit_price !== l.list_unit_price))
    ));
  if (useV2) {
    const payload = {
      version: 2,
      quote: {
        quote_number: fields.quote_number, title: fields.title, validUntil: fields.valid_until ?? null,
        notes: fields.notes, content_revision: fields.content_revision,
        tax_rounding: taxRounding,
        price_book_id: fields.price_book_id ?? null,
      },
      lines: ordered.map((l) => [
        l.line_no, l.product_id, l.description, l.quantity,
        l.base_list_unit_price ?? l.list_unit_price,
        l.price_book_unit_price ?? null,
        l.unit_price, l.discount_bp, l.gross_amount, l.discount_amount, l.net_amount,
        l.tax_rate_bp ?? 0, l.cost_unit_price ?? 0, l.billing_cycle ?? 'one_time',
      ]),
    };
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }
  const payload = {
    quote: {
      quote_number: fields.quote_number, title: fields.title, validUntil: fields.valid_until ?? null,
      notes: fields.notes, content_revision: fields.content_revision,
      ...(taxRounding !== 'floor' ? { tax_rounding: taxRounding } : {}),
    },
    lines: ordered.map((l) => [
      l.line_no, l.product_id, l.description, l.quantity, l.list_unit_price, l.unit_price,
      l.discount_bp, l.gross_amount, l.discount_amount, l.net_amount,
      ...((l.tax_rate_bp ?? 0) !== 0 ? [l.tax_rate_bp] : []),
    ]),
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

type QuoteSummary = {
  subtotal: number; discount_total: number; total: number;
  tax_rounding: TaxRounding; tax_total: number; grand_total: number; tax_breakdown: TaxBreakdownRow[];
  cost_total: number | null; cost_total_overflow: boolean; gross_profit: number | null; gross_margin_bp: number | null;
  hash_version: number; approval_reasons: ApprovalReason[];
  requires_approval: boolean;
  policy_version: string; content_hash: string; threshold_bp: number;
};

export function summarizeQuote(
  fields: QuoteFields,
  lines: PricedLine[],
  thresholdBp = discountThresholdBp(),
): QuoteSummary {
  const taxRounding: TaxRounding = fields.tax_rounding ?? 'floor';
  let gross = 0n; let net = 0n; let discount = 0n; let cost = 0n;
  for (const l of lines) {
    gross += BigInt(l.gross_amount);
    net += BigInt(l.net_amount);
    discount += BigInt(l.discount_amount);
    cost += BigInt(l.cost_unit_price ?? 0) * BigInt(l.quantity);
  }
  if (gross > MAX_MONEY || net > MAX_MONEY || discount > MAX_MONEY) {
    throw new HttpError(422, '金額の上限（1兆円）を超えています。');
  }
  const costOverflow = cost > MAX_MONEY;
  const maxSafeBigInt = BigInt(Number.MAX_SAFE_INTEGER);
  let costTotal: number | null = null;
  let grossProfit: number | null = null;
  let grossMarginBp: number | null = null;
  if (!costOverflow) {
    const gp = net - cost;
    const rawMarginBp = net > 0n ? (gp * 10000n) / net : null;
    costTotal = Number(cost);
    grossProfit = Number(gp);
    grossMarginBp = rawMarginBp === null
      ? null
      : Number(rawMarginBp < -maxSafeBigInt ? -maxSafeBigInt : rawMarginBp > maxSafeBigInt ? maxSafeBigInt : rawMarginBp);
  }
  const { tax_total, tax_breakdown } = computeTaxBreakdown(lines, taxRounding);
  const grandTotalBig = net + BigInt(tax_total);
  if (grandTotalBig > MAX_MONEY) throw new HttpError(422, '税込合計の上限（1兆円）を超えています。');

  const reasons: ApprovalReason[] = [];
  if (lines.some((l) => l.product_id === null)) reasons.push('free_form_line');
  if (discount * 10000n > gross * BigInt(thresholdBp)) reasons.push('discount_threshold');
  const belowMinPrice = lines.some((l) => {
    if (l.product_id === null) return false;
    if (l.min_unit_price !== null && l.min_unit_price !== undefined) {
      return BigInt(l.net_amount) < BigInt(l.min_unit_price) * BigInt(l.quantity);
    }
    return BigInt(l.net_amount) < BigInt(l.gross_amount);
  });
  if (belowMinPrice) reasons.push('below_min_price');
  const hashVersion = 3;
  return {
    subtotal: Number(gross), discount_total: Number(discount), total: Number(net),
    tax_rounding: taxRounding, tax_total, grand_total: Number(grandTotalBig), tax_breakdown,
    cost_total: costTotal, cost_total_overflow: costOverflow, gross_profit: grossProfit, gross_margin_bp: grossMarginBp,
    hash_version: hashVersion, approval_reasons: reasons,
    requires_approval: reasons.length > 0,
    policy_version: discountPolicyVersion(thresholdBp),
    content_hash: quoteContentHash({ ...fields, tax_rounding: taxRounding, hash_version: hashVersion }, lines),
    threshold_bp: thresholdBp,
  };
}

function roundBpPercent(value: unknown): number {
  const p = value === undefined ? 0 : value;
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100) throw bad('値引き率は 0〜100 の数値で入力してください。');
  const bp = Math.round(p * 100);
  if (Math.abs(p * 100 - bp) > 1e-6) throw bad('値引き率は小数2桁まで指定できます。');
  return bp;
}

function money(v: unknown, label: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 1e12) throw bad(`${label}は 0 以上の整数（円）で入力してください。`);
  return v;
}

async function validateLines(q: Q, tenantId: string, rawLines: unknown, priceBookId: string | null = null): Promise<PricedLine[]> {
  if (!Array.isArray(rawLines) || rawLines.length < 1 || rawLines.length > 200) throw bad('明細は1〜200行で指定してください。');
  const priceBookEntries = new Map<string, number>();
  if (priceBookId) {
    const entries = (await q(
      'select product_id, unit_price from rock.price_book_entry where tenant_id = $1 and price_book_id = $2 and active = true',
      [tenantId, priceBookId],
    )).rows;
    for (const e of entries) priceBookEntries.set(String(e.product_id), Number(e.unit_price));
  }
  const out: PricedLine[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = only(rawLines[i], ['productId', 'description', 'quantity', 'unitPrice', 'discountPercent', 'taxRatePercent', 'billingCycle']);
    const label = `明細${i + 1}`;
    const quantity = integer(raw.quantity, `${label}の数量`, 1, 1_000_000);
    let product: Row | undefined;
    let productId: string | null = null;
    if (raw.productId !== undefined && raw.productId !== null && raw.productId !== '') {
      productId = uuid(raw.productId, `${label}の商品`);
      product = (await q('select id, code, name, unit_price, min_unit_price, cost_price, default_tax_rate_bp, billing_cycle, active from rock.product where id = $1 and tenant_id = $2', [productId, tenantId])).rows[0];
      if (!product) throw bad(`${label}の商品が見つかりません。`);
      if (!product.active) throw bad(`${label}の商品はアーカイブ済みのため選択できません。`);
    }
    const taxRateBp = (raw.taxRatePercent === undefined || raw.taxRatePercent === null || raw.taxRatePercent === '') && product
      ? Number(product.default_tax_rate_bp ?? 0)
      : parseTaxRateBp(raw.taxRatePercent, label);
    let description: string;
    if (product) {
      const provided = raw.description === undefined || raw.description === null ? '' : text(raw.description, `${label}の説明`, 200, false);
      description = provided || String(product.name);
    } else {
      if (raw.description === undefined || raw.description === null) throw bad(`自由明細（${label}）には説明を入力してください。`);
      description = text(raw.description, `${label}の説明`, 200, true);
    }
    let baseListUnitPrice: number;
    let priceBookUnitPrice: number | null = null;
    let minUnitPrice: number | null = null;
    let unitPrice: number;
    let costUnitPrice = 0;
    let billingCycle: BillingCycle;
    if (product) {
      baseListUnitPrice = Number(product.unit_price);
      minUnitPrice = product.min_unit_price === null || product.min_unit_price === undefined ? null : Number(product.min_unit_price);
      costUnitPrice = Number(product.cost_price ?? 0);
      billingCycle = (product.billing_cycle ?? 'one_time') as BillingCycle;
      if (priceBookId && priceBookEntries.has(String(product.id))) {
        priceBookUnitPrice = priceBookEntries.get(String(product.id))!;
      }
      const defaultUnit = priceBookUnitPrice ?? baseListUnitPrice;
      unitPrice = raw.unitPrice === undefined ? defaultUnit : money(raw.unitPrice, `${label}の販売単価`);
    } else {
      if (raw.unitPrice === undefined || raw.unitPrice === null) throw bad(`自由明細（${label}）には販売単価を入力してください。`);
      unitPrice = money(raw.unitPrice, `${label}の販売単価`);
      baseListUnitPrice = unitPrice;
      billingCycle = parseBillingCycle(raw.billingCycle, `${label}の課金周期`);
    }
    const discountBp = roundBpPercent(raw.discountPercent);
    const gross = BigInt(baseListUnitPrice) * BigInt(quantity);
    const ceilingUnit = Math.max(baseListUnitPrice, priceBookUnitPrice ?? baseListUnitPrice);
    const ceiling = BigInt(ceilingUnit) * BigInt(quantity);
    const net = (BigInt(unitPrice) * BigInt(quantity) * BigInt(10000 - discountBp) + 5000n) / 10000n;
    if (net > ceiling) throw bad(`${label}の販売単価と値引き率が基準価格を上回っています。`);
    // Discount is always measured against base_list_unit_price so picking a cheaper price book cannot bypass approval.
    const discountAmount = net < gross ? gross - net : 0n;
    if (gross > MAX_MONEY || net > MAX_MONEY || discountAmount > MAX_MONEY) throw new HttpError(422, '金額の上限（1兆円）を超えています。');
    out.push({
      line_no: i + 1, product_id: productId, description, quantity,
      base_list_unit_price: baseListUnitPrice, price_book_unit_price: priceBookUnitPrice,
      list_unit_price: baseListUnitPrice, min_unit_price: minUnitPrice, unit_price: unitPrice, discount_bp: discountBp,
      gross_amount: Number(gross), discount_amount: Number(discountAmount), net_amount: Number(net),
      tax_rate_bp: taxRateBp, cost_unit_price: costUnitPrice, billing_cycle: billingCycle,
    });
  }
  return out;
}

function linesEqual(a: PricedLine[], b: PricedLine[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!; const y = b[i]!;
    if (x.product_id !== y.product_id || x.description !== y.description || x.quantity !== y.quantity
      || x.base_list_unit_price !== y.base_list_unit_price || x.price_book_unit_price !== y.price_book_unit_price
      || x.list_unit_price !== y.list_unit_price || x.min_unit_price !== y.min_unit_price || x.unit_price !== y.unit_price || x.discount_bp !== y.discount_bp
      || x.gross_amount !== y.gross_amount || x.discount_amount !== y.discount_amount || x.net_amount !== y.net_amount
      || x.tax_rate_bp !== y.tax_rate_bp || x.cost_unit_price !== y.cost_unit_price || x.billing_cycle !== y.billing_cycle) return false;
  }
  return true;
}

async function loadLines(q: Q, tenantId: string, quoteId: string): Promise<PricedLine[]> {
  const rows = (await q(
    `select line_no, product_id, description, quantity, base_list_unit_price, price_book_unit_price,
       list_unit_price, min_unit_price, unit_price, discount_bp, gross_amount, discount_amount, net_amount, tax_rate_bp, cost_unit_price, billing_cycle
       from rock.quote_line where quote_id = $1 and tenant_id = $2 order by line_no`, [quoteId, tenantId])).rows;
  return rows.map((r) => ({
    line_no: Number(r.line_no), product_id: r.product_id ?? null, description: String(r.description), quantity: Number(r.quantity),
    base_list_unit_price: Number(r.base_list_unit_price ?? r.list_unit_price),
    price_book_unit_price: r.price_book_unit_price === null || r.price_book_unit_price === undefined ? null : Number(r.price_book_unit_price),
    list_unit_price: Number(r.list_unit_price),
    min_unit_price: r.min_unit_price === null || r.min_unit_price === undefined ? null : Number(r.min_unit_price),
    unit_price: Number(r.unit_price), discount_bp: Number(r.discount_bp),
    gross_amount: Number(r.gross_amount), discount_amount: Number(r.discount_amount), net_amount: Number(r.net_amount),
    tax_rate_bp: Number(r.tax_rate_bp ?? 0), cost_unit_price: Number(r.cost_unit_price ?? 0),
    billing_cycle: (r.billing_cycle ?? 'one_time') as BillingCycle,
  }));
}

async function insertLines(q: Q, tenantId: string, quoteId: string, lines: PricedLine[]): Promise<void> {
  for (const l of lines) {
    await q(
      `insert into rock.quote_line (tenant_id, quote_id, line_no, product_id, description, quantity,
         base_list_unit_price, price_book_unit_price, list_unit_price, min_unit_price, unit_price, discount_bp,
         gross_amount, discount_amount, net_amount, tax_rate_bp, cost_unit_price, billing_cycle)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        tenantId, quoteId, l.line_no, l.product_id, l.description, l.quantity,
        l.base_list_unit_price, l.price_book_unit_price, l.list_unit_price, l.min_unit_price, l.unit_price, l.discount_bp,
        l.gross_amount, l.discount_amount, l.net_amount, l.tax_rate_bp, l.cost_unit_price, l.billing_cycle,
      ],
    );
  }
}

// ---- visibility helpers. Invisible/archived deals look exactly like missing quotes (404). ----

async function quoteForUpdate(q: Q, ctx: Ctx, id: string): Promise<Row> {
  const r = await q(
    `select q.* from rock.quote q join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
      where q.id = $3 and q.tenant_id = $1 and q.archived_at is null and d.archived_at is null
        and ${dealWritablePredicate('d', '$1', '$2')}
      for update of q`,
    [ctx.tenantId, ctx.userId, id],
  );
  if (!r.rows[0]) throw new HttpError(404, '見積が見つかりません。');
  return r.rows[0];
}

const QUOTE_LINE_COLUMNS = 'id, line_no, product_id, description, quantity, base_list_unit_price, price_book_unit_price, list_unit_price, min_unit_price, unit_price, discount_bp, discount_amount, gross_amount, net_amount, tax_rate_bp, cost_unit_price, billing_cycle';
const QUOTE_SELECT_COLS = `q.id, q.deal_id, q.quote_number, q.title, q.status, q.valid_until, q.notes,
  q.price_book_id, (select pb.name from rock.price_book pb where pb.id = q.price_book_id and pb.tenant_id = q.tenant_id) as price_book_name,
  q.subtotal, q.discount_total, q.total, q.tax_rounding, q.tax_total, q.grand_total, q.is_adopted,
  q.cost_total, q.cost_total_overflow, q.gross_profit, q.gross_margin_bp, q.hash_version, q.approval_reasons,
  q.requires_approval, q.content_revision, q.version,
  q.confirmed_by, q.confirmed_at, q.created_by, q.created_at, q.updated_at, q.archived_at`;
const APPROVAL_SELECT_COLS = `a.id, a.quote_id, a.content_revision, a.content_hash, a.policy_version, a.engine, a.run_id,
  a.status, a.step_no, a.total_steps, a.requested_by, a.requested_at, a.decided_by, a.decided_at, a.decision_note, a.updated_at`;

function quoteLineDto(row: Row, canSeeCost = false): Dto {
  const dto: Dto = {
    id: row.id, line_no: Number(row.line_no), product_id: row.product_id ?? null,
    description: row.description, quantity: Number(row.quantity),
    base_list_unit_price: Number(row.base_list_unit_price ?? row.list_unit_price),
    price_book_unit_price: row.price_book_unit_price === null || row.price_book_unit_price === undefined ? null : Number(row.price_book_unit_price),
    list_unit_price: Number(row.list_unit_price),
    min_unit_price: row.min_unit_price === null || row.min_unit_price === undefined ? null : Number(row.min_unit_price),
    unit_price: Number(row.unit_price), discount_bp: Number(row.discount_bp), discount_amount: Number(row.discount_amount),
    gross_amount: Number(row.gross_amount), net_amount: Number(row.net_amount),
    tax_rate_bp: Number(row.tax_rate_bp ?? 0),
    billing_cycle: (row.billing_cycle ?? 'one_time') as BillingCycle,
  };
  if (canSeeCost) dto.cost_unit_price = Number(row.cost_unit_price ?? 0);
  return dto;
}

function quoteApprovalSummaryDto(row: Row, canSeeCost = false): Dto {
  const dto: Dto = {
    id: row.id, quote_id: row.quote_id, content_revision: Number(row.content_revision),
    engine: row.engine, run_id: row.run_id ?? null,
    status: row.status, step_no: Number(row.step_no ?? 1), total_steps: Number(row.total_steps ?? 1),
    requested_by: row.requested_by, requested_by_name: row.requested_by_name ?? null,
    requested_at: row.requested_at, decided_by: row.decided_by ?? null, decided_by_name: row.decided_by_name ?? null,
    decided_at: row.decided_at ?? null, decision_note: row.decision_note ?? '', updated_at: row.updated_at,
  };
  if (canSeeCost) {
    dto.content_hash = row.content_hash;
    dto.policy_version = row.policy_version;
  }
  return dto;
}

function quoteBaseDto(row: Row, canSeeCost = false): Dto {
  const dto: Dto = {
    id: row.id, deal_id: row.deal_id, quote_number: row.quote_number, title: row.title, status: row.status,
    valid_until: row.valid_until ?? null, notes: row.notes ?? '',
    price_book_id: row.price_book_id ?? null, price_book_name: row.price_book_name ?? null,
    subtotal: Number(row.subtotal), discount_total: Number(row.discount_total), total: Number(row.total),
    tax_rounding: (row.tax_rounding ?? 'floor') as TaxRounding,
    tax_total: Number(row.tax_total ?? 0),
    grand_total: Number(row.grand_total ?? row.total ?? 0),
    is_adopted: Boolean(row.is_adopted),
    hash_version: Number(row.hash_version ?? 1),
    approval_reasons: formatApprovalReasons(row.approval_reasons, canSeeCost),
    requires_approval: Boolean(row.requires_approval), threshold_bp: discountThresholdBp(),
    content_revision: Number(row.content_revision),
    version: Number(row.version), confirmed_by: row.confirmed_by ?? null, confirmed_at: row.confirmed_at ?? null,
    created_by: row.created_by, created_at: row.created_at, updated_at: row.updated_at, archived_at: row.archived_at ?? null,
    deal_name: row.deal_name, deal_owner_id: row.deal_owner_id, owner_name: row.owner_name, creator_name: row.creator_name,
  };
  if (canSeeCost) {
    const overflow = Boolean(row.cost_total_overflow);
    dto.cost_total_overflow = overflow;
    dto.cost_total = overflow || row.cost_total === null || row.cost_total === undefined ? null : Number(row.cost_total);
    dto.gross_profit = overflow || row.gross_profit === null || row.gross_profit === undefined ? null : Number(row.gross_profit);
    dto.gross_margin_bp = overflow || row.gross_margin_bp === null || row.gross_margin_bp === undefined ? null : Number(row.gross_margin_bp);
  }
  return dto;
}

async function readQuote(q: Q, ctx: Ctx, id: string): Promise<Dto> {
  const row = (await q(
    `select ${QUOTE_SELECT_COLS}, d.name as deal_name, d.owner_id as deal_owner_id, d.stage as deal_stage,
       ou.name as owner_name, cu.name as creator_name
       from rock.quote q join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
       join rock.app_user ou on ou.id = d.owner_id join rock.app_user cu on cu.id = q.created_by
      where q.id = $3 and q.tenant_id = $1 and q.archived_at is null and d.archived_at is null
        and ${dealReadablePredicate('d', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, '見積が見つかりません。');
  const canSeeCost = canReadProductCost(ctx);
  const lines = (await q(`select ${QUOTE_LINE_COLUMNS} from rock.quote_line where quote_id = $1 and tenant_id = $2 order by line_no`, [id, ctx.tenantId])).rows.map((r) => quoteLineDto(r, canSeeCost));
  const approvals = (await q(
    `select ${APPROVAL_SELECT_COLS}, ru.name as requested_by_name, du.name as decided_by_name
       from rock.quote_approval a join rock.app_user ru on ru.id = a.requested_by
       left join rock.app_user du on du.id = a.decided_by
      where a.quote_id = $1 and a.tenant_id = $2 order by a.requested_at desc, a.id desc`,
    [id, ctx.tenantId],
  )).rows.map((r) => quoteApprovalSummaryDto(r, canSeeCost));
  const taxRounding = (row.tax_rounding ?? 'floor') as TaxRounding;
  const { tax_breakdown } = computeTaxBreakdown(
    lines.map((l) => ({ net_amount: Number(l.net_amount), tax_rate_bp: Number(l.tax_rate_bp ?? 0) })),
    taxRounding,
  );
  return {
    ...quoteBaseDto(row, canSeeCost),
    deal_stage: row.deal_stage,
    tax_breakdown,
    lines,
    approvals,
    approval_history: approvals,
    latest_approval: approvals[0] ?? null,
    linesCount: lines.length,
    lines_count: lines.length,
  };
}

// ---- products ----

const PRODUCT_COLUMNS = 'id, code, name, category, unit, unit_price, min_unit_price, cost_price, default_tax_rate_bp, billing_cycle, description, active, version, created_at, updated_at';

export type ProductPriceWarning = { code: string; message: string };

function buildProductPriceWarnings(row: Row): ProductPriceWarning[] {
  const warnings: ProductPriceWarning[] = [];
  const unitPrice = Number(row.unit_price);
  const costPrice = Number(row.cost_price ?? 0);
  const minUnitPrice = row.min_unit_price === null || row.min_unit_price === undefined ? null : Number(row.min_unit_price);
  if (minUnitPrice !== null && minUnitPrice < costPrice) {
    warnings.push({ code: 'MIN_PRICE_BELOW_COST', message: '最低単価が原価を下回っています。承認なしで赤字見積になる可能性があります。' });
  }
  // costPrice === 0 and minUnitPrice === 0 (e.g. free/sample items) intentionally skip the equals-cost warning.
  if (minUnitPrice !== null && costPrice > 0 && minUnitPrice === costPrice) {
    warnings.push({ code: 'MIN_PRICE_EQUALS_COST', message: '最低単価が原価と同額です。原価と別の値に設定することを推奨します。' });
  }
  if (minUnitPrice === null && unitPrice < costPrice) {
    warnings.push({ code: 'LIST_PRICE_BELOW_COST_WITH_UNSET_MIN', message: '最低単価が未設定で定価が原価を下回っています。定価販売時に承認なしで赤字になる可能性があります。' });
  }
  return warnings;
}

function optionalMoney(v: unknown, label: string): number | null {
  if (v === null || v === '') return null;
  return money(v, label);
}

function productDto(row: Row, ctx: Ctx): Dto {
  const dto: Dto = {
    id: row.id, code: row.code, name: row.name, category: row.category, unit: row.unit,
    unit_price: Number(row.unit_price),
    min_unit_price: row.min_unit_price === null || row.min_unit_price === undefined ? null : Number(row.min_unit_price),
    default_tax_rate_bp: Number(row.default_tax_rate_bp ?? 0),
    billing_cycle: (row.billing_cycle ?? 'one_time') as BillingCycle,
    description: row.description, active: Boolean(row.active),
    version: Number(row.version), created_at: row.created_at, updated_at: row.updated_at,
  };
  if (canReadProductCost(ctx)) dto.cost_price = Number(row.cost_price ?? 0);
  return dto;
}

const PRODUCT_LIMITS = { code: 40, name: 120, category: 40, unit: 20, description: 1000 } as const;

async function listProducts(db: Db, ctx: Ctx, query: Record<string, string | undefined>): Promise<Dto[]> {
  return db.read(async (q) => {
    const where = ['tenant_id = $1']; const params: unknown[] = [ctx.tenantId];
    const activeParam = query.active; const includeInactive = query.includeInactive === 'true' || query.includeInactive === '1';
    let activeMode: 'true' | 'false' | 'all' = 'true';
    if (includeInactive) activeMode = 'all';
    else if (activeParam !== undefined && activeParam !== '') {
      const v = activeParam.toLowerCase();
      if (v === 'all') activeMode = 'all';
      else if (v === 'true' || v === '1') activeMode = 'true';
      else if (v === 'false' || v === '0') activeMode = 'false';
      else throw bad('active は true / false / all のいずれかを指定してください。');
    }
    if (activeMode !== 'all') { params.push(activeMode === 'true'); where.push(`active = $${params.length}`); }
    if (query.minUnitPrice !== undefined && query.minUnitPrice !== '') {
      const m = query.minUnitPrice.toLowerCase();
      if (m === 'unset') where.push('min_unit_price is null');
      else if (m === 'set') where.push('min_unit_price is not null');
      else if (m !== 'all') throw bad('minUnitPrice は all / set / unset のいずれかを指定してください。');
    }
    if (query.category) { params.push(String(query.category)); where.push(`category = $${params.length}`); }
    const search = (query.search ?? query.q ?? '').trim();
    if (search) {
      if (search.length > 100) throw bad('検索語は100文字までです。');
      params.push(`%${search}%`); where.push(`(code ilike $${params.length} or name ilike $${params.length} or description ilike $${params.length})`);
    }
    return (await q(`select ${PRODUCT_COLUMNS} from rock.product where ${where.join(' and ')} order by code, id`, params)).rows.map((r) => productDto(r, ctx));
  });
}

async function getProduct(db: Db, ctx: Ctx, id: string): Promise<Dto> {
  return db.read(async (q) => {
    const row = (await q(`select ${PRODUCT_COLUMNS} from rock.product where id = $1 and tenant_id = $2`, [id, ctx.tenantId])).rows[0];
    if (!row) throw new HttpError(404, '商品が見つかりません。');
    return productDto(row, ctx);
  });
}

export async function createProduct(db: Db, ctx: Ctx, body: unknown): Promise<Dto> {
  return writeWithDeniedAudit(db, ctx, { action: 'product.create', objectType: 'product' }, async (q) => {
    const b = only(body, ['code', 'name', 'category', 'unit', 'unitPrice', 'minUnitPrice', 'costPrice', 'defaultTaxRate', 'billingCycle', 'description', 'active']);
    assertAllowed(ctx, 'Product', 'create');
    const code = text(b.code, '商品コード', PRODUCT_LIMITS.code);
    const name = text(b.name, '商品名', PRODUCT_LIMITS.name);
    const category = text(b.category ?? '', 'カテゴリ', PRODUCT_LIMITS.category, false);
    const unit = text(b.unit ?? '式', '単位', PRODUCT_LIMITS.unit, false) || '式';
    const unitPrice = money(b.unitPrice, '定価');
    const minUnitPrice = b.minUnitPrice === undefined ? null : optionalMoney(b.minUnitPrice, '最低単価');
    const costPrice = b.costPrice === undefined ? 0 : money(b.costPrice, '原価');
    const defaultTaxRateBp = parseTaxRateBp(b.defaultTaxRate, '既定消費税率');
    const billingCycle = parseBillingCycle(b.billingCycle);
    const description = text(b.description ?? '', '説明', PRODUCT_LIMITS.description, false);
    const active = b.active === undefined ? true : bool(b.active, '有効');
    const exists = await q('select 1 from rock.product where tenant_id = $1 and code = $2', [ctx.tenantId, code]);
    if (exists.rowCount) throw new HttpError(409, '同じ商品コードが既に登録されています。');
    const row = (await q(
      `insert into rock.product (tenant_id, code, name, category, unit, unit_price, min_unit_price, cost_price, default_tax_rate_bp, billing_cycle, description, active)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (tenant_id, code) do nothing returning ${PRODUCT_COLUMNS}`,
      [ctx.tenantId, code, name, category, unit, unitPrice, minUnitPrice, costPrice, defaultTaxRateBp, billingCycle, description, active],
    )).rows[0];
    if (!row) throw new HttpError(409, '同じ商品コードが既に登録されています。');
    await recordAudit(q, ctx, { action: 'product.create', objectType: 'product', objectId: row.id, detail: {} });
    const dto = productDto(row, ctx);
    if (canReadProductCost(ctx)) {
      const warnings = buildProductPriceWarnings(row);
      if (warnings.length > 0) dto.warnings = warnings;
    }
    return dto;
  });
}

export async function updateProduct(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  return writeWithDeniedAudit(db, ctx, { action: 'product.update', objectType: 'product', objectId: id }, async (q) => {
    const b = only(body, ['version', 'code', 'name', 'category', 'unit', 'unitPrice', 'minUnitPrice', 'costPrice', 'defaultTaxRate', 'billingCycle', 'description', 'active']);
    const cur = (await q(`select * from rock.product where id = $1 and tenant_id = $2 for update`, [id, ctx.tenantId])).rows[0];
    if (!cur) throw new HttpError(404, '商品が見つかりません。');
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    const raw: Record<string, unknown> = {};
    if (b.code !== undefined) raw.code = text(b.code, '商品コード', PRODUCT_LIMITS.code);
    if (b.name !== undefined) raw.name = text(b.name, '商品名', PRODUCT_LIMITS.name);
    if (b.category !== undefined) raw.category = text(b.category, 'カテゴリ', PRODUCT_LIMITS.category, false);
    if (b.unit !== undefined) raw.unit = text(b.unit, '単位', PRODUCT_LIMITS.unit, false) || '式';
    if (b.unitPrice !== undefined) raw.unit_price = money(b.unitPrice, '定価');
    if (b.minUnitPrice !== undefined) raw.min_unit_price = optionalMoney(b.minUnitPrice, '最低単価');
    if (b.costPrice !== undefined) raw.cost_price = money(b.costPrice, '原価');
    if (b.defaultTaxRate !== undefined) raw.default_tax_rate_bp = parseTaxRateBp(b.defaultTaxRate, '既定消費税率');
    if (b.billingCycle !== undefined) raw.billing_cycle = parseBillingCycle(b.billingCycle);
    if (b.description !== undefined) raw.description = text(b.description, '説明', PRODUCT_LIMITS.description, false);
    if (b.active !== undefined) raw.active = bool(b.active, '有効');
    if (Object.keys(raw).length === 0) { assertAllowed(ctx, 'Product', 'update', cur); return productDto(cur, ctx); }
    const checked = validatePatch(ctx, 'Product', cur, raw);
    const next: Row = { ...cur, ...checked };
    const normMin = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    const changed = Object.keys(checked).filter((k) => (k === 'min_unit_price' ? normMin(next[k]) !== normMin(cur[k]) : next[k] !== cur[k]));
    if (changed.length === 0) return productDto(cur, ctx);
    if (changed.includes('code')) {
      const dup = await q('select 1 from rock.product where tenant_id = $1 and code = $2 and id <> $3', [ctx.tenantId, next.code, id]);
      if (dup.rowCount) throw new HttpError(409, '同じ商品コードが既に登録されています。');
    }
    try {
      const updated = (await q(
        `update rock.product set code=$2, name=$3, category=$4, unit=$5, unit_price=$6, min_unit_price=$7, cost_price=$8, default_tax_rate_bp=$9, billing_cycle=$10, description=$11, active=$12,
           version = version + 1, updated_at = now() where id = $1 returning ${PRODUCT_COLUMNS}`,
        [id, next.code, next.name, next.category, next.unit, Number(next.unit_price), normMin(next.min_unit_price), Number(next.cost_price ?? 0), Number(next.default_tax_rate_bp ?? 0), String(next.billing_cycle ?? 'one_time'), next.description, Boolean(next.active)],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'product.update', objectType: 'product', objectId: id, detail: { fields: changed } });
      const dto = productDto(updated, ctx);
      if (canReadProductCost(ctx)) {
        const warnings = buildProductPriceWarnings(updated);
        if (warnings.length > 0) dto.warnings = warnings;
      }
      return dto;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new HttpError(409, '同じ商品コードが既に登録されています。');
      throw e;
    }
  });
}

export async function archiveProduct(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  return writeWithDeniedAudit(db, ctx, { action: 'product.archive', objectType: 'product', objectId: id }, async (q) => {
    const b = only(body, ['version']);
    const cur = (await q('select * from rock.product where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
    if (!cur) throw new HttpError(404, '商品が見つかりません。');
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    assertAllowed(ctx, 'Product', 'archive', cur);
    if (!cur.active) return productDto(cur, ctx);
    const updated = (await q(`update rock.product set active = false, version = version + 1, updated_at = now() where id = $1 returning ${PRODUCT_COLUMNS}`, [id])).rows[0];
    await recordAudit(q, ctx, { action: 'product.archive', objectType: 'product', objectId: id, detail: {} });
    return productDto(updated, ctx);
  });
}

// ---- price books ----

function priceBookDto(row: Row, entryCount = Number(row.entry_count ?? 0)): Dto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    description: row.description ?? '',
    is_default: Boolean(row.is_default),
    active: Boolean(row.active),
    version: Number(row.version),
    entry_count: entryCount,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function priceBookEntryDto(row: Row, canSeeCost: boolean): Dto {
  const dto: Dto = {
    id: row.id,
    price_book_id: row.price_book_id,
    product_id: row.product_id,
    product_code: row.product_code,
    product_name: row.product_name,
    base_list_unit_price: Number(row.base_list_unit_price),
    unit_price: Number(row.unit_price),
    active: Boolean(row.active),
    updated_at: row.updated_at,
  };
  if (canSeeCost) dto.cost_price = Number(row.cost_price ?? 0);
  return dto;
}

async function listPriceBooks(db: Db, ctx: Ctx, query: Record<string, string | undefined>): Promise<Dto[]> {
  return db.read(async (q) => {
    const activeParam = (query.active ?? 'true').toLowerCase();
    const where = ['pb.tenant_id = $1'];
    const params: unknown[] = [ctx.tenantId];
    if (activeParam === 'true' || activeParam === '1') {
      params.push(true); where.push(`pb.active = $${params.length}`);
    } else if (activeParam === 'false' || activeParam === '0') {
      params.push(false); where.push(`pb.active = $${params.length}`);
    } else if (activeParam !== 'all') {
      throw bad('active は true / false / all のいずれかを指定してください。');
    }
    const rows = (await q(
      `select pb.id, pb.code, pb.name, pb.description, pb.is_default, pb.active, pb.version, pb.created_at, pb.updated_at,
         (select count(*)::int from rock.price_book_entry e where e.tenant_id = pb.tenant_id and e.price_book_id = pb.id and e.active = true) as entry_count
       from rock.price_book pb
       where ${where.join(' and ')}
       order by pb.is_default desc, pb.code asc, pb.id asc`,
      params,
    )).rows;
    return rows.map((r) => priceBookDto(r));
  });
}

async function getPriceBook(db: Db, ctx: Ctx, id: string): Promise<Dto> {
  return db.read(async (q) => {
    const pb = (await q(
      `select pb.id, pb.code, pb.name, pb.description, pb.is_default, pb.active, pb.version, pb.created_at, pb.updated_at,
         (select count(*)::int from rock.price_book_entry e where e.tenant_id = pb.tenant_id and e.price_book_id = pb.id and e.active = true) as entry_count
       from rock.price_book pb where pb.id = $1 and pb.tenant_id = $2`,
      [id, ctx.tenantId],
    )).rows[0];
    if (!pb) throw new HttpError(404, '価格表が見つかりません。');
    const canSeeCost = canReadProductCost(ctx);
    const entries = (await q(
      `select e.id, e.price_book_id, e.product_id, p.code as product_code, p.name as product_name,
         p.unit_price as base_list_unit_price, p.cost_price, e.unit_price, e.active, e.updated_at
       from rock.price_book_entry e
       join rock.product p on p.id = e.product_id and p.tenant_id = e.tenant_id
       where e.tenant_id = $1 and e.price_book_id = $2
       order by p.code asc, e.id asc`,
      [ctx.tenantId, id],
    )).rows.map((r) => priceBookEntryDto(r, canSeeCost));
    return { ...priceBookDto(pb), entries };
  });
}

async function createPriceBook(db: Db, ctx: Ctx, body: unknown): Promise<Dto> {
  if (!ctx.isAdmin) {
    await throwDenied(db, ctx, { action: 'price_book.create', objectType: 'price_book', detail: { reason: 'NOT_ADMIN' } }, new HttpError(403, '価格表の作成は管理者の権限が必要です。', 'NOT_ADMIN'));
  }
  const b = only(body, ['code', 'name', 'description', 'isDefault', 'active']);
  const code = text(b.code, '価格表コード', 40);
  const name = text(b.name, '価格表名', 120);
  const description = text(b.description ?? '', '説明', 1000, false);
  const isDefault = b.isDefault === undefined ? false : bool(b.isDefault, '既定');
  const active = b.active === undefined ? true : bool(b.active, '有効');
  const effectiveDefault = active ? isDefault : false;
  return db.write(async (q) => {
    const dup = await q('select 1 from rock.price_book where tenant_id = $1 and code = $2', [ctx.tenantId, code]);
    if (dup.rowCount) throw new HttpError(409, '同じ価格表コードが既に登録されています。', 'DUPLICATE_PRICE_BOOK_CODE');
    if (effectiveDefault) {
      await q('update rock.price_book set is_default = false, version = version + 1, updated_at = now() where tenant_id = $1 and is_default = true and active = true', [ctx.tenantId]);
    }
    const row = (await q(
      `insert into rock.price_book (tenant_id, code, name, description, is_default, active, created_by)
       values ($1,$2,$3,$4,$5,$6,$7)
       returning id, code, name, description, is_default, active, version, created_at, updated_at`,
      [ctx.tenantId, code, name, description, effectiveDefault, active, ctx.userId],
    )).rows[0];
    await recordAudit(q, ctx, { action: 'price_book.create', objectType: 'price_book', objectId: row.id, detail: { code, isDefault: effectiveDefault } });
    return priceBookDto(row, 0);
  });
}

async function updatePriceBook(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  if (!ctx.isAdmin) {
    await throwDenied(db, ctx, { action: 'price_book.update', objectType: 'price_book', objectId: id, detail: { reason: 'NOT_ADMIN' } }, new HttpError(403, '価格表の更新は管理者の権限が必要です。', 'NOT_ADMIN'));
  }
  const b = only(body, ['version', 'code', 'name', 'description', 'isDefault', 'active']);
  return db.write(async (q) => {
    const cur = (await q('select * from rock.price_book where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
    if (!cur) throw new HttpError(404, '価格表が見つかりません。');
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    const nextCode = b.code === undefined ? String(cur.code) : text(b.code, '価格表コード', 40);
    const nextName = b.name === undefined ? String(cur.name) : text(b.name, '価格表名', 120);
    const nextDesc = b.description === undefined ? String(cur.description ?? '') : text(b.description, '説明', 1000, false);
    const nextActive = b.active === undefined ? Boolean(cur.active) : bool(b.active, '有効');
    const nextDefault = b.isDefault === undefined ? Boolean(cur.is_default) : bool(b.isDefault, '既定');
    if (nextCode !== cur.code) {
      const dup = await q('select 1 from rock.price_book where tenant_id = $1 and code = $2 and id <> $3', [ctx.tenantId, nextCode, id]);
      if (dup.rowCount) throw new HttpError(409, '同じ価格表コードが既に登録されています。', 'DUPLICATE_PRICE_BOOK_CODE');
    }
    const effectiveDefault = nextActive ? nextDefault : false;
    if (effectiveDefault && !(cur.is_default && cur.active)) {
      await q('update rock.price_book set is_default = false, version = version + 1, updated_at = now() where tenant_id = $1 and is_default = true and active = true and id <> $2', [ctx.tenantId, id]);
    }
    const updated = (await q(
      `update rock.price_book set code=$2, name=$3, description=$4, is_default=$5, active=$6, version = version + 1, updated_at = now()
       where id = $1 and tenant_id = $7
       returning id, code, name, description, is_default, active, version, created_at, updated_at`,
      [id, nextCode, nextName, nextDesc, effectiveDefault, nextActive, ctx.tenantId],
    )).rows[0];
    const countRow = (await q('select count(*)::int as n from rock.price_book_entry where tenant_id = $1 and price_book_id = $2 and active = true', [ctx.tenantId, id])).rows[0];
    await recordAudit(q, ctx, { action: 'price_book.update', objectType: 'price_book', objectId: id, detail: { isDefault: effectiveDefault, active: nextActive } });
    return priceBookDto(updated, Number(countRow?.n ?? 0));
  });
}

async function replacePriceBookEntries(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  if (!ctx.isAdmin) {
    await throwDenied(db, ctx, { action: 'price_book.entries_update', objectType: 'price_book', objectId: id, detail: { reason: 'NOT_ADMIN' } }, new HttpError(403, '価格表明細の更新は管理者の権限が必要です。', 'NOT_ADMIN'));
  }
  const b = only(body, ['version', 'entries']);
  if (!Array.isArray(b.entries) || b.entries.length > 500) {
    throw bad('entries は最大500件の配列で指定してください。');
  }
  const seen = new Set<string>();
  const normalized: Array<{ productId: string; unitPrice: number; active: boolean }> = [];
  for (let i = 0; i < b.entries.length; i += 1) {
    const raw = only(b.entries[i], ['productId', 'unitPrice', 'active']);
    const productId = uuid(raw.productId, `価格表明細${i + 1}の商品`);
    if (seen.has(productId)) throw bad('同じ商品が重複して指定されています。');
    seen.add(productId);
    const unitPrice = money(raw.unitPrice, `価格表明細${i + 1}の適用単価`);
    const active = raw.active === undefined ? true : bool(raw.active, '有効');
    normalized.push({ productId, unitPrice, active });
  }
  return db.write(async (q) => {
    const pb = (await q('select id, version from rock.price_book where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
    if (!pb) throw new HttpError(404, '価格表が見つかりません。');
    if (b.version !== Number(pb.version)) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    if (normalized.length > 0) {
      const productIds = normalized.map((n) => n.productId);
      const found = (await q('select id from rock.product where tenant_id = $1 and id = any($2::uuid[])', [ctx.tenantId, productIds])).rows;
      if (found.length !== productIds.length) {
        throw bad('存在しない商品が含まれています。');
      }
      await q(
        'delete from rock.price_book_entry where tenant_id = $1 and price_book_id = $2 and not (product_id = any($3::uuid[]))',
        [ctx.tenantId, id, productIds],
      );
    } else {
      await q('delete from rock.price_book_entry where tenant_id = $1 and price_book_id = $2', [ctx.tenantId, id]);
    }
    for (const item of normalized) {
      await q(
        `insert into rock.price_book_entry (tenant_id, price_book_id, product_id, unit_price, active, updated_at)
         values ($1, $2, $3, $4, $5, now())
         on conflict (tenant_id, price_book_id, product_id) do update
           set unit_price = excluded.unit_price,
               active = excluded.active,
               updated_at = now()`,
        [ctx.tenantId, id, item.productId, item.unitPrice, item.active],
      );
    }
    const updatedPb = (await q('update rock.price_book set version = version + 1, updated_at = now() where id = $1 and tenant_id = $2 returning version', [id, ctx.tenantId])).rows[0];
    await recordAudit(q, ctx, { action: 'price_book.entries_update', objectType: 'price_book', objectId: id, detail: { count: normalized.length } });
    const canSeeCost = canReadProductCost(ctx);
    const entries = (await q(
      `select e.id, e.price_book_id, e.product_id, p.code as product_code, p.name as product_name,
         p.unit_price as base_list_unit_price, p.cost_price, e.unit_price, e.active, e.updated_at
       from rock.price_book_entry e
       join rock.product p on p.id = e.product_id and p.tenant_id = e.tenant_id
       where e.tenant_id = $1 and e.price_book_id = $2
       order by p.code asc, e.id asc`,
      [ctx.tenantId, id],
    )).rows.map((r) => priceBookEntryDto(r, canSeeCost));
    return { price_book_id: id, version: Number(updatedPb.version), entries };
  });
}

// ---- quotes ----

export async function listQuotes(db: Db, ctx: Ctx, query: Record<string, string | undefined>): Promise<Dto[]> {
  const dealIdFilter = query.dealId;
  if (dealIdFilter !== undefined && dealIdFilter !== '' && !isUuid(dealIdFilter)) throw bad('商談の指定が正しくありません。');
  const archived = query.archived === '1' || query.archived === 'true';
  return db.read(async (q) => {
    const params: unknown[] = [ctx.tenantId, ctx.userId];
    let dealClause = '';
    if (dealIdFilter) { params.push(dealIdFilter); dealClause = 'and q.deal_id = $3'; }
    const rows = (await q(
      `select ${QUOTE_SELECT_COLS}, d.name as deal_name, d.owner_id as deal_owner_id, ou.name as owner_name, cu.name as creator_name,
         (select count(*)::int from rock.quote_line l where l.quote_id = q.id and l.tenant_id = q.tenant_id) as "linesCount",
         la.latest_approval${archived ? ', q.archived_at, d.archived_at as parent_deal_archived_at' : ''}
         from rock.quote q
         join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
         join rock.app_user ou on ou.id = d.owner_id join rock.app_user cu on cu.id = q.created_by
         left join lateral (
           select jsonb_build_object(
             'id', a.id, 'quote_id', a.quote_id, 'content_revision', a.content_revision, 'content_hash', a.content_hash,
             'policy_version', a.policy_version, 'engine', a.engine, 'run_id', a.run_id, 'status', a.status,
             'requested_by', a.requested_by, 'requested_by_name', ru.name, 'requested_at', a.requested_at,
             'decided_by', a.decided_by, 'decided_by_name', du.name, 'decided_at', a.decided_at,
             'decision_note', a.decision_note, 'updated_at', a.updated_at) as latest_approval
           from rock.quote_approval a join rock.app_user ru on ru.id = a.requested_by left join rock.app_user du on du.id = a.decided_by
           where a.quote_id = q.id and a.tenant_id = q.tenant_id order by a.requested_at desc, a.id desc limit 1
         ) la on true
         where q.tenant_id = $1 and q.archived_at is ${archived ? 'not null' : 'null'}${archived ? '' : ' and d.archived_at is null'}
           and ${dealReadablePredicate('d', '$1', '$2')} ${dealClause}
         order by ${archived ? 'q.archived_at desc, ' : ''}q.updated_at desc, q.created_at desc, q.id`, params)).rows;
    const canSeeCost = canReadProductCost(ctx);
    return rows.map((r) => ({
      ...quoteBaseDto(r, canSeeCost),
      linesCount: Number(r.linesCount),
      lines_count: Number(r.linesCount),
      latest_approval: r.latest_approval ? quoteApprovalSummaryDto(r.latest_approval, canSeeCost) : null,
      ...(archived ? { archived_at: r.archived_at, parent_deal_archived_at: r.parent_deal_archived_at ?? null } : {}),
    }));
  });
}

export async function getQuote(db: Db, ctx: Ctx, id: string): Promise<Dto> {
  return readWithDeniedAudit(db, ctx, { action: 'quote.read', objectType: 'quote', objectId: id, operation: 'read', existenceCheck: { table: 'quote', id } }, () => db.read((q) => readQuote(q, ctx, id)));
}

export async function createQuote(db: Db, ctx: Ctx, body: unknown): Promise<Dto> {
  return writeWithDeniedAudit(db, ctx, { action: 'quote.create', objectType: 'quote', operation: 'create' }, async (q) => {
    const b = only(body, ['dealId', 'title', 'validUntil', 'notes', 'lines', 'taxRounding', 'priceBookId']);
    assertAllowed(ctx, 'Quote', 'create');
    const dealId = uuid(b.dealId, '商談');
    await dealForUpdate(q, ctx, dealId);
    let priceBookId: string | null = null;
    if (b.priceBookId !== undefined && b.priceBookId !== null && b.priceBookId !== '') {
      priceBookId = uuid(b.priceBookId, '価格表');
      const pb = await q('select id from rock.price_book where id = $1 and tenant_id = $2 and active = true for share', [priceBookId, ctx.tenantId]);
      if (!pb.rowCount) throw bad('指定された価格表が見つからないか無効です。');
    }
    const title = text(b.title ?? '', '見積タイトル', 200, false);
    const validUntil = optionalDay(b.validUntil ?? null, '有効期限');
    const notes = text(b.notes ?? '', '備考', 4000, false);
    const taxRounding = parseTaxRounding(b.taxRounding);
    const lines = await validateLines(q, ctx.tenantId, b.lines, priceBookId);
    const thresholdBp = discountThresholdBp();
    const totals = summarizeQuote({ quote_number: '', title, valid_until: validUntil, notes, content_revision: 1, tax_rounding: taxRounding, price_book_id: priceBookId }, lines, thresholdBp);
    const year = new Date().getFullYear();
    const prefix = `Q-${year}-`;
    let quoteId = ''; let quoteNumber = '';
    for (let attempt = 0; attempt < 25 && !quoteId; attempt += 1) {
      const last = (await q('select quote_number from rock.quote where tenant_id = $1 and quote_number like $2 order by quote_number desc limit 1', [ctx.tenantId, `${prefix}%`])).rows[0];
      const m = last ? /(\d+)$/.exec(String(last.quote_number)) : null;
      const nextNumber = (m ? Number(m[1]) : 0) + 1;
      quoteNumber = `${prefix}${String(nextNumber).padStart(4, '0')}`;
      const inserted = await q(
        `insert into rock.quote (tenant_id, deal_id, price_book_id, quote_number, title, status, valid_until, notes,
           subtotal, discount_total, total, tax_rounding, tax_total, grand_total,
           cost_total, cost_total_overflow, gross_profit, gross_margin_bp, hash_version, approval_reasons,
           requires_approval, content_revision, version, created_by)
         values ($1,$2,$3,$4,$5,'draft',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,1,1,$21)
         on conflict (tenant_id, quote_number) do nothing returning id`,
        [
          ctx.tenantId, dealId, priceBookId, quoteNumber, title, validUntil, notes,
          totals.subtotal, totals.discount_total, totals.total, totals.tax_rounding, totals.tax_total, totals.grand_total,
          totals.cost_total, totals.cost_total_overflow, totals.gross_profit, totals.gross_margin_bp, totals.hash_version, JSON.stringify(totals.approval_reasons),
          totals.requires_approval, ctx.userId,
        ],
      );
      if (inserted.rows[0]) quoteId = inserted.rows[0].id;
    }
    if (!quoteId) throw new HttpError(409, '見積番号の採番に失敗しました。もう一度お試しください。');
    await insertLines(q, ctx.tenantId, quoteId, lines);
    await recordAudit(q, ctx, { action: 'quote.create', objectType: 'quote', objectId: quoteId, detail: { lineCount: lines.length, requires_approval: totals.requires_approval, approvalReasons: totals.approval_reasons } });
    await emitEvent(q, ctx, { type: 'quote.created', aggregateType: 'quote', aggregateId: quoteId, payload: { dealId, requiresApproval: totals.requires_approval } });
    return readQuote(q, ctx, quoteId);
  });
}

export async function updateQuote(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  return writeWithDeniedAudit(db, ctx, { action: 'quote.update', objectType: 'quote', objectId: id, operation: 'update', existenceCheck: { table: 'quote', id } }, async (q) => {
    const b = only(body, ['version', 'title', 'validUntil', 'notes', 'lines', 'taxRounding', 'priceBookId']);
    const cur = await quoteForUpdate(q, ctx, id);
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    if (cur.status !== 'draft' && cur.status !== 'rejected') {
      const msg = cur.status === 'pending_approval' ? '承認待ちの見積は編集できません。'
        : cur.status === 'approved' ? '承認済みの見積は編集できません。'
        : cur.status === 'confirmed' ? '確定済みの見積は編集できません。' : 'この状態の見積は編集できません。';
      throw new HttpError(409, msg);
    }
    let nextPriceBookId: string | null = cur.price_book_id ?? null;
    const priceBookProvided = b.priceBookId !== undefined;
    if (priceBookProvided) {
      if (b.priceBookId === null || b.priceBookId === '') {
        nextPriceBookId = null;
      } else {
        nextPriceBookId = uuid(b.priceBookId, '価格表');
        const unchangedPriceBook = nextPriceBookId === (cur.price_book_id ?? null);
        const pb = await q(
          unchangedPriceBook
            ? 'select id from rock.price_book where id = $1 and tenant_id = $2 for share'
            : 'select id from rock.price_book where id = $1 and tenant_id = $2 and active = true for share',
          [nextPriceBookId, ctx.tenantId],
        );
        if (!pb.rowCount) throw bad('指定された価格表が見つからないか無効です。');
      }
    }
    const priceBookChanged = nextPriceBookId !== (cur.price_book_id ?? null);
    const raw: Record<string, unknown> = {};
    if (b.title !== undefined) raw.title = text(b.title, '見積タイトル', 200, false);
    if (b.validUntil !== undefined) raw.valid_until = optionalDay(b.validUntil, '有効期限') ?? '';
    if (b.notes !== undefined) raw.notes = text(b.notes, '備考', 4000, false);
    let checked: Record<string, unknown> = {};
    if (Object.keys(raw).length > 0) checked = validatePatch(ctx, 'Quote', cur, raw);
    else assertAllowed(ctx, 'Quote', 'update', cur);
    const nextTitle = checked.title !== undefined ? String(checked.title) : cur.title;
    const nextValidUntil = checked.valid_until !== undefined ? (String(checked.valid_until) === '' ? null : String(checked.valid_until)) : cur.valid_until;
    const nextNotes = checked.notes !== undefined ? String(checked.notes) : cur.notes;
    const nextTaxRounding: TaxRounding = b.taxRounding !== undefined ? parseTaxRounding(b.taxRounding) : ((cur.tax_rounding ?? 'floor') as TaxRounding);
    const existingLines = await loadLines(q, ctx.tenantId, id);
    let nextLines = existingLines; let linesChanged = false;
    if (b.lines !== undefined) {
      nextLines = await validateLines(q, ctx.tenantId, b.lines, nextPriceBookId);
      linesChanged = !linesEqual(existingLines, nextLines);
    }
    const taxRoundingChanged = nextTaxRounding !== (cur.tax_rounding ?? 'floor');
    const headerChanged = nextTitle !== cur.title || (nextValidUntil ?? null) !== (cur.valid_until ?? null) || nextNotes !== cur.notes || taxRoundingChanged || priceBookChanged;
    if (!headerChanged && !linesChanged) {
      if (cur.status === 'rejected') throw new HttpError(409, '却下された見積を下書きに戻すには内容を変更してください。');
      return readQuote(q, ctx, id);
    }
    const nextRevision = Number(cur.content_revision) + 1;
    const summary = summarizeQuote({ quote_number: cur.quote_number, title: nextTitle, valid_until: nextValidUntil, notes: nextNotes, content_revision: nextRevision, tax_rounding: nextTaxRounding, price_book_id: nextPriceBookId }, nextLines);
    if (linesChanged) {
      await q('delete from rock.quote_line where quote_id = $1 and tenant_id = $2', [id, ctx.tenantId]);
      await insertLines(q, ctx.tenantId, id, nextLines);
    }
    await q(
      `update rock.quote set title=$2, valid_until=$3, notes=$4, price_book_id=$5,
         subtotal=$6, discount_total=$7, total=$8, tax_rounding=$9, tax_total=$10, grand_total=$11,
         cost_total=$12, cost_total_overflow=$13, gross_profit=$14, gross_margin_bp=$15, hash_version=$16, approval_reasons=$17::jsonb,
         requires_approval=$18, content_revision=$19, status='draft', version=version+1, updated_at=now() where id=$1`,
      [
        id, nextTitle, nextValidUntil, nextNotes, nextPriceBookId,
        summary.subtotal, summary.discount_total, summary.total, summary.tax_rounding, summary.tax_total, summary.grand_total,
        summary.cost_total, summary.cost_total_overflow, summary.gross_profit, summary.gross_margin_bp, summary.hash_version, JSON.stringify(summary.approval_reasons),
        summary.requires_approval, nextRevision,
      ],
    );
    const fields: string[] = [];
    if (nextTitle !== cur.title) fields.push('title');
    if ((nextValidUntil ?? null) !== (cur.valid_until ?? null)) fields.push('valid_until');
    if (nextNotes !== cur.notes) fields.push('notes');
    if (taxRoundingChanged) fields.push('tax_rounding');
    if (priceBookChanged) fields.push('price_book_id');
    if (linesChanged) fields.push('lines');
    if (cur.status === 'rejected') fields.push('status');
    await recordAudit(q, ctx, { action: 'quote.update', objectType: 'quote', objectId: id, detail: { fields } });
    await emitEvent(q, ctx, { type: 'quote.updated', aggregateType: 'quote', aggregateId: id, payload: { fields } });
    return readQuote(q, ctx, id);
  });
}

async function waitForApprovalStatus(db: Db, approvalId: string, statuses: string[], timeoutMs = 500): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await db.read((q) => q('select status from rock.quote_approval where id = $1', [approvalId]));
    const status = r.rows[0]?.status ?? null;
    if (status && statuses.includes(status)) return status;
    if (Date.now() >= deadline) return status;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
  }
}

export async function submitQuote(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version']);
  const engine: ApprovalEngine = approvalEngine();
  const result = await writeWithDeniedAudit(db, ctx, { action: 'quote.submit', objectType: 'quote', objectId: id, operation: 'update', existenceCheck: { table: 'quote', id } }, async (q) => {
    const cur = await quoteForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Quote', 'submit', cur);
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    if (cur.status !== 'draft') throw new HttpError(409, '下書きの見積だけが承認を申請できます。');
    const lines = await loadLines(q, ctx.tenantId, id);
    const summary = summarizeQuote({ quote_number: cur.quote_number, title: cur.title, valid_until: cur.valid_until, notes: cur.notes, content_revision: Number(cur.content_revision), tax_rounding: (cur.tax_rounding ?? 'floor') as TaxRounding, price_book_id: cur.price_book_id ?? null }, lines);
    if (!summary.requires_approval) throw new HttpError(422, 'この見積は承認が不要です。そのまま確定してください。');
    const open = await q(`select id from rock.quote_approval where quote_id = $1 and tenant_id = $2 and status in ${OPEN_APPROVAL_SQL}`, [id, ctx.tenantId]);
    if (open.rowCount) throw new HttpError(409, 'この見積には未完了の承認申請があります。');
    const requiredSteps = summary.total >= twoStepApprovalAmount() ? 2 : 1;
    if (requiredSteps === 2 && engine === 'draflow') {
      throw new HttpError(
        422,
        '2段階承認が必要な金額の見積は、現在の承認エンジン（draflow）では申請できません。ROCK_APPROVAL_ENGINE=host を使用してください。',
        'APPROVAL_ENGINE_TWO_STEP_UNSUPPORTED',
      );
    }
    const updated = (await q(
      `update rock.quote set status = 'pending_approval', version = version + 1, updated_at = now(),
         subtotal = $2, discount_total = $3, total = $4, cost_total = $5, cost_total_overflow = $6, gross_profit = $7, gross_margin_bp = $8,
         hash_version = $9, approval_reasons = $10::jsonb, requires_approval = true where id = $1
       returning id, deal_id, quote_number, title, status, valid_until, notes, subtotal, discount_total, total, requires_approval, content_revision, version`,
      [id, summary.subtotal, summary.discount_total, summary.total, summary.cost_total, summary.cost_total_overflow, summary.gross_profit, summary.gross_margin_bp, summary.hash_version, JSON.stringify(summary.approval_reasons)],
    )).rows[0];
    const approvalStatus = engine === 'host' ? 'pending' : 'pending_dispatch';
    const totalSteps = requiredSteps;
    const approval = (await q(
      `insert into rock.quote_approval (tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by, requested_at, updated_at, step_no, total_steps)
       values ($1,$2,$3,$4,$5,$6,$7,$8,now(),now(),1,$9)
       returning id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, run_id, status, requested_by, requested_at, decided_by, decided_at, decision_note, updated_at`,
      [ctx.tenantId, id, updated.content_revision, summary.content_hash, summary.policy_version, engine, approvalStatus, ctx.userId, totalSteps],
    )).rows[0] as ApprovalRow;
    await recordAudit(q, ctx, { action: 'quote.submit', objectType: 'quote', objectId: id, detail: { approvalId: approval.id, engine } });
    await emitEvent(q, ctx, { type: 'quote.approval_requested', aggregateType: 'quote', aggregateId: id, payload: { approvalId: approval.id, engine } });
    return { approval, detail: await readQuote(q, ctx, id) };
  });
  if (engine === 'draflow') {
    try {
      await startDraflowApproval(db, ctx.tenantId, result.approval);
      await waitForApprovalStatus(db, result.approval.id, ['pending'], 500);
    } catch (e) {
      logServerError(newErrorId(), 'draflow.start_approval', e, { quoteId: id, approvalId: result.approval.id });
    }
    return db.read((q) => readQuote(q, ctx, id));
  }
  return result.detail;
}

async function upsertDeliveryRowInTx(
  q: Q,
  input: {
    tenantId: string;
    approvalId: string;
    quoteId: string;
    kind: 'decision' | 'cancel';
    decision: 'approved' | 'rejected' | null;
    runId: string | null;
    eventId: string;
  },
): Promise<string> {
  const row = (await q(
    `insert into rock.quote_approval_delivery (tenant_id, approval_id, quote_id, kind, decision, run_id, event_id, status)
     values ($1, $2, $3, $4, $5, $6, $7, 'pending')
     on conflict (approval_id, kind) do update
       set run_id = coalesce(rock.quote_approval_delivery.run_id, excluded.run_id),
           updated_at = now()
     returning id`,
    [input.tenantId, input.approvalId, input.quoteId, input.kind, input.decision, input.runId, input.eventId],
  )).rows[0];
  return String(row.id);
}

const DELIVERY_LIST_SELECT = `dl.id, dl.approval_id, dl.quote_id, dl.kind, dl.decision, dl.run_id, dl.event_id,
  dl.status, dl.attempt_seq, dl.attempts, dl.last_attempt_at, dl.delivered_at, dl.last_error_code, dl.last_error_id,
  dl.created_at, dl.updated_at, q.quote_number, q.title as quote_title, d.id as deal_id, d.name as deal_name`;

function deliveryDto(row: Row): Dto {
  return {
    id: row.id,
    approval_id: row.approval_id,
    quote_id: row.quote_id,
    quote_number: row.quote_number,
    quote_title: row.quote_title,
    deal_id: row.deal_id,
    deal_name: row.deal_name,
    kind: row.kind,
    decision: row.decision ?? null,
    run_id: row.run_id ?? null,
    event_id: row.event_id,
    status: row.status,
    attempt_seq: Number(row.attempt_seq),
    attempts: Number(row.attempts),
    last_attempt_at: row.last_attempt_at ?? null,
    delivered_at: row.delivered_at ?? null,
    last_error_code: row.last_error_code ?? null,
    last_error_id: row.last_error_id ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function getApprovalEngineStatus(db: Db, ctx: Ctx): Promise<Dto> {
  const isAdmin = ctx.isAdmin === true || (ctx.roles ?? []).includes('admin');
  if (!isAdmin) {
    await throwDenied(db, ctx, { action: 'quote.approval_engine_status', objectType: 'quote_approval', detail: { reason: 'NOT_ADMIN', operation: 'read' } }, new HttpError(403, '承認エンジン状態の確認は管理者の権限が必要です。', 'NOT_ADMIN'));
  }
  assertAllowed(ctx, 'Quote', 'approve');
  return db.read(async (q) => {
    const counts = (await q(
      `select
         (select count(*)::int from rock.quote_approval where tenant_id = $1 and engine = 'draflow' and status in ${OPEN_APPROVAL_SQL}) as open_draflow_approvals,
         (select count(*)::int from rock.quote_approval_delivery where tenant_id = $1 and status <> 'delivered') as open_draflow_deliveries`,
      [ctx.tenantId],
    )).rows[0];
    const openDraflowApprovals = Number(counts?.open_draflow_approvals ?? 0);
    const openDraflowDeliveries = Number(counts?.open_draflow_deliveries ?? 0);
    return {
      activeEngine: approvalEngine(),
      openDraflowApprovals,
      openDraflowDeliveries,
      readyForHostOnly: openDraflowApprovals === 0 && openDraflowDeliveries === 0,
    };
  });
}

export async function listApprovalDeliveries(db: Db, ctx: Ctx, query: Record<string, string | undefined>): Promise<Dto[]> {
  if (!isManagerOrAdmin(ctx)) {
    await throwDenied(db, ctx, { action: 'quote.approval_delivery_list', objectType: 'quote_approval_delivery', detail: { reason: 'NOT_APPROVER', operation: 'read' } }, new HttpError(403, '承認配送一覧は上長以上の権限が必要です。', 'NOT_APPROVER'));
  }
  assertAllowed(ctx, 'Quote', 'approve');
  const statusParam = (query.status ?? '').trim();
  let statusClause = "and dl.status <> 'delivered'";
  if (!statusParam || statusParam === 'open') statusClause = "and dl.status <> 'delivered'";
  else if (statusParam === 'all') statusClause = '';
  else if (['pending', 'unknown', 'delivered'].includes(statusParam)) statusClause = 'and dl.status = $3';
  else throw bad('status の指定が正しくありません。');
  return db.read(async (q) => {
    const params: unknown[] = [ctx.tenantId, ctx.userId];
    if (statusClause.includes('$3')) params.push(statusParam);
    const rows = (await q(
      `select ${DELIVERY_LIST_SELECT}
         from rock.quote_approval_delivery dl
         join rock.quote q on q.id = dl.quote_id and q.tenant_id = dl.tenant_id
         join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
        where dl.tenant_id = $1 and q.archived_at is null and d.archived_at is null
          and ${ownerVisiblePredicate('d.owner_id', '$1', '$2')}
          ${statusClause}
        order by dl.updated_at desc, dl.id desc`,
      params,
    )).rows;
    return rows.map(deliveryDto);
  });
}

export async function retryApprovalDelivery(db: Db, ctx: Ctx, deliveryId: string): Promise<Dto> {
  if (!isManagerOrAdmin(ctx)) {
    await throwDenied(db, ctx, { action: 'quote.approval_delivery_retry', objectType: 'quote_approval_delivery', objectId: deliveryId, detail: { reason: 'NOT_APPROVER', operation: 'approve' } }, new HttpError(403, '承認配送の再試行は上長以上の権限が必要です。', 'NOT_APPROVER'));
  }
  const visible = await db.read(async (q) => (await q(
    `select ${DELIVERY_LIST_SELECT}
       from rock.quote_approval_delivery dl
       join rock.quote q on q.id = dl.quote_id and q.tenant_id = dl.tenant_id
       join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
      where dl.id = $3 and dl.tenant_id = $1 and q.archived_at is null and d.archived_at is null
        and ${ownerVisiblePredicate('d.owner_id', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, deliveryId],
  )).rows[0]);
  if (!visible) {
    await recordDeniedIfExists(db, ctx, {
      table: 'quote_approval_delivery',
      id: deliveryId,
      action: 'quote.approval_delivery_retry',
      objectType: 'quote_approval_delivery',
      operation: 'approve',
    });
    const err = new HttpError(404, '配送記録が見つかりません。');
    err.denialAudited = true;
    throw err;
  }
  const delivery = await executeDraflowDelivery(db, ctx.tenantId, deliveryId);
  await db.write((q) => recordAudit(q, ctx, {
    action: 'quote.approval_delivery_retry',
    objectType: 'quote_approval_delivery',
    objectId: deliveryId,
    outcome: delivery.delivered ? 'success' : 'failure',
    detail: { kind: visible.kind, status: delivery.status ?? null, errorCode: delivery.code ?? null },
  }));
  const refreshed = await db.read(async (q) => (await q(
    `select ${DELIVERY_LIST_SELECT}
       from rock.quote_approval_delivery dl
       join rock.quote q on q.id = dl.quote_id and q.tenant_id = dl.tenant_id
       join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
      where dl.id = $1 and dl.tenant_id = $2`,
    [deliveryId, ctx.tenantId],
  )).rows[0]);
  return { ...deliveryDto(refreshed), draflow_delivery: delivery };
}

export async function withdrawQuote(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version']);
  const result = await writeWithDeniedAudit(db, ctx, { action: 'quote.approval_withdrawn', objectType: 'quote', objectId: id, operation: 'update', existenceCheck: { table: 'quote', id } }, async (q) => {
    const cur = await quoteForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Quote', 'withdraw_approval', cur);
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    if (!['pending_approval', 'approved', 'rejected'].includes(cur.status)) throw new HttpError(409, 'この状態の見積は下書きに戻せません。');
    const open = (await q(`select * from rock.quote_approval where quote_id = $1 and tenant_id = $2 and status in ${OPEN_APPROVAL_SQL} for update`, [id, ctx.tenantId])).rows as ApprovalRow[];
    const approvalIds: string[] = []; const deliveryIds: string[] = [];
    for (const a of open) {
      await q("update rock.quote_approval set status = 'superseded', updated_at = now() where id = $1", [a.id]);
      approvalIds.push(a.id);
      if (a.engine === 'draflow') {
        const deliveryId = await upsertDeliveryRowInTx(q, {
          tenantId: ctx.tenantId, approvalId: a.id, quoteId: id, kind: 'cancel', decision: null,
          runId: a.run_id ?? null, eventId: `rock-quote-approval-cancel:${a.id}`,
        });
        if (a.run_id) deliveryIds.push(deliveryId);
      }
    }
    const lines = await loadLines(q, ctx.tenantId, id);
    const summary = summarizeQuote(
      { quote_number: cur.quote_number, title: cur.title, valid_until: cur.valid_until, notes: cur.notes, content_revision: Number(cur.content_revision), tax_rounding: (cur.tax_rounding ?? 'floor') as TaxRounding, price_book_id: cur.price_book_id ?? null },
      lines,
    );
    await q(
      `update rock.quote
         set status = 'draft', version = version + 1, updated_at = now(),
             subtotal = $2, discount_total = $3, total = $4, tax_total = $5, grand_total = $6,
             cost_total = $7, cost_total_overflow = $8, gross_profit = $9, gross_margin_bp = $10,
             hash_version = $11, approval_reasons = $12::jsonb, requires_approval = $13
       where id = $1`,
      [
        id, summary.subtotal, summary.discount_total, summary.total, summary.tax_total, summary.grand_total,
        summary.cost_total, summary.cost_total_overflow, summary.gross_profit, summary.gross_margin_bp,
        summary.hash_version, JSON.stringify(summary.approval_reasons), summary.requires_approval,
      ],
    );
    await recordAudit(q, ctx, { action: 'quote.approval_withdrawn', objectType: 'quote', objectId: id, detail: { approvalIds } });
    await emitEvent(q, ctx, { type: 'quote.approval_withdrawn', aggregateType: 'quote', aggregateId: id, payload: { approvalIds } });
    return { detail: await readQuote(q, ctx, id), deliveryIds };
  });
  for (const deliveryId of result.deliveryIds) await executeDraflowDelivery(db, ctx.tenantId, deliveryId);
  return result.detail;
}

export async function cancelQuote(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version']);
  const result = await writeWithDeniedAudit(db, ctx, { action: 'quote.cancel', objectType: 'quote', objectId: id, operation: 'update', existenceCheck: { table: 'quote', id } }, async (q) => {
    const cur = await quoteForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Quote', 'cancel', cur);
    if (cur.status === 'cancelled') return { detail: await readQuote(q, ctx, id), deliveryIds: [] as string[] };
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    if (cur.status === 'confirmed') throw new HttpError(409, '確定済みの見積は取消できません。');
    const open = (await q(`select * from rock.quote_approval where quote_id = $1 and tenant_id = $2 and status in ${OPEN_APPROVAL_SQL} for update`, [id, ctx.tenantId])).rows as ApprovalRow[];
    const approvalIds: string[] = []; const deliveryIds: string[] = [];
    for (const a of open) {
      await q("update rock.quote_approval set status = 'superseded', updated_at = now() where id = $1", [a.id]);
      approvalIds.push(a.id);
      if (a.engine === 'draflow') {
        const deliveryId = await upsertDeliveryRowInTx(q, {
          tenantId: ctx.tenantId, approvalId: a.id, quoteId: id, kind: 'cancel', decision: null,
          runId: a.run_id ?? null, eventId: `rock-quote-approval-cancel:${a.id}`,
        });
        if (a.run_id) deliveryIds.push(deliveryId);
      }
    }
    await q("update rock.quote set status = 'cancelled', version = version + 1, updated_at = now() where id = $1", [id]);
    await recordAudit(q, ctx, { action: 'quote.cancel', objectType: 'quote', objectId: id, detail: { approvalIds } });
    await emitEvent(q, ctx, { type: 'quote.cancelled', aggregateType: 'quote', aggregateId: id, payload: { approvalIds } });
    return { detail: await readQuote(q, ctx, id), deliveryIds };
  });
  for (const deliveryId of result.deliveryIds) await executeDraflowDelivery(db, ctx.tenantId, deliveryId);
  return result.detail;
}

export async function archiveQuote(db: Db, ctx: Ctx, id: string, body: unknown) {
  return writeWithDeniedAudit(db, ctx, { action: 'quote.archive', objectType: 'quote', objectId: id, operation: 'delete', existenceCheck: { table: 'quote', id } }, async (q) => {
    const cur = await quoteForUpdate(q, ctx, id);
    const b = only(body, ['version']);
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    assertAllowed(ctx, 'Quote', 'archive', cur);
    if (cur.status !== 'cancelled') throw new HttpError(409, '取消済みの見積のみアーカイブできます。');
    const updated = await q(
      "update rock.quote set archived_at = now(), version = version + 1, updated_at = now() where id = $1 and tenant_id = $2 and version = $3 and status = 'cancelled' and archived_at is null",
      [id, ctx.tenantId, cur.version]);
    if (!updated.rowCount) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    await recordAudit(q, ctx, { action: 'quote.archive', objectType: 'quote', objectId: id, detail: { status: cur.status } });
    await emitEvent(q, ctx, { type: 'quote.archived', aggregateType: 'quote', aggregateId: id, payload: { status: cur.status } });
    return { id, archived: true };
  });
}

export async function restoreQuote(db: Db, ctx: Ctx, id: string, body: unknown) {
  return writeWithDeniedAudit(db, ctx, { action: 'quote.restore', objectType: 'quote', objectId: id, operation: 'update', existenceCheck: { table: 'quote', id, includeArchived: true } }, async (q) => {
    const cur = (await q(
      `select q.*, d.archived_at as parent_deal_archived_at from rock.quote q join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
         where q.id = $3 and q.tenant_id = $1 and q.archived_at is not null
           and ${dealWritablePredicate('d', '$1', '$2')}
         for update of q`,
      [ctx.tenantId, ctx.userId, id])).rows[0];
    if (!cur) throw new HttpError(404, '見積が見つかりません。');
    const b = only(body, ['version']);
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    assertAllowed(ctx, 'Quote', 'archive', cur);
    if (cur.parent_deal_archived_at) throw new HttpError(409, '親商談がアーカイブされているため、この見積は復元できません。');
    if (cur.status !== 'cancelled') throw new HttpError(409, '取消済みの見積のみ復元できます。');
    // Restoring only makes the quote visible again; the business status stays cancelled.
    const updated = await q(
      "update rock.quote set archived_at = null, version = version + 1, updated_at = now() where id = $1 and tenant_id = $2 and version = $3 and status = 'cancelled' and archived_at is not null",
      [id, ctx.tenantId, cur.version]);
    if (!updated.rowCount) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    await recordAudit(q, ctx, { action: 'quote.restore', objectType: 'quote', objectId: id, detail: { status: cur.status } });
    await emitEvent(q, ctx, { type: 'quote.restored', aggregateType: 'quote', aggregateId: id, payload: { status: cur.status } });
    return { id, restored: true };
  });
}

export async function confirmQuote(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version', 'adopt']);
  const explicitAdopt = b.adopt === undefined ? undefined : bool(b.adopt, '採用見積フラグ');
  return writeWithDeniedAudit(db, ctx, { action: 'quote.confirm', objectType: 'quote', objectId: id, operation: 'update', existenceCheck: { table: 'quote', id } }, async (q) => {
    const cur = await quoteForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Quote', 'confirm', cur);
    if (cur.status === 'confirmed') return readQuote(q, ctx, id);
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    // Expiration guard: expired quotes cannot be confirmed until valid_until is extended (and re-approved if needed).
    if (cur.valid_until && String(cur.valid_until) < todayJst()) {
      throw new HttpError(409, '有効期限を過ぎた見積は確定できません。有効期限を更新して再申請してください。', 'QUOTE_EXPIRED');
    }
    const lines = await loadLines(q, ctx.tenantId, id);
    const summary = summarizeQuote({ quote_number: cur.quote_number, title: cur.title, valid_until: cur.valid_until, notes: cur.notes, content_revision: Number(cur.content_revision), tax_rounding: (cur.tax_rounding ?? 'floor') as TaxRounding, price_book_id: cur.price_book_id ?? null }, lines);
    let approvalId: string | null = null;
    if (cur.status === 'draft') {
      if (summary.requires_approval) throw new HttpError(422, 'この見積には承認が必要です。先に承認を申請してください。');
    } else if (cur.status === 'approved') {
      const latest = (await q(`select ${APPROVAL_SELECT_COLS} from rock.quote_approval a where a.quote_id = $1 and a.tenant_id = $2 order by a.requested_at desc, a.id desc limit 1`, [id, ctx.tenantId])).rows[0] as ApprovalRow | undefined;
      if (!latest || latest.status !== 'approved' || Number(latest.content_revision) !== Number(cur.content_revision)
        || latest.content_hash !== summary.content_hash || latest.policy_version !== summary.policy_version) {
        throw new HttpError(409, '承認記録が現在の見積内容と一致しないため確定できません。');
      }
      approvalId = latest.id;
    } else if (cur.status === 'pending_approval') {
      throw new HttpError(409, '承認待ちのため確定できません。');
    } else if (cur.status === 'rejected') {
      throw new HttpError(409, '却下された見積は確定できません。内容を修正して再申請してください。');
    } else if (cur.status === 'cancelled') {
      throw new HttpError(409, '取消済みの見積は確定できません。');
    } else {
      throw new HttpError(409, 'この状態の見積は確定できません。');
    }
    // Lock the parent deal before checking/updating adopted quote so concurrent confirms cannot race.
    const deal = (await q('select id, stage, amount, archived_at from rock.deal where id = $1 and tenant_id = $2 and archived_at is null for update', [cur.deal_id, ctx.tenantId])).rows[0];
    const existingAdopted = (await q(
      'select id from rock.quote where tenant_id = $1 and deal_id = $2 and is_adopted = true and archived_at is null and id <> $3',
      [ctx.tenantId, cur.deal_id, id],
    )).rows[0];
    if (deal && deal.stage === 'won' && existingAdopted && explicitAdopt === true) {
      throw new HttpError(409, '受注済みの商談では採用見積を変更できません。', 'DEAL_ALREADY_WON');
    }
    const shouldAdopt = (deal && deal.stage === 'won' && existingAdopted)
      ? false
      : (explicitAdopt === true || !existingAdopted);
    const previousAdoptedQuoteId = shouldAdopt && existingAdopted ? String(existingAdopted.id) : null;
    if (shouldAdopt && existingAdopted) {
      await q('update rock.quote set is_adopted = false, version = version + 1, updated_at = now() where id = $1 and tenant_id = $2', [existingAdopted.id, ctx.tenantId]);
    }
    const updated = (await q(
      `update rock.quote set status = 'confirmed', confirmed_by = $2, confirmed_at = now(), version = version + 1, updated_at = now(),
         subtotal = $3, discount_total = $4, total = $5, tax_total = $6, grand_total = $7,
         cost_total = $8, cost_total_overflow = $9, gross_profit = $10, gross_margin_bp = $11, hash_version = $12, approval_reasons = $13::jsonb,
         is_adopted = $14, requires_approval = $15 where id = $1
       returning id, deal_id, quote_number, status, total, version`,
      [
        id, ctx.userId, summary.subtotal, summary.discount_total, summary.total, summary.tax_total, summary.grand_total,
        summary.cost_total, summary.cost_total_overflow, summary.gross_profit, summary.gross_margin_bp, summary.hash_version, JSON.stringify(summary.approval_reasons),
        shouldAdopt, summary.requires_approval,
      ],
    )).rows[0];
    // Sync an open deal's amount ONLY when this quote becomes the adopted quote.
    if (shouldAdopt && deal && OPEN_DEAL_STAGES.includes(deal.stage) && Number(deal.amount) !== Number(updated.total)) {
      await q('update rock.deal set amount = $2, version = version + 1, updated_at = now(), touched_at = now() where id = $1', [deal.id, updated.total]);
      await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value) values ($1,$2,$3,'amount','',$4,$5)",
        [ctx.tenantId, deal.id, ctx.userId, String(deal.amount), String(updated.total)]);
      await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value) values ($1,$2,$3,'quote',$4,$5,$6)",
        [ctx.tenantId, deal.id, ctx.userId, `見積 ${cur.quote_number} を採用見積として確定しました。`, null, cur.quote_number]);
      await recordAudit(q, ctx, { action: 'deal.update', objectType: 'deal', objectId: deal.id, detail: { fields: ['amount'] } });
      await emitEvent(q, ctx, { type: 'deal.updated', aggregateType: 'deal', aggregateId: deal.id, payload: { fields: ['amount'] } });
    }
    await recordAudit(q, ctx, { action: 'quote.confirm', objectType: 'quote', objectId: id, detail: { approvalId, adopted: shouldAdopt, ...(previousAdoptedQuoteId ? { previousAdoptedQuoteId } : {}) } });
    await emitEvent(q, ctx, { type: 'quote.confirmed', aggregateType: 'quote', aggregateId: id, payload: { dealId: cur.deal_id, adopted: shouldAdopt } });
    return readQuote(q, ctx, id);
  });
}

export async function adoptQuote(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version']);
  return writeWithDeniedAudit(db, ctx, { action: 'quote.adopt', objectType: 'quote', objectId: id, operation: 'update', existenceCheck: { table: 'quote', id } }, async (q) => {
    const cur = await quoteForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Quote', 'confirm', cur);
    if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    if (cur.status !== 'confirmed') throw new HttpError(409, '確定済みの見積のみ採用見積に設定できます。');
    if (cur.is_adopted) return readQuote(q, ctx, id);
    const deal = (await q('select id, stage, amount, archived_at from rock.deal where id = $1 and tenant_id = $2 and archived_at is null for update', [cur.deal_id, ctx.tenantId])).rows[0];
    if (deal && deal.stage === 'won') {
      throw new HttpError(409, '受注済みの商談では採用見積を変更できません。', 'DEAL_ALREADY_WON');
    }
    const prevAdopted = (await q(
      'select id from rock.quote where tenant_id = $1 and deal_id = $2 and is_adopted = true and archived_at is null and id <> $3',
      [ctx.tenantId, cur.deal_id, id],
    )).rows[0];
    const previousAdoptedQuoteId = prevAdopted ? String(prevAdopted.id) : null;
    await q(
      'update rock.quote set is_adopted = false, version = version + 1, updated_at = now() where tenant_id = $1 and deal_id = $2 and is_adopted = true and archived_at is null and id <> $3',
      [ctx.tenantId, cur.deal_id, id],
    );
    await q('update rock.quote set is_adopted = true, version = version + 1, updated_at = now() where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
    if (deal && OPEN_DEAL_STAGES.includes(deal.stage) && Number(deal.amount) !== Number(cur.total)) {
      await q('update rock.deal set amount = $2, version = version + 1, updated_at = now(), touched_at = now() where id = $1', [deal.id, cur.total]);
      await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value) values ($1,$2,$3,'amount','',$4,$5)",
        [ctx.tenantId, deal.id, ctx.userId, String(deal.amount), String(cur.total)]);
      await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value) values ($1,$2,$3,'quote',$4,$5,$6)",
        [ctx.tenantId, deal.id, ctx.userId, `採用見積を ${cur.quote_number} に変更しました。`, null, cur.quote_number]);
      await recordAudit(q, ctx, { action: 'deal.update', objectType: 'deal', objectId: deal.id, detail: { fields: ['amount'] } });
      await emitEvent(q, ctx, { type: 'deal.updated', aggregateType: 'deal', aggregateId: deal.id, payload: { fields: ['amount'] } });
    }
    await recordAudit(q, ctx, { action: 'quote.adopt', objectType: 'quote', objectId: id, detail: { dealId: cur.deal_id, ...(previousAdoptedQuoteId ? { previousAdoptedQuoteId } : {}) } });
    await emitEvent(q, ctx, { type: 'quote.adopted', aggregateType: 'quote', aggregateId: id, payload: { dealId: cur.deal_id } });
    return readQuote(q, ctx, id);
  });
}

// ---- approvals ----

function approvalDto(row: Row, canSeeCost = false): Dto {
  const subtotal = Number(row.subtotal ?? 0); const discount = Number(row.discount_total ?? 0);
  const dto: Dto = {
    id: row.id, quote_id: row.quote_id, content_revision: Number(row.content_revision),
    engine: row.engine, run_id: row.run_id ?? null,
    status: row.status, step_no: Number(row.step_no ?? 1), total_steps: Number(row.total_steps ?? 1),
    requested_by: row.requested_by, requester_name: row.requester_name ?? null,
    requested_at: row.requested_at, decided_by: row.decided_by ?? null, decider_name: row.decider_name ?? null,
    decided_at: row.decided_at ?? null, decision_note: row.decision_note ?? '', updated_at: row.updated_at,
    quote_number: row.quote_number, quote_title: row.quote_title, quote_status: row.quote_status,
    price_book_id: row.price_book_id ?? null, price_book_name: row.price_book_name ?? null,
    subtotal, discount_total: discount, total: Number(row.total ?? 0),
    tax_rounding: (row.tax_rounding ?? 'floor') as TaxRounding,
    tax_total: Number(row.tax_total ?? 0),
    grand_total: Number(row.grand_total ?? row.total ?? 0),
    hash_version: Number(row.hash_version ?? 1),
    approval_reasons: formatApprovalReasons(row.approval_reasons, canSeeCost),
    requires_approval: Boolean(row.requires_approval), valid_until: row.valid_until ?? null,
    deal_id: row.deal_id, quote_content_revision: Number(row.quote_content_revision), quote_version: Number(row.quote_version),
    deal_name: row.deal_name, deal_owner_id: row.deal_owner_id, deal_stage: row.deal_stage, deal_owner_name: row.deal_owner_name,
    line_count: Number(row.line_count ?? 0),
    effective_discount_bp: subtotal > 0 ? Math.round((discount * 10000) / subtotal) : 0,
    threshold_bp: discountThresholdBp(),
  };
  if (canSeeCost) {
    const overflow = Boolean(row.cost_total_overflow);
    dto.content_hash = row.content_hash;
    dto.policy_version = row.policy_version;
    dto.cost_total_overflow = overflow;
    dto.cost_total = overflow || row.cost_total === null || row.cost_total === undefined ? null : Number(row.cost_total);
    dto.gross_profit = overflow || row.gross_profit === null || row.gross_profit === undefined ? null : Number(row.gross_profit);
    dto.gross_margin_bp = overflow || row.gross_margin_bp === null || row.gross_margin_bp === undefined ? null : Number(row.gross_margin_bp);
  }
  return dto;
}

const APPROVAL_JOIN_SELECT = `${APPROVAL_SELECT_COLS}, ru.name as requester_name, du.name as decider_name,
  q.quote_number, q.title as quote_title, q.status as quote_status, q.subtotal, q.discount_total, q.total,
  q.price_book_id, (select pb.name from rock.price_book pb where pb.id = q.price_book_id and pb.tenant_id = q.tenant_id) as price_book_name,
  q.cost_total, q.cost_total_overflow, q.gross_profit, q.gross_margin_bp, q.hash_version, q.approval_reasons,
  q.tax_rounding, q.tax_total, q.grand_total,
  q.requires_approval, q.valid_until, q.deal_id, q.content_revision as quote_content_revision, q.version as quote_version,
  d.name as deal_name, d.owner_id as deal_owner_id, d.stage as deal_stage, ou.name as deal_owner_name,
  (select count(*)::int from rock.quote_line l where l.quote_id = q.id and l.tenant_id = q.tenant_id) as line_count`;
const APPROVAL_JOIN_FROM = `from rock.quote_approval a
  join rock.quote q on q.id = a.quote_id and q.tenant_id = a.tenant_id
  join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
  join rock.app_user ru on ru.id = a.requested_by
  left join rock.app_user du on du.id = a.decided_by
  join rock.app_user ou on ou.id = d.owner_id`;

async function readApprovalDetail(q: Q, ctx: Ctx, id: string): Promise<Dto | undefined> {
  const row = (await q(`select ${APPROVAL_JOIN_SELECT} ${APPROVAL_JOIN_FROM} where a.id = $1 and a.tenant_id = $2`, [id, ctx.tenantId])).rows[0];
  if (!row) return undefined;
  const canSeeCost = canReadProductCost(ctx);
  const lines = (await q(`select ${QUOTE_LINE_COLUMNS} from rock.quote_line where quote_id = $1 and tenant_id = $2 order by line_no`, [row.quote_id, ctx.tenantId])).rows.map((r) => quoteLineDto(r, canSeeCost));
  return { ...approvalDto(row, canSeeCost), lines };
}

export async function listApprovals(db: Db, ctx: Ctx, query: Record<string, string | undefined>): Promise<Dto[]> {
  if (!isManagerOrAdmin(ctx)) {
    const err = new HttpError(403, '承認一覧は上長以上の権限が必要です。', 'NOT_APPROVER');
    await recordDenied(db, ctx, 'quote.approval_list', 'quote_approval', '', { reason: 'NOT_APPROVER', operation: 'read' });
    err.denialAudited = true;
    throw err;
  }
  assertAllowed(ctx, 'Quote', 'approve');
  const statusParam = (query.status ?? '').trim();
  const statuses: readonly string[] = APPROVAL_STATUSES;
  let statusClause = `and a.status in ${OPEN_APPROVAL_SQL}`;
  if (statusParam === 'open' || statusParam === '') statusClause = `and a.status in ${OPEN_APPROVAL_SQL}`;
  else if (statusParam === 'all') statusClause = '';
  else if (statuses.includes(statusParam)) { statusClause = 'and a.status = $3'; }
  else throw bad('status の指定が正しくありません。');
  const isAdmin = ctx.isAdmin === true || (ctx.roles ?? []).includes('admin');
  return db.read(async (q) => {
    const params: unknown[] = [ctx.tenantId, ctx.userId];
    if (statusClause.includes('$3')) params.push(statusParam);
    const rows = (await q(
      `select ${APPROVAL_JOIN_SELECT} ${APPROVAL_JOIN_FROM}
        where a.tenant_id = $1 and d.archived_at is null and q.archived_at is null
          and ${ownerVisiblePredicate('d.owner_id', '$1', '$2')}
          ${statusClause}
          ${isAdmin ? '' : 'and a.requested_by <> $2'}
        order by a.requested_at desc, a.id desc`, params)).rows;
    const canSeeCost = canReadProductCost(ctx);
    return rows.map((r) => approvalDto(r, canSeeCost));
  });
}

export async function getApproval(db: Db, ctx: Ctx, id: string): Promise<Dto> {
  return readWithDeniedAudit(db, ctx, { action: 'quote.approval_read', objectType: 'quote_approval', objectId: id, operation: 'read', existenceCheck: { table: 'quote_approval', id } }, () => db.read(async (q) => {
    const row = (await q(
      `select ${APPROVAL_JOIN_SELECT} ${APPROVAL_JOIN_FROM}
        where a.id = $3 and a.tenant_id = $1 and d.archived_at is null and q.archived_at is null
          and ${ownerVisiblePredicate('d.owner_id', '$1', '$2')}`,
      [ctx.tenantId, ctx.userId, id],
    )).rows[0];
    if (!row) throw new HttpError(404, '承認申請が見つかりません。');
    if (!isManagerOrAdmin(ctx) && row.requested_by !== ctx.userId) throw new HttpError(403, 'この承認申請を閲覧する権限がありません。', 'NOT_APPROVER');
    const canSeeCost = canReadProductCost(ctx);
    const lines = (await q(`select ${QUOTE_LINE_COLUMNS} from rock.quote_line where quote_id = $1 and tenant_id = $2 order by line_no`, [row.quote_id, ctx.tenantId])).rows.map((r) => quoteLineDto(r, canSeeCost));
    return { ...approvalDto(row, canSeeCost), lines };
  }));
}

const APPROVAL_DECISION_ACTIONS = new Set(['SELF_APPROVAL', 'NOT_APPROVER', 'DEAL_NOT_VISIBLE', 'APPROVAL_NOT_OPEN', 'STALE_CONTENT']);

export async function decideApproval(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['decision', 'note']);
  const decision = oneOf(b.decision, ['approved', 'rejected'] as const, '承認結果');
  const note = text(b.note ?? '', 'コメント', 2000, false);
  const action = decision === 'approved' ? 'quote.approve' : 'quote.reject';
  try {
    const result = await writeWithDeniedAudit(db, ctx, { action, objectType: 'quote_approval', objectId: id, operation: 'approve', existenceCheck: { table: 'quote_approval', id } }, async (q) => {
      const pre = (await q('select id, quote_id from rock.quote_approval where id = $1 and tenant_id = $2', [id, ctx.tenantId])).rows[0];
      if (!pre) throw new HttpError(404, '承認申請が見つかりません。');
      const quote = (await q('select * from rock.quote where id = $1 and tenant_id = $2 and archived_at is null for update', [pre.quote_id, ctx.tenantId])).rows[0];
      const approval = (await q('select * from rock.quote_approval where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0] as ApprovalRow | undefined;
      if (!quote || !approval || approval.quote_id !== quote.id) throw new HttpError(404, '承認申請が見つかりません。');
      if (approval.status === 'pending_dispatch') throw new HttpError(409, '承認申請はまだ準備中です。しばらくしてからお試しください。', 'APPROVAL_NOT_READY');
      if (approval.status !== 'pending') throw new HttpError(409, 'この承認申請は既に処理済みです。', 'APPROVAL_NOT_OPEN');
      if (approval.requested_by === ctx.userId) throw new HttpError(403, '自分の申請は承認・却下できません。', 'SELF_APPROVAL');
      if (!isManagerOrAdmin(ctx)) throw new HttpError(403, '承認・却下は上長以上の権限が必要です。', 'NOT_APPROVER');
      const visible = await q(
        `select 1 from rock.deal d where d.id = $3 and d.tenant_id = $1 and d.archived_at is null
           and ${ownerVisiblePredicate('d.owner_id', '$1', '$2')}`,
        [ctx.tenantId, ctx.userId, quote.deal_id],
      );
      if (!visible.rowCount) throw new HttpError(403, 'この見積の承認権限がありません。', 'DEAL_NOT_VISIBLE');
      assertAllowed(ctx, 'Quote', decision === 'approved' ? 'approve' : 'reject', quote);
      const lines = await loadLines(q, ctx.tenantId, quote.id);
      const summary = summarizeQuote({ quote_number: quote.quote_number, title: quote.title, valid_until: quote.valid_until, notes: quote.notes, content_revision: Number(quote.content_revision), tax_rounding: (quote.tax_rounding ?? 'floor') as TaxRounding, price_book_id: quote.price_book_id ?? null }, lines);
      if (quote.status !== 'pending_approval' || Number(quote.content_revision) !== Number(approval.content_revision)
        || summary.content_hash !== approval.content_hash || summary.policy_version !== approval.policy_version) {
        throw new HttpError(409, '見積の内容が承認申請時と一致しないため、この申請では判断できません。', 'STALE_CONTENT');
      }
      const stepNo = Number((approval as any).step_no ?? 1);
      const totalSteps = Number((approval as any).total_steps ?? 1);
      const step1DecidedBy = (approval as any).step1_decided_by as string | null | undefined;
      if (stepNo >= 2) {
        if (!ctx.isAdmin) throw new HttpError(403, '最終承認（2段階目）は管理者の権限が必要です。', 'ADMIN_REQUIRED_FOR_FINAL_STEP');
        if (step1DecidedBy && step1DecidedBy === ctx.userId) throw new HttpError(403, '1段階目と同じ承認者は最終承認できません。', 'SEPARATION_OF_DUTIES');
      }

      // Multi-step approval: approving step 1 of 2 advances to step 2 (requires a different admin).
      if (decision === 'approved' && stepNo < totalSteps) {
        const advanced = (await q(
          `update rock.quote_approval set step_no = $2, step1_decided_by = $3, decision_note = $4, updated_at = now() where id = $1
           returning id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, run_id, status, requested_by, requested_at, decided_by, decided_at, decision_note, updated_at`,
          [approval.id, stepNo + 1, ctx.userId, note],
        )).rows[0] as ApprovalRow;
        await recordAudit(q, ctx, { action: 'quote.approve_step', objectType: 'quote', objectId: quote.id, detail: { approvalId: approval.id, stepNo, nextStepNo: stepNo + 1 } });
        await emitEvent(q, ctx, { type: 'quote.approval_requested', aggregateType: 'quote', aggregateId: quote.id, payload: { approvalId: approval.id, stepNo: stepNo + 1 } });
        const detail = await readApprovalDetail(q, ctx, approval.id);
        return { approval: advanced, detail, deliveryId: null };
      }

      const updated = (await q(
        `update rock.quote_approval set status = $2, decided_by = $3, decided_at = now(), decision_note = $4, updated_at = now() where id = $1
         returning id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, run_id, status, requested_by, requested_at, decided_by, decided_at, decision_note, updated_at`,
        [approval.id, decision, ctx.userId, note],
      )).rows[0] as ApprovalRow;
      await q('update rock.quote set status = $2, version = version + 1, updated_at = now() where id = $1', [quote.id, decision]);
      await recordAudit(q, ctx, { action, objectType: 'quote', objectId: quote.id, detail: { approvalId: approval.id } });
      await emitEvent(q, ctx, { type: 'quote.approval_decided', aggregateType: 'quote', aggregateId: quote.id, payload: { approvalId: approval.id, decision } });
      let deliveryId: string | null = null;
      if (updated.engine === 'draflow') {
        deliveryId = await upsertDeliveryRowInTx(q, {
          tenantId: ctx.tenantId,
          approvalId: updated.id,
          quoteId: quote.id,
          kind: 'decision',
          decision,
          runId: updated.run_id,
          eventId: `rock-quote-approval-decision:${updated.id}:${decision}`,
        });
      }
      const detail = await readApprovalDetail(q, ctx, approval.id);
      return { approval: updated, detail, deliveryId };
    });
    let delivery: unknown = null;
    if (result.deliveryId) delivery = await executeDraflowDelivery(db, ctx.tenantId, result.deliveryId);
    return { ...(result.detail as Row), draflow_delivery: delivery };
  } catch (e) {
    if (e instanceof HttpError && !e.denialAudited && e.code && APPROVAL_DECISION_ACTIONS.has(e.code) && ![401, 404].includes(e.status)) {
      await recordDenied(db, ctx, action, 'quote_approval', id, { reason: e.code, operation: 'approve' });
      e.denialAudited = true;
    }
    throw e;
  }
}

export async function retryApproval(db: Db, ctx: Ctx, id: string): Promise<Dto> {
  try {
    const target = await writeWithDeniedAudit(db, ctx, { action: 'quote.approval_retry', objectType: 'quote', objectId: id, operation: 'approve', existenceCheck: { table: 'quote', id } }, async (q) => {
      const quote = await quoteForUpdate(q, ctx, id);
      if (!isManagerOrAdmin(ctx)) throw new HttpError(403, '承認の再試行は上長以上の権限が必要です。', 'NOT_APPROVER');
      assertAllowed(ctx, 'Quote', 'approve', quote);
      const latest = (await q(`select ${APPROVAL_SELECT_COLS} from rock.quote_approval a where a.quote_id = $1 and a.tenant_id = $2 order by a.requested_at desc, a.id desc limit 1`, [id, ctx.tenantId])).rows[0] as ApprovalRow | undefined;
      if (!latest) throw new HttpError(409, '再試行する承認申請がありません。');
      if (latest.engine !== 'draflow') throw new HttpError(409, 'この承認申請はDraflowを使用していません。');
      if (latest.status === 'pending_dispatch' || latest.status === 'approved' || latest.status === 'rejected' || latest.status === 'pending') {
        let deliveryId: string | null = null;
        if (latest.status === 'approved' || latest.status === 'rejected') {
          deliveryId = await upsertDeliveryRowInTx(q, {
            tenantId: ctx.tenantId,
            approvalId: latest.id,
            quoteId: id,
            kind: 'decision',
            decision: latest.status,
            runId: latest.run_id,
            eventId: `rock-quote-approval-decision:${latest.id}:${latest.status}`,
          });
        }
        return { approval: latest, deliveryId, mode: latest.status === 'pending_dispatch' ? 'start' : latest.status === 'pending' ? 'none' : 'deliver' } as const;
      }
      throw new HttpError(409, 'この承認申請は再試行できません。');
    });
    if (target.mode === 'start') {
      try {
        await startDraflowApproval(db, ctx.tenantId, target.approval);
        await waitForApprovalStatus(db, target.approval.id, ['pending'], 500);
      } catch (e) {
        const errorId = newErrorId();
        logServerError(errorId, 'draflow.start_approval', e, { quoteId: id, approvalId: target.approval.id });
        throw new HttpError(503, 'Draflow承認サービスを起動できませんでした。', 'DRAFLOW_START_FAILED', errorId);
      }
    } else if (target.mode === 'deliver') {
      const delivery = target.deliveryId
        ? await executeDraflowDelivery(db, ctx.tenantId, target.deliveryId)
        : await deliverDraflowDecision(db, ctx.tenantId, target.approval);
      if (!delivery.delivered) {
        const errorId = delivery.errorId ?? newErrorId();
        throw new HttpError(503, delivery.error ?? 'Draflowへの承認結果の配送に失敗しました。', delivery.code ?? 'DRAFLOW_DELIVERY_FAILED', errorId);
      }
    }
    return db.read((q) => readQuote(q, ctx, id));
  } catch (e) {
    if (e instanceof HttpError && !e.denialAudited && e.status === 403 && e.code === 'NOT_APPROVER') {
      await recordDenied(db, ctx, 'quote.approval_retry', 'quote', id, { reason: e.code, operation: 'approve' });
      e.denialAudited = true;
    }
    throw e;
  }
}

// ---- HTTP mounting ----

export function mountCommerce(app: Hono<AppEnv>, db: Db): void {
  app.get('/products', async (c) => c.json(await listProducts(db, c.var.ctx, c.req.query())));
  app.get('/products/:id', async (c) => c.json(await getProduct(db, c.var.ctx, requireId(c.req.param('id'), '商品が見つかりません。'))));
  app.post('/products', async (c) => c.json(await createProduct(db, c.var.ctx, await readJson(c)), 201));
  app.patch('/products/:id', async (c) => c.json(await updateProduct(db, c.var.ctx, requireId(c.req.param('id'), '商品が見つかりません。'), await readJson(c))));
  app.post('/products/:id/archive', async (c) => c.json(await archiveProduct(db, c.var.ctx, requireId(c.req.param('id'), '商品が見つかりません。'), await readJson(c))));

  app.get('/price-books', async (c) => c.json(await listPriceBooks(db, c.var.ctx, c.req.query())));
  app.get('/price-books/:id', async (c) => c.json(await getPriceBook(db, c.var.ctx, requireId(c.req.param('id'), '価格表が見つかりません。'))));
  app.post('/price-books', async (c) => c.json(await createPriceBook(db, c.var.ctx, await readJson(c)), 201));
  app.patch('/price-books/:id', async (c) => c.json(await updatePriceBook(db, c.var.ctx, requireId(c.req.param('id'), '価格表が見つかりません。'), await readJson(c))));
  app.put('/price-books/:id/entries', async (c) => c.json(await replacePriceBookEntries(db, c.var.ctx, requireId(c.req.param('id'), '価格表が見つかりません。'), await readJson(c))));

  app.get('/quotes', async (c) => c.json(await listQuotes(db, c.var.ctx, c.req.query())));
  app.get('/quotes/:id', async (c) => c.json(await getQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'))));
  app.get('/quotes/:id/pdf', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), '見積が見つかりません。');
    if (!isManagerOrAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'quote.pdf_export', objectType: 'quote', objectId: id, detail: { reason: 'NO_GRANT', operation: 'export' } }, new HttpError(403, '見積PDFの出力は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    assertAllowed(ctx, 'Quote', 'export');
    const quote = await getQuote(db, ctx, id);
    let pdfBytes: Uint8Array;
    try {
      pdfBytes = await generateQuotePdf({
        quote_number: String(quote.quote_number),
        title: String(quote.title ?? ''),
        deal_name: String(quote.deal_name ?? ''),
        owner_name: String(quote.owner_name ?? ''),
        status: String(quote.status ?? ''),
        valid_until: quote.valid_until ? String(quote.valid_until) : null,
        notes: String(quote.notes ?? ''),
        subtotal: Number(quote.subtotal ?? 0),
        discount_total: Number(quote.discount_total ?? 0),
        total: Number(quote.total ?? 0),
        tax_rounding: (quote.tax_rounding ?? 'floor') as TaxRounding,
        tax_total: Number(quote.tax_total ?? 0),
        grand_total: Number(quote.grand_total ?? quote.total ?? 0),
        tax_breakdown: quote.tax_breakdown ?? [],
        lines: quote.lines ?? [],
        confirmed_at: quote.confirmed_at ? String(quote.confirmed_at) : null,
      });
    } catch (e) {
      if (e instanceof Error && e.message === 'PDF_CJK_FONT_MISSING') {
        throw new HttpError(503, '日本語フォントが設定されていないため、PDF を出力できません（ROCK_PDF_FONT_PATH を確認してください）。', 'PDF_FONT_UNAVAILABLE');
      }
      throw e;
    }
    await db.write((q) => recordAudit(q, ctx, { action: 'quote.pdf_export', objectType: 'quote', objectId: id, detail: { lineCount: (quote.lines ?? []).length } }));
    const safeName = String(quote.quote_number).replace(/[^A-Za-z0-9._-]/g, '_') || 'quote';
    return new Response(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safeName}.pdf"`,
        'Cache-Control': 'no-store',
      },
    });
  });
  app.post('/quotes', async (c) => c.json(await createQuote(db, c.var.ctx, await readJson(c)), 201));
  app.patch('/quotes/:id', async (c) => c.json(await updateQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'), await readJson(c))));
  app.post('/quotes/:id/submit', async (c) => c.json(await submitQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'), await readJson(c))));
  app.post('/quotes/:id/confirm', async (c) => c.json(await confirmQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'), await readJson(c))));
  app.post('/quotes/:id/adopt', async (c) => c.json(await adoptQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'), await readJson(c))));
  app.post('/quotes/:id/withdraw', async (c) => c.json(await withdrawQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'), await readJson(c))));
  app.post('/quotes/:id/cancel', async (c) => c.json(await cancelQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'), await readJson(c))));
  app.post('/quotes/:id/archive', async (c) => c.json(await archiveQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'), await readJson(c))));
  app.post('/quotes/:id/restore', async (c) => c.json(await restoreQuote(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'), await readJson(c))));
  app.post('/quotes/:id/retry-approval', async (c) => c.json(await retryApproval(db, c.var.ctx, requireId(c.req.param('id'), '見積が見つかりません。'))));

  app.get('/approvals', async (c) => c.json(await listApprovals(db, c.var.ctx, c.req.query())));
  app.get('/approvals/engine-status', async (c) => c.json(await getApprovalEngineStatus(db, c.var.ctx)));
  app.get('/approvals/deliveries', async (c) => c.json(await listApprovalDeliveries(db, c.var.ctx, c.req.query())));
  app.post('/approvals/deliveries/:id/retry', async (c) => c.json(await retryApprovalDelivery(db, c.var.ctx, requireId(c.req.param('id'), '配送記録が見つかりません。'))));
  app.get('/approvals/:id', async (c) => c.json(await getApproval(db, c.var.ctx, requireId(c.req.param('id'), '承認申請が見つかりません。'))));
  app.post('/approvals/:id/decide', async (c) => c.json(await decideApproval(db, c.var.ctx, requireId(c.req.param('id'), '承認申請が見つかりません。'), await readJson(c))));
}
