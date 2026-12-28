// Step 2c: Contracts, immutable quote-derived contract lines, installed assets, and renewal alert scheduler.
// Fixed-table standard objects registered in object-registry.ts, protected by AccessKit (Layer 1) + SQL predicates (Layer 2) + PG RLS.
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { type Db, type Q, runWithTenant } from '@rock/db';
import type { AppEnv } from '../env.ts';
import {
  HttpError,
  assertAssignable,
  assetReadablePredicate,
  assetWritablePredicate,
  contractReadablePredicate,
  contractWritablePredicate,
  dealReadablePredicate,
  dealWritablePredicate,
  type Ctx,
} from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { assertAllowed, validatePatch } from '../authz.ts';
import { logServerError, newErrorId } from '../error-response.ts';
import { readJson, requireId } from '../http.ts';
import { amount, bad, bool, day, integer, isUuid, oneOf, only, optionalDay, optionalUuid, text, uuid } from '../validation.ts';
import { quoteContentHash, type BillingCycle, type TaxRounding } from './commerce.ts';
import { createNotification } from './notifications.ts';

type Row = Record<string, any> & { id: string; version: number; tenant_id: string };
type Dto = Record<string, any>;

export const CONTRACT_STATUSES = ['draft', 'active', 'pending_renewal', 'renewed', 'expired', 'cancelled'] as const;
export const ASSET_STATUSES = ['planned', 'active', 'maintenance', 'retired'] as const;
export const BILLING_CYCLES = ['one_time', 'monthly', 'annual'] as const;
const MAX_MONEY = 1_000_000_000_000n;

function todayJst(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addYearsMinusOneDayIso(isoDate: string, years = 1): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + years);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function genCode(prefix: string, dateStr: string): string {
  return `${prefix}-${dateStr.replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`;
}

function dateText(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

const CONTRACT_COLS = `c.id, c.tenant_id, c.contract_number, c.account_id, c.deal_id, c.source_quote_id, c.source_quote_revision,
  c.source_quote_hash, c.title, c.status, c.start_date, c.end_date, c.auto_renew, c.renewal_notice_days,
  c.billing_cycle, c.total_amount, c.owner_id, c.notes, c.version, c.created_by, c.created_at, c.updated_at, c.archived_at`;

const CONTRACT_LINE_COLS = 'id, contract_id, line_no, product_id, description, quantity, unit_price, net_amount, tax_rate_bp, billing_cycle';

const ASSET_COLS = `ia.id, ia.tenant_id, ia.asset_code, ia.account_id, ia.contract_id, ia.product_id, ia.source_quote_id, ia.source_quote_revision,
  ia.name, ia.serial_number, ia.quantity, ia.status, ia.installed_at, ia.warranty_end_date, ia.owner_id, ia.notes,
  ia.version, ia.created_by, ia.created_at, ia.updated_at, ia.archived_at`;

function contractDto(row: Row): Dto {
  return {
    id: row.id,
    contract_number: row.contract_number,
    account_id: row.account_id,
    account_name: row.account_name ?? null,
    deal_id: row.deal_id ?? null,
    deal_name: row.deal_name ?? null,
    source_quote_id: row.source_quote_id ?? null,
    source_quote_number: row.source_quote_number ?? null,
    source_quote_revision: row.source_quote_revision === null || row.source_quote_revision === undefined ? null : Number(row.source_quote_revision),
    source_quote_hash: row.source_quote_hash ?? null,
    title: row.title,
    status: row.status,
    start_date: dateText(row.start_date),
    end_date: dateText(row.end_date),
    auto_renew: Boolean(row.auto_renew),
    renewal_notice_days: Number(row.renewal_notice_days ?? 30),
    billing_cycle: row.billing_cycle,
    total_amount: Number(row.total_amount ?? 0),
    owner_id: row.owner_id,
    owner_name: row.owner_name ?? null,
    notes: row.notes ?? '',
    version: Number(row.version),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at ?? null,
  };
}

function contractLineDto(row: Row): Dto {
  return {
    id: row.id,
    contract_id: row.contract_id,
    line_no: Number(row.line_no),
    product_id: row.product_id ?? null,
    description: row.description,
    quantity: Number(row.quantity),
    unit_price: Number(row.unit_price),
    net_amount: Number(row.net_amount),
    tax_rate_bp: Number(row.tax_rate_bp ?? 0),
    billing_cycle: row.billing_cycle,
  };
}

function assetDto(row: Row): Dto {
  return {
    id: row.id,
    asset_code: row.asset_code,
    account_id: row.account_id,
    account_name: row.account_name ?? null,
    contract_id: row.contract_id ?? null,
    contract_number: row.contract_number ?? null,
    product_id: row.product_id ?? null,
    product_code: row.product_code ?? null,
    source_quote_id: row.source_quote_id ?? null,
    source_quote_revision: row.source_quote_revision === null || row.source_quote_revision === undefined ? null : Number(row.source_quote_revision),
    name: row.name,
    serial_number: row.serial_number ?? '',
    quantity: Number(row.quantity),
    status: row.status,
    installed_at: dateText(row.installed_at),
    warranty_end_date: dateText(row.warranty_end_date),
    owner_id: row.owner_id,
    owner_name: row.owner_name ?? null,
    notes: row.notes ?? '',
    version: Number(row.version),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at ?? null,
  };
}

async function readContractDetail(q: Q, ctx: Ctx, id: string): Promise<Dto> {
  const row = (await q(
    `select ${CONTRACT_COLS},
       a.name as account_name, d.name as deal_name, qt.quote_number as source_quote_number, u.name as owner_name
     from rock.contract c
     join rock.account a on a.id = c.account_id and a.tenant_id = c.tenant_id
     join rock.app_user u on u.id = c.owner_id and u.tenant_id = c.tenant_id
     left join rock.deal d on d.id = c.deal_id and d.tenant_id = c.tenant_id
     left join rock.quote qt on qt.id = c.source_quote_id and qt.tenant_id = c.tenant_id
     where c.id = $3 and c.tenant_id = $1 and c.archived_at is null
       and ${contractReadablePredicate('c', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, '契約が見つかりません。');
  const lines = (await q(
    `select ${CONTRACT_LINE_COLS} from rock.contract_line where tenant_id = $1 and contract_id = $2 order by line_no`,
    [ctx.tenantId, id],
  )).rows.map(contractLineDto);
  const assets = (await q(
    `select ${ASSET_COLS}, a.name as account_name, c2.contract_number, p.code as product_code, u.name as owner_name
     from rock.installed_asset ia
     join rock.account a on a.id = ia.account_id and a.tenant_id = ia.tenant_id
     join rock.app_user u on u.id = ia.owner_id and u.tenant_id = ia.tenant_id
     left join rock.contract c2 on c2.id = ia.contract_id and c2.tenant_id = ia.tenant_id
     left join rock.product p on p.id = ia.product_id and p.tenant_id = ia.tenant_id
     where ia.tenant_id = $1 and ia.contract_id = $3 and ia.archived_at is null
       and ${assetReadablePredicate('ia', '$1', '$2')}
     order by ia.created_at desc, ia.id desc`,
    [ctx.tenantId, ctx.userId, id],
  )).rows.map(assetDto);
  const base = contractDto(row);
  return {
    id: base.id,
    contract_number: base.contract_number,
    account_id: base.account_id,
    account_name: base.account_name,
    deal_id: base.deal_id,
    deal_name: base.deal_name,
    source_quote_id: base.source_quote_id,
    source_quote_number: base.source_quote_number,
    source_quote_revision: base.source_quote_revision,
    source_quote_hash: base.source_quote_hash,
    title: base.title,
    status: base.status,
    start_date: base.start_date,
    end_date: base.end_date,
    auto_renew: base.auto_renew,
    renewal_notice_days: base.renewal_notice_days,
    billing_cycle: base.billing_cycle,
    total_amount: base.total_amount,
    owner_id: base.owner_id,
    owner_name: base.owner_name,
    notes: base.notes,
    version: base.version,
    created_by: base.created_by,
    created_at: base.created_at,
    updated_at: base.updated_at,
    archived_at: base.archived_at,
    lines,
    assets,
  };
}

async function contractForUpdate(q: Q, ctx: Ctx, id: string): Promise<Row> {
  const row = (await q(
    `select ${CONTRACT_COLS} from rock.contract c
     where c.id = $3 and c.tenant_id = $1 and c.archived_at is null
       and ${contractWritablePredicate('c', '$1', '$2')}
     for update of c`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, '契約が見つかりません。');
  return row;
}

async function assetForUpdate(q: Q, ctx: Ctx, id: string): Promise<Row> {
  const row = (await q(
    `select ${ASSET_COLS} from rock.installed_asset ia
     where ia.id = $3 and ia.tenant_id = $1 and ia.archived_at is null
       and ${assetWritablePredicate('ia', '$1', '$2')}
     for update of ia`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, '導入資産が見つかりません。');
  return row;
}

async function readAsset(q: Q, ctx: Ctx, id: string): Promise<Dto> {
  const row = (await q(
    `select ${ASSET_COLS}, a.name as account_name, c2.contract_number, p.code as product_code, u.name as owner_name
     from rock.installed_asset ia
     join rock.account a on a.id = ia.account_id and a.tenant_id = ia.tenant_id
     join rock.app_user u on u.id = ia.owner_id and u.tenant_id = ia.tenant_id
     left join rock.contract c2 on c2.id = ia.contract_id and c2.tenant_id = ia.tenant_id
     left join rock.product p on p.id = ia.product_id and p.tenant_id = ia.tenant_id
     where ia.id = $3 and ia.tenant_id = $1 and ia.archived_at is null
       and ${assetReadablePredicate('ia', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, '導入資産が見つかりません。');
  return assetDto(row);
}

// ---- renewal alert scheduler ----

export type RenewalAlertResult = { tenants: number; transitioned: number; alertsSent: number; errors: number };

/**
 * Transitions active/pending_renewal contracts approaching expiration or past end_date,
 * logs alert keys idempotently in rock.renewal_alert_log, and creates in-app notifications.
 */
export async function processContractRenewalAlerts(
  db: Db,
  options: { today?: string; tenantId?: string } = {},
): Promise<RenewalAlertResult> {
  const today = options.today ? day(options.today, '基準日') : todayJst();
  const tenantIds = options.tenantId
    ? [options.tenantId]
    : (await db.read((q) => q('select id from rock.tenant order by id'))).rows.map((r) => String(r.id));

  let transitioned = 0;
  let alertsSent = 0;
  let errors = 0;

  for (const tenantId of tenantIds) {
    try {
      await runWithTenant(tenantId, async () => {
        const tenantCounts = await db.write(async (q) => {
          let tenantTransitioned = 0;
          let tenantAlertsSent = 0;
          const candidates = (await q(
            `select c.id, c.contract_number, c.title, c.status, c.end_date, c.renewal_notice_days, c.owner_id,
               u.active as owner_active
             from rock.contract c
             join rock.app_user u on u.id = c.owner_id and u.tenant_id = c.tenant_id
             where c.tenant_id = $1 and c.archived_at is null
               and c.status in ('active', 'pending_renewal')
               and c.end_date <= ($2::date + make_interval(days => c.renewal_notice_days))::date
             order by c.end_date asc, c.id asc
             for update of c`,
            [tenantId, today],
          )).rows;

          for (const c of candidates) {
            const endDate = dateText(c.end_date)!;
            const isExpired = endDate < today;
            const nextStatus = isExpired ? 'expired' : 'pending_renewal';
            const alertWindowDays = isExpired ? 0 : Number(c.renewal_notice_days ?? 30);

            if (c.status !== nextStatus) {
              await q(
                'update rock.contract set status = $2, version = version + 1, updated_at = now() where id = $1 and tenant_id = $3',
                [c.id, nextStatus, tenantId],
              );
              tenantTransitioned += 1;
              await q(
                `insert into rock.audit_event (tenant_id, actor_id, actor_label, action, object_type, object_id, outcome, detail)
                 values ($1, null, 'system:renewal-alerts', 'contract.status_transition', 'contract', $2, 'success', $3::jsonb)`,
                [tenantId, c.id, JSON.stringify({ from: c.status, to: nextStatus, endDate, today })],
              );
            }

            if (!c.owner_active) continue;

            const logged = await q(
              `insert into rock.renewal_alert_log (tenant_id, contract_id, alert_window_days, target_end_date, recipient_user_id)
               values ($1, $2, $3, $4::date, $5)
               on conflict (tenant_id, contract_id, target_end_date, alert_window_days, recipient_user_id) do nothing
               returning id`,
              [tenantId, c.id, alertWindowDays, endDate, c.owner_id],
            );
            if (!logged.rowCount) continue;

            const created = await createNotification(q, tenantId, {
              userId: String(c.owner_id),
              kind: 'contract_renewal',
              title: isExpired
                ? `契約期限切れ: ${c.contract_number} ${c.title}`
                : `契約更新時期の到来: ${c.contract_number} ${c.title}`,
              body: isExpired
                ? `契約終了日（${endDate}）を過ぎたため、ステータスを「期限切れ」に更新しました。契約・資産画面で確認してください。`
                : `契約終了日（${endDate}）の${alertWindowDays}日前以内になりました。更新手続きを確認してください。`,
              linkType: 'contract',
              linkId: String(c.id),
              dedupeKey: `contract_renewal:${c.id}:${endDate}:${alertWindowDays}`,
            });
            if (created) tenantAlertsSent += 1;
          }
          return { tenantTransitioned, tenantAlertsSent };
        });
        transitioned += tenantCounts.tenantTransitioned;
        alertsSent += tenantCounts.tenantAlertsSent;
      });
    } catch (e) {
      errors += 1;
      logServerError(newErrorId(), 'contract.renewal_alert', e, { tenantId });
    }
  }

  return { tenants: tenantIds.length, transitioned, alertsSent, errors };
}

// ---- contracts endpoints ----

async function listContracts(db: Db, ctx: Ctx, query: Record<string, string | undefined>): Promise<Dto[]> {
  const archived = query.archived === '1' || query.archived === 'true';
  const where = ['c.tenant_id = $1', archived ? 'c.archived_at is not null' : 'c.archived_at is null', contractReadablePredicate('c', '$1', '$2')];
  const params: unknown[] = [ctx.tenantId, ctx.userId];
  if (query.status) {
    params.push(oneOf(query.status, CONTRACT_STATUSES, '契約ステータス'));
    where.push(`c.status = $${params.length}`);
  }
  if (query.accountId) {
    if (!isUuid(query.accountId)) throw bad('取引先の指定が正しくありません。');
    params.push(query.accountId);
    where.push(`c.account_id = $${params.length}`);
  }
  if (query.expiringWithinDays !== undefined && query.expiringWithinDays !== '') {
    const days = Number(query.expiringWithinDays);
    if (!Number.isSafeInteger(days) || days < 0 || days > 365) {
      throw bad('expiringWithinDays は 0〜365 の整数で指定してください。');
    }
    const today = todayJst();
    const until = addDaysIso(today, days);
    params.push(today, until);
    where.push(`c.status in ('active', 'pending_renewal') and c.end_date >= $${params.length - 1}::date and c.end_date <= $${params.length}::date`);
  }
  return db.read(async (q) => {
    const rows = (await q(
      `select ${CONTRACT_COLS},
         a.name as account_name, d.name as deal_name, qt.quote_number as source_quote_number, u.name as owner_name
       from rock.contract c
       join rock.account a on a.id = c.account_id and a.tenant_id = c.tenant_id
       join rock.app_user u on u.id = c.owner_id and u.tenant_id = c.tenant_id
       left join rock.deal d on d.id = c.deal_id and d.tenant_id = c.tenant_id
       left join rock.quote qt on qt.id = c.source_quote_id and qt.tenant_id = c.tenant_id
       where ${where.join(' and ')}
       order by c.end_date asc, c.created_at desc, c.id desc`,
      params,
    )).rows;
    return rows.map(contractDto);
  });
}

async function createContract(db: Db, ctx: Ctx, body: unknown): Promise<Dto> {
  assertAllowed(ctx, 'Contract', 'create');
  const b = only(body, [
    'fromQuoteId', 'createAssets', 'accountId', 'dealId', 'title', 'status',
    'startDate', 'endDate', 'autoRenew', 'renewalNoticeDays', 'billingCycle', 'totalAmount', 'ownerId', 'notes',
  ]);
  const fromQuoteId = optionalUuid(b.fromQuoteId, '引用元の見積');
  const createAssets = b.createAssets === undefined ? false : bool(b.createAssets, '導入資産の自動登録');
  const startDate = day(b.startDate, '契約開始日');
  const endDate = day(b.endDate, '契約終了日');
  if (endDate < startDate) throw bad('契約終了日は契約開始日以降の日付を指定してください。');
  const autoRenew = b.autoRenew === undefined ? false : bool(b.autoRenew, '自動更新');
  const renewalNoticeDays = b.renewalNoticeDays === undefined ? 30 : integer(b.renewalNoticeDays, '更新通知日数', 1, 365);
  const status = b.status === undefined ? 'active' : oneOf(b.status, CONTRACT_STATUSES, '契約ステータス');
  const notes = text(b.notes ?? '', '備考', 4000, false);

  const requestedOwner = optionalUuid(b.ownerId, '担当者');
  if (requestedOwner && requestedOwner !== ctx.userId) {
    validatePatch(ctx, 'Contract', { id: 'new', version: 1, tenant_id: ctx.tenantId }, { owner_id: requestedOwner });
  }
  const ownerId = requestedOwner ?? ctx.userId;

  return db.write(async (q) => {
    await assertAssignable(q, ctx, ownerId);
    let accountId: string;
    let dealId: string | null = null;
    let sourceQuoteId: string | null = null;
    let sourceQuoteRevision: number | null = null;
    let sourceQuoteHash: string | null = null;
    let title: string;
    let billingCycle: BillingCycle;
    let totalAmount: number;
    const linesToInsert: Array<{
      lineNo: number; productId: string | null; description: string; quantity: number;
      unitPrice: number; netAmount: number; taxRateBp: number; billingCycle: BillingCycle;
    }> = [];

    if (fromQuoteId) {
      const qr = (await q(
        `select q.id, q.deal_id, q.quote_number, q.title, q.status, q.valid_until, q.notes, q.total,
           q.tax_rounding, q.price_book_id, q.hash_version, q.content_revision, d.account_id
         from rock.quote q
         join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
         where q.id = $3 and q.tenant_id = $1 and q.archived_at is null and d.archived_at is null
           and ${dealReadablePredicate('d', '$1', '$2')}
         for share of q`,
        [ctx.tenantId, ctx.userId, fromQuoteId],
      )).rows[0];
      if (!qr) throw new HttpError(404, '見積が見つかりません。');
      if (qr.status !== 'confirmed') throw bad('契約化できるのは確定済みの見積のみです。');

      accountId = String(qr.account_id);
      dealId = String(qr.deal_id);
      sourceQuoteId = String(qr.id);
      sourceQuoteRevision = Number(qr.content_revision);
      title = b.title === undefined || b.title === '' ? `${qr.title || qr.quote_number} 契約` : text(b.title, '契約名', 200);
      totalAmount = Number(qr.total);

      const qLines = (await q(
        `select line_no, product_id, description, quantity, base_list_unit_price, price_book_unit_price,
           list_unit_price, unit_price, discount_bp, gross_amount, discount_amount, net_amount, tax_rate_bp, cost_unit_price, billing_cycle
         from rock.quote_line where tenant_id = $1 and quote_id = $2 order by line_no`,
        [ctx.tenantId, sourceQuoteId],
      )).rows;

      for (const l of qLines) {
        linesToInsert.push({
          lineNo: Number(l.line_no),
          productId: l.product_id ? String(l.product_id) : null,
          description: String(l.description),
          quantity: Number(l.quantity),
          unitPrice: Number(l.unit_price),
          netAmount: Number(l.net_amount),
          taxRateBp: Number(l.tax_rate_bp ?? 0),
          billingCycle: (l.billing_cycle ?? 'one_time') as BillingCycle,
        });
      }

      const approvalRow = (await q(
        `select content_hash from rock.quote_approval
         where tenant_id = $1 and quote_id = $2 and status = 'approved' and content_revision = $3
         order by decided_at desc nulls last, id desc limit 1`,
        [ctx.tenantId, sourceQuoteId, sourceQuoteRevision],
      )).rows[0];
      sourceQuoteHash = approvalRow?.content_hash
        ? String(approvalRow.content_hash)
        : quoteContentHash(
          {
            quote_number: String(qr.quote_number),
            title: String(qr.title ?? ''),
            valid_until: dateText(qr.valid_until),
            notes: String(qr.notes ?? ''),
            content_revision: sourceQuoteRevision,
            tax_rounding: (qr.tax_rounding ?? 'floor') as TaxRounding,
            price_book_id: qr.price_book_id ? String(qr.price_book_id) : null,
            hash_version: Number(qr.hash_version ?? 1),
          },
          qLines.map((l) => ({
            line_no: Number(l.line_no),
            product_id: l.product_id ? String(l.product_id) : null,
            description: String(l.description),
            quantity: Number(l.quantity),
            base_list_unit_price: Number(l.base_list_unit_price ?? l.list_unit_price),
            price_book_unit_price: l.price_book_unit_price === null || l.price_book_unit_price === undefined ? null : Number(l.price_book_unit_price),
            list_unit_price: Number(l.list_unit_price),
            unit_price: Number(l.unit_price),
            discount_bp: Number(l.discount_bp),
            gross_amount: Number(l.gross_amount),
            discount_amount: Number(l.discount_amount),
            net_amount: Number(l.net_amount),
            tax_rate_bp: Number(l.tax_rate_bp ?? 0),
            cost_unit_price: Number(l.cost_unit_price ?? 0),
            billing_cycle: (l.billing_cycle ?? 'one_time') as BillingCycle,
          })),
        );

      const cycles = new Set(linesToInsert.map((l) => l.billingCycle));
      billingCycle = b.billingCycle !== undefined
        ? oneOf(b.billingCycle, BILLING_CYCLES, '課金周期')
        : (cycles.has('annual') ? 'annual' : cycles.has('monthly') ? 'monthly' : 'one_time');
    } else {
      accountId = uuid(b.accountId, '取引先');
      const acc = await q('select id from rock.account where id = $1 and tenant_id = $2 and archived_at is null', [accountId, ctx.tenantId]);
      if (!acc.rowCount) throw bad('指定された取引先が見つかりません。');
      dealId = optionalUuid(b.dealId, '商談');
      if (dealId) {
        const dRow = await q(
          `select d.id, d.account_id from rock.deal d where d.id = $3 and d.tenant_id = $1 and d.archived_at is null and ${dealWritablePredicate('d', '$1', '$2')}`,
          [ctx.tenantId, ctx.userId, dealId],
        );
        if (!dRow.rowCount) throw bad('指定された商談が見つかりません。');
        if (String(dRow.rows[0].account_id) !== accountId) throw bad('商談と取引先が一致しません。');
      }
      title = text(b.title, '契約名', 200);
      billingCycle = b.billingCycle === undefined ? 'annual' : oneOf(b.billingCycle, BILLING_CYCLES, '課金周期');
      totalAmount = b.totalAmount === undefined ? 0 : amount(b.totalAmount);
    }

    const contractNumber = genCode('CT', startDate);
    const created = (await q(
      `insert into rock.contract (
         tenant_id, contract_number, account_id, deal_id, source_quote_id, source_quote_revision, source_quote_hash,
         title, status, start_date, end_date, auto_renew, renewal_notice_days, billing_cycle, total_amount,
         owner_id, notes, created_by
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$11::date,$12,$13,$14,$15,$16,$17,$18)
       returning id`,
      [
        ctx.tenantId, contractNumber, accountId, dealId, sourceQuoteId, sourceQuoteRevision, sourceQuoteHash,
        title, status, startDate, endDate, autoRenew, renewalNoticeDays, billingCycle, totalAmount,
        ownerId, notes, ctx.userId,
      ],
    )).rows[0];
    const contractId = String(created.id);

    for (const l of linesToInsert) {
      await q(
        `insert into rock.contract_line (tenant_id, contract_id, line_no, product_id, description, quantity, unit_price, net_amount, tax_rate_bp, billing_cycle)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [ctx.tenantId, contractId, l.lineNo, l.productId, l.description, l.quantity, l.unitPrice, l.netAmount, l.taxRateBp, l.billingCycle],
      );
    }

    let createdAssets = 0;
    if (createAssets && linesToInsert.length > 0) {
      for (const l of linesToInsert) {
        if (!l.productId) continue;
        await q(
          `insert into rock.installed_asset (
             tenant_id, asset_code, account_id, contract_id, product_id, source_quote_id, source_quote_revision,
             name, quantity, status, installed_at, warranty_end_date, owner_id, created_by
           ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10::date,$11::date,$12,$13)`,
          [
            ctx.tenantId, genCode('AS', startDate), accountId, contractId, l.productId,
            sourceQuoteId, sourceQuoteRevision, l.description, l.quantity, startDate, endDate, ownerId, ctx.userId,
          ],
        );
        createdAssets += 1;
      }
    }

    await recordAudit(q, ctx, {
      action: 'contract.create', objectType: 'contract', objectId: contractId,
      detail: { contractNumber, fromQuoteId: sourceQuoteId, linesCount: linesToInsert.length, createdAssets },
    });
    return readContractDetail(q, ctx, contractId);
  });
}

async function updateContract(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version', 'title', 'status', 'startDate', 'endDate', 'autoRenew', 'renewalNoticeDays', 'billingCycle', 'ownerId', 'notes']);
  return db.write(async (q) => {
    const cur = await contractForUpdate(q, ctx, id);
    if (b.version !== Number(cur.version)) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    const raw: Record<string, unknown> = {};
    if (b.title !== undefined) raw.title = text(b.title, '契約名', 200);
    if (b.status !== undefined) raw.status = oneOf(b.status, CONTRACT_STATUSES, '契約ステータス');
    if (b.startDate !== undefined) raw.start_date = day(b.startDate, '契約開始日');
    if (b.endDate !== undefined) raw.end_date = day(b.endDate, '契約終了日');
    if (b.autoRenew !== undefined) raw.auto_renew = bool(b.autoRenew, '自動更新');
    if (b.renewalNoticeDays !== undefined) raw.renewal_notice_days = integer(b.renewalNoticeDays, '更新通知日数', 1, 365);
    if (b.billingCycle !== undefined) raw.billing_cycle = oneOf(b.billingCycle, BILLING_CYCLES, '課金周期');
    if (b.ownerId !== undefined) raw.owner_id = uuid(b.ownerId, '担当者');
    if (b.notes !== undefined) raw.notes = text(b.notes, '備考', 4000, false);

    const checked = Object.keys(raw).length > 0 ? validatePatch(ctx, 'Contract', cur, raw) : (assertAllowed(ctx, 'Contract', 'update', cur), {});
    const nextStart = checked.start_date !== undefined ? String(checked.start_date) : dateText(cur.start_date)!;
    const nextEnd = checked.end_date !== undefined ? String(checked.end_date) : dateText(cur.end_date)!;
    if (nextEnd < nextStart) throw bad('契約終了日は契約開始日以降の日付を指定してください。');
    const nextOwner = checked.owner_id !== undefined ? String(checked.owner_id) : String(cur.owner_id);
    if (nextOwner !== String(cur.owner_id)) await assertAssignable(q, ctx, nextOwner);

    await q(
      `update rock.contract set
         title = $2, status = $3, start_date = $4::date, end_date = $5::date, auto_renew = $6,
         renewal_notice_days = $7, billing_cycle = $8, owner_id = $9, notes = $10,
         version = version + 1, updated_at = now()
       where id = $1 and tenant_id = $11`,
      [
        id,
        checked.title !== undefined ? String(checked.title) : String(cur.title),
        checked.status !== undefined ? String(checked.status) : String(cur.status),
        nextStart,
        nextEnd,
        checked.auto_renew !== undefined ? Boolean(checked.auto_renew) : Boolean(cur.auto_renew),
        checked.renewal_notice_days !== undefined ? Number(checked.renewal_notice_days) : Number(cur.renewal_notice_days),
        checked.billing_cycle !== undefined ? String(checked.billing_cycle) : String(cur.billing_cycle),
        nextOwner,
        checked.notes !== undefined ? String(checked.notes) : String(cur.notes ?? ''),
        ctx.tenantId,
      ],
    );
    await recordAudit(q, ctx, { action: 'contract.update', objectType: 'contract', objectId: id, detail: { fields: Object.keys(checked) } });
    return readContractDetail(q, ctx, id);
  });
}

async function renewContract(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version', 'newStartDate', 'newEndDate', 'title', 'autoRenew', 'renewalNoticeDays', 'notes']);
  return db.write(async (q) => {
    const cur = await contractForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Contract', 'renew', cur);
    if (b.version !== Number(cur.version)) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    if (cur.status === 'cancelled' || cur.status === 'renewed') {
      throw new HttpError(409, '更新済みまたは取消済みの契約は更新できません。');
    }
    const oldEnd = dateText(cur.end_date)!;
    const newStart = b.newStartDate !== undefined && b.newStartDate !== '' ? day(b.newStartDate, '新契約開始日') : addDaysIso(oldEnd, 1);
    const newEnd = b.newEndDate !== undefined && b.newEndDate !== '' ? day(b.newEndDate, '新契約終了日') : addYearsMinusOneDayIso(newStart, 1);
    if (newEnd < newStart) throw bad('新契約終了日は新契約開始日以降の日付を指定してください。');

    const title = b.title === undefined || b.title === '' ? String(cur.title) : text(b.title, '契約名', 200);
    const autoRenew = b.autoRenew === undefined ? Boolean(cur.auto_renew) : bool(b.autoRenew, '自動更新');
    const renewalNoticeDays = b.renewalNoticeDays === undefined ? Number(cur.renewal_notice_days) : integer(b.renewalNoticeDays, '更新通知日数', 1, 365);
    const notes = b.notes === undefined ? String(cur.notes ?? '') : text(b.notes, '備考', 4000, false);

    await q(
      "update rock.contract set status = 'renewed', version = version + 1, updated_at = now() where id = $1 and tenant_id = $2",
      [id, ctx.tenantId],
    );

    const newNumber = genCode('CT', newStart);
    const inserted = (await q(
      `insert into rock.contract (
         tenant_id, contract_number, account_id, deal_id, source_quote_id, source_quote_revision, source_quote_hash,
         title, status, start_date, end_date, auto_renew, renewal_notice_days, billing_cycle, total_amount,
         owner_id, notes, created_by
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,'active',$9::date,$10::date,$11,$12,$13,$14,$15,$16,$17)
       returning id`,
      [
        ctx.tenantId, newNumber, cur.account_id, cur.deal_id ?? null, cur.source_quote_id ?? null,
        cur.source_quote_revision ?? null, cur.source_quote_hash ?? null,
        title, newStart, newEnd, autoRenew, renewalNoticeDays, cur.billing_cycle, Number(cur.total_amount),
        cur.owner_id, notes, ctx.userId,
      ],
    )).rows[0];
    const newId = String(inserted.id);

    const oldLines = (await q(
      `select ${CONTRACT_LINE_COLS} from rock.contract_line where tenant_id = $1 and contract_id = $2 order by line_no`,
      [ctx.tenantId, id],
    )).rows;
    let total = 0n;
    for (const l of oldLines) {
      total += BigInt(l.net_amount);
      await q(
        `insert into rock.contract_line (tenant_id, contract_id, line_no, product_id, description, quantity, unit_price, net_amount, tax_rate_bp, billing_cycle)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [ctx.tenantId, newId, Number(l.line_no), l.product_id ?? null, String(l.description), Number(l.quantity), Number(l.unit_price), Number(l.net_amount), Number(l.tax_rate_bp), String(l.billing_cycle)],
      );
    }
    if (total > MAX_MONEY) throw new HttpError(422, '金額の上限（1兆円）を超えています。');

    await recordAudit(q, ctx, {
      action: 'contract.renew', objectType: 'contract', objectId: id,
      detail: { renewedToContractId: newId, newContractNumber: newNumber, newStart, newEnd },
    });
    return readContractDetail(q, ctx, newId);
  });
}

async function archiveContract(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version']);
  return db.write(async (q) => {
    const cur = await contractForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Contract', 'archive', cur);
    if (b.version !== Number(cur.version)) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    await q(
      'update rock.contract set archived_at = now(), version = version + 1, updated_at = now() where id = $1 and tenant_id = $2',
      [id, ctx.tenantId],
    );
    await recordAudit(q, ctx, { action: 'contract.archive', objectType: 'contract', objectId: id, detail: {} });
    return { id, archived: true };
  });
}

// ---- installed assets endpoints ----

async function listAssets(db: Db, ctx: Ctx, query: Record<string, string | undefined>): Promise<Dto[]> {
  const archived = query.archived === '1' || query.archived === 'true';
  const where = ['ia.tenant_id = $1', archived ? 'ia.archived_at is not null' : 'ia.archived_at is null', assetReadablePredicate('ia', '$1', '$2')];
  const params: unknown[] = [ctx.tenantId, ctx.userId];
  if (query.status) {
    params.push(oneOf(query.status, ASSET_STATUSES, '導入資産ステータス'));
    where.push(`ia.status = $${params.length}`);
  }
  if (query.accountId) {
    if (!isUuid(query.accountId)) throw bad('取引先の指定が正しくありません。');
    params.push(query.accountId);
    where.push(`ia.account_id = $${params.length}`);
  }
  if (query.contractId) {
    if (!isUuid(query.contractId)) throw bad('契約の指定が正しくありません。');
    params.push(query.contractId);
    where.push(`ia.contract_id = $${params.length}`);
  }
  return db.read(async (q) => {
    const rows = (await q(
      `select ${ASSET_COLS}, a.name as account_name, c2.contract_number, p.code as product_code, u.name as owner_name
       from rock.installed_asset ia
       join rock.account a on a.id = ia.account_id and a.tenant_id = ia.tenant_id
       join rock.app_user u on u.id = ia.owner_id and u.tenant_id = ia.tenant_id
       left join rock.contract c2 on c2.id = ia.contract_id and c2.tenant_id = ia.tenant_id
       left join rock.product p on p.id = ia.product_id and p.tenant_id = ia.tenant_id
       where ${where.join(' and ')}
       order by ia.created_at desc, ia.id desc`,
      params,
    )).rows;
    return rows.map(assetDto);
  });
}

async function createAsset(db: Db, ctx: Ctx, body: unknown): Promise<Dto> {
  assertAllowed(ctx, 'InstalledAsset', 'create');
  const b = only(body, ['accountId', 'contractId', 'productId', 'name', 'serialNumber', 'quantity', 'status', 'installedAt', 'warrantyEndDate', 'ownerId', 'notes']);
  const accountId = uuid(b.accountId, '取引先');
  const contractId = optionalUuid(b.contractId, '契約');
  const productId = optionalUuid(b.productId, '製品');
  const name = text(b.name, '導入資産名', 200);
  const serialNumber = text(b.serialNumber ?? '', 'シリアル番号', 120, false);
  const quantity = b.quantity === undefined ? 1 : integer(b.quantity, '数量', 1, 1_000_000);
  const status = b.status === undefined ? 'active' : oneOf(b.status, ASSET_STATUSES, '導入資産ステータス');
  const installedAt = optionalDay(b.installedAt, '導入日');
  const warrantyEndDate = optionalDay(b.warrantyEndDate, '保守期限日');
  const notes = text(b.notes ?? '', '備考', 4000, false);

  const requestedOwner = optionalUuid(b.ownerId, '担当者');
  if (requestedOwner && requestedOwner !== ctx.userId) {
    validatePatch(ctx, 'InstalledAsset', { id: 'new', version: 1, tenant_id: ctx.tenantId }, { owner_id: requestedOwner });
  }
  const ownerId = requestedOwner ?? ctx.userId;

  return db.write(async (q) => {
    await assertAssignable(q, ctx, ownerId);
    const acc = await q('select id from rock.account where id = $1 and tenant_id = $2 and archived_at is null', [accountId, ctx.tenantId]);
    if (!acc.rowCount) throw bad('指定された取引先が見つかりません。');
    if (contractId) {
      const cRow = await q(
        `select c.id, c.account_id from rock.contract c where c.id = $3 and c.tenant_id = $1 and c.archived_at is null and ${contractWritablePredicate('c', '$1', '$2')}`,
        [ctx.tenantId, ctx.userId, contractId],
      );
      if (!cRow.rowCount) throw bad('指定された契約が見つかりません。');
      if (String(cRow.rows[0].account_id) !== accountId) throw bad('契約と取引先が一致しません。');
    }
    if (productId) {
      const pRow = await q('select id from rock.product where id = $1 and tenant_id = $2', [productId, ctx.tenantId]);
      if (!pRow.rowCount) throw bad('指定された製品が見つかりません。');
    }
    const assetCode = genCode('AS', installedAt ?? todayJst());
    const inserted = (await q(
      `insert into rock.installed_asset (
         tenant_id, asset_code, account_id, contract_id, product_id, name, serial_number, quantity,
         status, installed_at, warranty_end_date, owner_id, notes, created_by
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$11::date,$12,$13,$14)
       returning id`,
      [ctx.tenantId, assetCode, accountId, contractId, productId, name, serialNumber, quantity, status, installedAt, warrantyEndDate, ownerId, notes, ctx.userId],
    )).rows[0];
    const assetId = String(inserted.id);
    await recordAudit(q, ctx, { action: 'installed_asset.create', objectType: 'installed_asset', objectId: assetId, detail: { assetCode } });
    return readAsset(q, ctx, assetId);
  });
}

async function updateAsset(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version', 'contractId', 'name', 'serialNumber', 'quantity', 'status', 'installedAt', 'warrantyEndDate', 'ownerId', 'notes']);
  return db.write(async (q) => {
    const cur = await assetForUpdate(q, ctx, id);
    if (b.version !== Number(cur.version)) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    const raw: Record<string, unknown> = {};
    if (b.contractId !== undefined) raw.contract_id = optionalUuid(b.contractId, '契約') ?? '';
    if (b.name !== undefined) raw.name = text(b.name, '導入資産名', 200);
    if (b.serialNumber !== undefined) raw.serial_number = text(b.serialNumber, 'シリアル番号', 120, false);
    if (b.quantity !== undefined) raw.quantity = integer(b.quantity, '数量', 1, 1_000_000);
    if (b.status !== undefined) raw.status = oneOf(b.status, ASSET_STATUSES, '導入資産ステータス');
    if (b.installedAt !== undefined) raw.installed_at = optionalDay(b.installedAt, '導入日') ?? '';
    if (b.warrantyEndDate !== undefined) raw.warranty_end_date = optionalDay(b.warrantyEndDate, '保守期限日') ?? '';
    if (b.ownerId !== undefined) raw.owner_id = uuid(b.ownerId, '担当者');
    if (b.notes !== undefined) raw.notes = text(b.notes, '備考', 4000, false);

    const checked = Object.keys(raw).length > 0 ? validatePatch(ctx, 'InstalledAsset', cur, raw) : (assertAllowed(ctx, 'InstalledAsset', 'update', cur), {});
    const nextContractId = checked.contract_id !== undefined ? (String(checked.contract_id) === '' ? null : String(checked.contract_id)) : (cur.contract_id ? String(cur.contract_id) : null);
    if (nextContractId && nextContractId !== (cur.contract_id ? String(cur.contract_id) : null)) {
      const cRow = await q(
        `select c.id, c.account_id from rock.contract c where c.id = $3 and c.tenant_id = $1 and c.archived_at is null and ${contractWritablePredicate('c', '$1', '$2')}`,
        [ctx.tenantId, ctx.userId, nextContractId],
      );
      if (!cRow.rowCount) throw bad('指定された契約が見つかりません。');
      if (String(cRow.rows[0].account_id) !== String(cur.account_id)) throw bad('契約と取引先が一致しません。');
    }
    const nextOwner = checked.owner_id !== undefined ? String(checked.owner_id) : String(cur.owner_id);
    if (nextOwner !== String(cur.owner_id)) await assertAssignable(q, ctx, nextOwner);
    const nextInstalled = checked.installed_at !== undefined ? (String(checked.installed_at) === '' ? null : String(checked.installed_at)) : dateText(cur.installed_at);
    const nextWarranty = checked.warranty_end_date !== undefined ? (String(checked.warranty_end_date) === '' ? null : String(checked.warranty_end_date)) : dateText(cur.warranty_end_date);

    await q(
      `update rock.installed_asset set
         contract_id = $2, name = $3, serial_number = $4, quantity = $5, status = $6,
         installed_at = $7::date, warranty_end_date = $8::date, owner_id = $9, notes = $10,
         version = version + 1, updated_at = now()
       where id = $1 and tenant_id = $11`,
      [
        id,
        nextContractId,
        checked.name !== undefined ? String(checked.name) : String(cur.name),
        checked.serial_number !== undefined ? String(checked.serial_number) : String(cur.serial_number ?? ''),
        checked.quantity !== undefined ? Number(checked.quantity) : Number(cur.quantity),
        checked.status !== undefined ? String(checked.status) : String(cur.status),
        nextInstalled,
        nextWarranty,
        nextOwner,
        checked.notes !== undefined ? String(checked.notes) : String(cur.notes ?? ''),
        ctx.tenantId,
      ],
    );
    await recordAudit(q, ctx, { action: 'installed_asset.update', objectType: 'installed_asset', objectId: id, detail: { fields: Object.keys(checked) } });
    return readAsset(q, ctx, id);
  });
}

async function archiveAsset(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version']);
  return db.write(async (q) => {
    const cur = await assetForUpdate(q, ctx, id);
    assertAllowed(ctx, 'InstalledAsset', 'archive', cur);
    if (b.version !== Number(cur.version)) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    await q(
      'update rock.installed_asset set archived_at = now(), version = version + 1, updated_at = now() where id = $1 and tenant_id = $2',
      [id, ctx.tenantId],
    );
    await recordAudit(q, ctx, { action: 'installed_asset.archive', objectType: 'installed_asset', objectId: id, detail: {} });
    return { id, archived: true };
  });
}

export function mountContracts(app: Hono<AppEnv>, db: Db): void {
  app.post('/contracts/renewal-alerts/run', async (c) => {
    const ctx = c.var.ctx;
    if (!ctx.isAdmin) {
      await throwDenied(
        db,
        ctx,
        { action: 'contract.renewal_alerts_run', objectType: 'contract', detail: { reason: 'NOT_ADMIN' } },
        new HttpError(403, '更新アラートの手動実行は管理者の権限が必要です。', 'NOT_ADMIN'),
      );
    }
    const body = await readJson(c).catch(() => ({}));
    const b = only(body ?? {}, ['today']);
    const today = b.today === undefined || b.today === '' ? undefined : day(b.today, '基準日');
    const summary = await processContractRenewalAlerts(db, { tenantId: ctx.tenantId, today });
    return c.json({
      tenants: summary.tenants,
      transitioned: summary.transitioned,
      alertsSent: summary.alertsSent,
      errors: summary.errors,
    });
  });

  app.get('/contracts', async (c) => c.json(await listContracts(db, c.var.ctx, c.req.query())));
  app.post('/contracts', async (c) => c.json(await createContract(db, c.var.ctx, await readJson(c)), 201));
  app.get('/contracts/:id', async (c) => {
    const id = requireId(c.req.param('id'), '契約が見つかりません。');
    const ctx = c.var.ctx;
    return c.json(await db.read((q) => readContractDetail(q, ctx, id)));
  });
  app.patch('/contracts/:id', async (c) => c.json(await updateContract(db, c.var.ctx, requireId(c.req.param('id'), '契約が見つかりません。'), await readJson(c))));
  app.post('/contracts/:id/renew', async (c) => c.json(await renewContract(db, c.var.ctx, requireId(c.req.param('id'), '契約が見つかりません。'), await readJson(c)), 201));
  app.post('/contracts/:id/archive', async (c) => c.json(await archiveContract(db, c.var.ctx, requireId(c.req.param('id'), '契約が見つかりません。'), await readJson(c))));

  app.get('/assets', async (c) => c.json(await listAssets(db, c.var.ctx, c.req.query())));
  app.post('/assets', async (c) => c.json(await createAsset(db, c.var.ctx, await readJson(c)), 201));
  app.get('/assets/:id', async (c) => {
    const id = requireId(c.req.param('id'), '導入資産が見つかりません。');
    const ctx = c.var.ctx;
    return c.json(await db.read((q) => readAsset(q, ctx, id)));
  });
  app.patch('/assets/:id', async (c) => c.json(await updateAsset(db, c.var.ctx, requireId(c.req.param('id'), '導入資産が見つかりません。'), await readJson(c))));
  app.post('/assets/:id/archive', async (c) => c.json(await archiveAsset(db, c.var.ctx, requireId(c.req.param('id'), '導入資産が見つかりません。'), await readJson(c))));
}
