import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { HttpError, ownerVisiblePredicate, visibleUserIds, type Ctx } from '../access.ts';
import { emitEvent, emitEventsBatch, extractRequestTargetIds, recordAudit, recordDenied } from '../audit.ts';
import { assertAllowed, check, type AccessType } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { runWriteWithLockConflict } from '../lock-conflict.ts';
import { EMAIL_RE, only, uuid, validateCorporateNumber } from '../validation.ts';
import { CsvFormatError, parseCsvRecords } from './admin.ts';
import { moveAccountLookups } from './custom-objects.ts';
import { assertAccountContactHierarchyValid, assertHierarchyShape, lockAccountHierarchy, lockContactHierarchy } from './relations.ts';

// CSV migration for accounts, contacts and deals, plus duplicate detection and safe merge.
// Only admins/managers may import or merge; managers are limited to their visible team for contacts/leads and owner assignment.

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 2500;
const INSERT_BATCH_SIZE = 500;
const MAX_RETURNED_ERRORS = 200;
const MAX_PRIOR_KEYS = 60_000;
const HASH_KEY_RE = /^[0-9a-f]{24}$/;
const hashImportKey = (raw: string): string => createHash('sha256').update(raw).digest('hex').slice(0, 24);
const OPEN_STAGES = ['contact', 'discovery', 'proposal', 'negotiation'];
const STAGE_MAP: Record<string, string> = { contact: 'contact', discovery: 'discovery', proposal: 'proposal', negotiation: 'negotiation', won: 'won', lost: 'lost', '初回接触': 'contact', 'ヒアリング': 'discovery', '提案': 'proposal', '交渉': 'negotiation', '受注': 'won', '失注': 'lost' };

type ColumnDef = { key: string; label: string; aliases?: string[] };
type Parsed = { columns: ColumnDef[]; rows: { row: number; fields: string[] }[] };
type RowError = { row: number; message: string };
type ImportResult = { dryRun: boolean; total: number; imported: number; skipped: number; errors: RowError[]; errorsTruncated?: number; acceptedKeys?: string[] };
type Context = { usersByEmail: Map<string, string>; visibleUsers: Set<string>; accounts: { id: string; name: string }[]; existing: Set<string> };

class RowErrorException extends Error {}
const fail = (message: string): never => { throw new RowErrorException(message); };

function requireDataRole(ctx: Ctx): void {
  const roles = ctx.roles ?? [];
  if (!roles.includes('manager') && !roles.includes('admin')) throw new HttpError(403, 'この操作を行う権限がありません。', 'NO_GRANT');
}

function parseImportCsv(csvRaw: string, defs: ColumnDef[]): Parsed {
  let csv = csvRaw;
  if (csv.charCodeAt(0) === 0xFEFF) csv = csv.slice(1);
  if (Buffer.byteLength(csv, 'utf8') > MAX_BYTES) throw new HttpError(413, 'CSVが大きすぎます。2MB以内にしてください。');
  if (!csv.trim()) throw new HttpError(422, 'CSVデータを入力してください。');
  let records: { line: number; fields: string[] }[];
  try { records = parseCsvRecords(csv); } catch (e) {
    if (e instanceof CsvFormatError) throw new HttpError(422, 'CSVの形式が正しくありません。');
    throw e;
  }
  const nonEmpty = records.filter((r) => !(r.fields.length === 1 && r.fields[0].trim() === ''));
  if (!nonEmpty.length) throw new HttpError(422, 'CSVのヘッダー行がありません。');
  const norm = (s: string) => s.normalize('NFKC').trim().toLowerCase();
  const lookup = new Map<string, ColumnDef>();
  for (const d of defs) { lookup.set(norm(d.key), d); lookup.set(norm(d.label), d); for (const a of d.aliases ?? []) lookup.set(norm(a), d); }
  const columns: ColumnDef[] = [];
  const seen = new Set<string>();
  const header = nonEmpty[0].fields;
  for (let i = 0; i < header.length; i++) {
    const def = lookup.get(norm(header[i]));
    if (!def) throw new HttpError(422, 'CSVのヘッダーに使用できない項目が含まれています。');
    if (seen.has(def.key)) throw new HttpError(422, 'CSVのヘッダーが重複しています。');
    seen.add(def.key); columns.push(def);
  }
  const rows = nonEmpty.slice(1).map((r, i) => ({ row: i + 2, fields: r.fields }));
  if (rows.length > MAX_ROWS) throw new HttpError(422, 'CSVのデータ行は2,500行までです。');
  return { columns, rows };
}

const isRealDate = (s: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (y < 1900 || y > 2100 || mo < 1 || mo > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
};

const normText = (s: string) => s.normalize('NFKC').trim().toLowerCase();

async function loadContext(q: Q, ctx: Ctx): Promise<Context> {
  const users = (await q('select id, lower(email) as email from rock.app_user where tenant_id = $1 and active', [ctx.tenantId])).rows;
  const visible = [...await visibleUserIds(q, ctx.tenantId, ctx.userId)].map((user_id) => ({ user_id }));
  const accounts = (await q('select id, name from rock.account where tenant_id = $1 and archived_at is null', [ctx.tenantId])).rows;
  return {
    usersByEmail: new Map(users.map((u) => [String(u.email), String(u.id)])),
    visibleUsers: new Set(visible.map((r) => String(r.user_id))),
    accounts: accounts.map((a) => ({ id: String(a.id), name: String(a.name) })),
    existing: new Set(),
  };
}

function resolveOwner(raw: string, ctx: Ctx, env: Context): string {
  const value = raw.trim().toLowerCase();
  if (!value) return ctx.userId;
  if (!EMAIL_RE.test(value)) fail('担当者メールの形式が正しくありません。');
  const id = env.usersByEmail.get(value);
  if (!id || !env.visibleUsers.has(id)) fail('担当者「' + raw.trim() + '」は見つからないか、割り当てられません。');
  return id!;
}

function resolveAccount(fields: Record<string, string>, env: Context): string {
  const idRaw = (fields.accountId ?? '').trim().toLowerCase();
  if (idRaw) {
    const a = env.accounts.find((x) => x.id === idRaw);
    if (!a) fail('指定された取引先が見つかりません。');
    return a!.id;
  }
  const nameRaw = (fields.accountName ?? '').trim();
  if (!nameRaw) fail('取引先名または取引先IDを入力してください。');
  const matches = env.accounts.filter((a) => normText(a.name) === normText(nameRaw));
  if (matches.length === 0) fail('取引先「' + nameRaw + '」が見つかりません。先に取引先を取り込んでください。');
  if (matches.length > 1) fail('同名の取引先「' + nameRaw + '」が複数あります。accountIdを指定してください。');
  return matches[0].id;
}

function fieldMap(fields: string[], columns: ColumnDef[]): Record<string, string> {
  const out: Record<string, string> = {};
  columns.forEach((c, i) => { out[c.key] = fields[i] ?? ''; });
  return out;
}
function checkRecord(fields: string[], columns: ColumnDef[]): void {
  if (fields.length !== columns.length) fail('列数がヘッダーと一致しません（' + fields.length + '列ありますが、ヘッダーは' + columns.length + '列です）。');
  if (fields.some((f) => f.includes('\u0000'))) fail('使用できない文字が含まれています。');
}

// ---- accounts
const ACCOUNT_COLS: ColumnDef[] = [
  { key: 'name', label: '取引先名' }, { key: 'industry', label: '業種' }, { key: 'website', label: 'Webサイト', aliases: ['websiteUrl'] },
  { key: 'phone', label: '電話番号' }, { key: 'address', label: '所在地' }, { key: 'description', label: '説明' },
  { key: 'accountCode', label: '顧客コード', aliases: ['account_code'] },
  { key: 'corporateNumber', label: '法人番号', aliases: ['corporate_number'] },
  { key: 'customerType', label: '顧客区分', aliases: ['customer_type'] },
  { key: 'accountStatus', label: '取引ステータス', aliases: ['account_status'] },
  { key: 'billingAddress', label: '請求先住所', aliases: ['billing_address'] },
  { key: 'paymentTerms', label: '支払条件', aliases: ['payment_terms'] },
  { key: 'ownerEmail', label: '担当者メール' },
];
const CUSTOMER_TYPE_MAP: Record<string, string> = {
  prospect: 'prospect', '見込み': 'prospect', customer: 'customer', '既存顧客': 'customer', '顧客': 'customer',
  partner: 'partner', 'パートナー': 'partner', vendor: 'vendor', '仕入先': 'vendor', other: 'other', 'その他': 'other',
};
const ACCOUNT_STATUS_MAP: Record<string, string> = {
  active: 'active', '有効': 'active', '取引中': 'active', inactive: 'inactive', '非稼働': 'inactive', '停止': 'inactive', suspended: 'suspended', '休止': 'suspended', '取引停止': 'suspended',
};
type AccountValue = {
  name: string; industry: string; website: string; phone: string; address: string; description: string;
  accountCode: string; corporateNumber: string; customerType: string; accountStatus: string; billingAddress: string; paymentTerms: string;
  ownerId: string;
};
function validateAccount(fields: string[], columns: ColumnDef[], ctx: Ctx, env: Context): AccountValue {
  checkRecord(fields, columns);
  const f = fieldMap(fields, columns); const name = (f.name ?? '').trim();
  if (!name) fail('取引先名を入力してください。');
  if (name.length > 100) fail('取引先名は100文字までです。');
  const lim = (key: string, label: string, max: number) => { const v = (f[key] ?? '').trim(); if (v.length > max) fail(label + 'は' + max + '文字までです。'); return v; };
  let corporateNumber = '';
  try { corporateNumber = validateCorporateNumber(f.corporateNumber ?? ''); } catch (e) { fail((e as Error).message); }
  const ctRaw = normText(f.customerType ?? '');
  const customerType = ctRaw ? (CUSTOMER_TYPE_MAP[ctRaw] ?? fail('顧客区分が正しくありません（prospect/customer/partner/vendor/other）。')) : 'prospect';
  const stRaw = normText(f.accountStatus ?? '');
  const accountStatus = stRaw ? (ACCOUNT_STATUS_MAP[stRaw] ?? fail('取引ステータスが正しくありません（active/inactive/suspended）。')) : 'active';
  return {
    name,
    industry: lim('industry', '業種', 40),
    website: lim('website', 'Webサイト', 300),
    phone: lim('phone', '電話番号', 40),
    address: lim('address', '所在地', 300),
    description: lim('description', '説明', 4000),
    accountCode: lim('accountCode', '顧客コード', 40),
    corporateNumber,
    customerType,
    accountStatus,
    billingAddress: lim('billingAddress', '請求先住所', 300),
    paymentTerms: lim('paymentTerms', '支払条件', 120),
    ownerId: resolveOwner(f.ownerEmail ?? '', ctx, env),
  };
}

// ---- products
const PRODUCT_COLS: ColumnDef[] = [
  { key: 'code', label: '商品コード' },
  { key: 'name', label: '商品名' },
  { key: 'category', label: 'カテゴリ' },
  { key: 'unit', label: '単位' },
  { key: 'unitPrice', label: '定価', aliases: ['unit_price'] },
  { key: 'minUnitPrice', label: '最低単価', aliases: ['min_unit_price'] },
  { key: 'defaultTaxRate', label: '既定税率', aliases: ['default_tax_rate', '税率'] },
  { key: 'description', label: '説明' },
  { key: 'active', label: '有効' },
];
type ProductValue = { code: string; name: string; category: string; unit: string; unitPrice: number; minUnitPrice: number | null; defaultTaxRateBp: number; description: string; active: boolean };
function validateProduct(fields: string[], columns: ColumnDef[]): ProductValue {
  checkRecord(fields, columns);
  const f = fieldMap(fields, columns);
  const code = (f.code ?? '').trim();
  if (!code) fail('商品コードを入力してください。');
  if (code.length > 40) fail('商品コードは40文字までです。');
  const name = (f.name ?? '').trim();
  if (!name) fail('商品名を入力してください。');
  if (name.length > 120) fail('商品名は120文字までです。');
  const lim = (key: string, label: string, max: number) => { const v = (f[key] ?? '').trim(); if (v.length > max) fail(label + 'は' + max + '文字までです。'); return v; };
  const priceRaw = (f.unitPrice ?? '').trim().replaceAll(',', '');
  if (!/^\d+$/.test(priceRaw)) fail('定価は0以上の整数で入力してください。');
  const unitPrice = Number(priceRaw);
  if (!Number.isSafeInteger(unitPrice) || unitPrice < 0 || unitPrice > 1e12) fail('定価は0〜1兆円の整数で入力してください。');
  const minRaw = (f.minUnitPrice ?? '').trim().replaceAll(',', '');
  let minUnitPrice: number | null = null;
  if (minRaw !== '') {
    if (!/^\d+$/.test(minRaw)) fail('最低単価は0以上の整数で入力してください。');
    const parsed = Number(minRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 1e12) fail('最低単価は0〜1兆円の整数で入力してください。');
    minUnitPrice = parsed;
  }
  const taxRaw = (f.defaultTaxRate ?? '').trim().replace('%', '');
  let defaultTaxRateBp = 0;
  if (taxRaw !== '') {
    if (!['0', '8', '10'].includes(taxRaw)) fail('既定税率は 0 / 8 / 10 のいずれかで指定してください。');
    defaultTaxRateBp = Number(taxRaw) * 100;
  }
  const activeRaw = (f.active ?? '').trim();
  const active = activeRaw === '' ? true : parseBool(activeRaw, '有効');
  return {
    code, name,
    category: lim('category', 'カテゴリ', 40),
    unit: lim('unit', '単位', 20) || '式',
    unitPrice,
    minUnitPrice,
    defaultTaxRateBp,
    description: lim('description', '説明', 1000),
    active,
  };
}

// ---- contacts
const CONTACT_COLS: ColumnDef[] = [
  { key: 'accountName', label: '取引先名' }, { key: 'accountId', label: '取引先ID' }, { key: 'name', label: '氏名' }, { key: 'title', label: '役職' }, { key: 'department', label: '部署' },
  { key: 'email', label: 'メールアドレス' }, { key: 'phone', label: '電話番号' }, { key: 'mobile', label: '携帯電話' }, { key: 'isPrimary', label: '主担当' }, { key: 'ownerEmail', label: '担当者メール' },
];
type ContactValue = { accountId: string; name: string; title: string; department: string; email: string | null; phone: string; mobile: string; isPrimary: boolean; ownerId: string };
function parseBool(raw: string, label: string): boolean {
  const v = raw.trim().toLowerCase();
  if (['', 'false', '0', 'no', 'いいえ'].includes(v)) return false;
  if (['true', '1', 'yes', 'はい'].includes(v)) return true;
  return fail(label + 'は true か false で入力してください。');
}
function validateContact(fields: string[], columns: ColumnDef[], ctx: Ctx, env: Context): ContactValue {
  checkRecord(fields, columns);
  const f = fieldMap(fields, columns); const name = (f.name ?? '').trim();
  if (!name) fail('氏名を入力してください。');
  if (name.length > 100) fail('氏名は100文字までです。');
  const lim = (key: string, label: string, max: number) => { const v = (f[key] ?? '').trim(); if (v.length > max) fail(label + 'は' + max + '文字までです。'); return v; };
  const emailRaw = (f.email ?? '').trim().toLowerCase();
  if (emailRaw.length > 254) fail('メールアドレスは254文字までです。');
  if (emailRaw && !EMAIL_RE.test(emailRaw)) fail('メールアドレスの形式が正しくありません。');
  const accountId = resolveAccount({ accountId: f.accountId ?? '', accountName: f.accountName ?? '' }, env);
  return { accountId, name, title: lim('title', '役職', 60), department: lim('department', '部署', 60), email: emailRaw || null, phone: lim('phone', '電話番号', 40), mobile: lim('mobile', '携帯電話', 40), isPrimary: parseBool(f.isPrimary ?? '', '主担当'), ownerId: resolveOwner(f.ownerEmail ?? '', ctx, env) };
}

// ---- deals
const DEAL_COLS: ColumnDef[] = [
  { key: 'name', label: '商談名' }, { key: 'accountName', label: '取引先名' }, { key: 'accountId', label: '取引先ID' }, { key: 'stage', label: 'ステージ' },
  { key: 'amount', label: '金額' }, { key: 'closeDate', label: '完了予定日' }, { key: 'nextStep', label: '次の一手' }, { key: 'nextStepDueDate', label: '次の一手の期限' },
  { key: 'lostReason', label: '失注理由' }, { key: 'ownerEmail', label: '担当者メール' },
];
type DealValue = { name: string; accountId: string; stage: string; amount: number; closeDate: string; nextStep: string; nextStepDueDate: string | null; lostReason: string; ownerId: string };
function validateDeal(fields: string[], columns: ColumnDef[], ctx: Ctx, env: Context): DealValue {
  checkRecord(fields, columns);
  const f = fieldMap(fields, columns); const name = (f.name ?? '').trim();
  if (!name) fail('商談名を入力してください。');
  if (name.length > 100) fail('商談名は100文字までです。');
  const accountId = resolveAccount({ accountId: f.accountId ?? '', accountName: f.accountName ?? '' }, env);
  const stageRaw = (f.stage ?? '').trim();
  const stage = stageRaw ? STAGE_MAP[stageRaw.toLowerCase()] ?? STAGE_MAP[stageRaw] : 'contact';
  if (!stage) fail('ステージが正しくありません（contact / discovery / proposal / negotiation / won / lost または日本語名）。');
  const amountRaw = (f.amount ?? '').replace(/[,，\s¥￥円]/g, '');
  if (amountRaw === '') fail('金額を入力してください。');
  if (!/^\d+$/.test(amountRaw)) fail('金額は0以上の整数（円）で入力してください。');
  const amount = Number(amountRaw);
  if (!Number.isSafeInteger(amount) || amount > 1_000_000_000_000) fail('金額は 0〜1,000,000,000,000 の整数で入力してください。');
  const closeDate = (f.closeDate ?? '').trim();
  if (!isRealDate(closeDate)) fail('完了予定日は YYYY-MM-DD の実在する日付で入力してください。');
  const dueRaw = (f.nextStepDueDate ?? '').trim();
  if (dueRaw && !isRealDate(dueRaw)) fail('次の一手の期限は YYYY-MM-DD の実在する日付で入力してください。');
  const nextStep = (f.nextStep ?? '').trim(); if (nextStep.length > 500) fail('次の一手は500文字までです。');
  const lostReason = (f.lostReason ?? '').trim(); if (lostReason.length > 500) fail('失注理由は500文字までです。');
  if (stage === 'lost' && !lostReason) fail('失注のときは失注理由を入力してください。');
  return { name, accountId, stage: stage!, amount, closeDate, nextStep, nextStepDueDate: dueRaw || null, lostReason, ownerId: resolveOwner(f.ownerEmail ?? '', ctx, env) };
}

type Importer = {
  resource: 'accounts' | 'contacts' | 'deals' | 'products'; objectType: 'account' | 'contact' | 'deal' | 'product'; columns: ColumnDef[]; auditAction: string;
  adminOnly?: boolean;
  loadExisting: (q: Q, ctx: Ctx) => Promise<string[]>;
  validate: (fields: string[], cols: ColumnDef[], ctx: Ctx, env: Context) => { key: string; extraKeys?: string[]; value: any };
  insertBatch: (q: Q, ctx: Ctx, values: any[]) => Promise<void>;
};

const IMPORTERS: Record<string, Importer> = {
  accounts: {
    resource: 'accounts', objectType: 'account', columns: ACCOUNT_COLS, auditAction: 'account.import',
    loadExisting: async (q, ctx) => {
      const rows = (await q('select name, account_code, corporate_number from rock.account where tenant_id = $1 and archived_at is null', [ctx.tenantId])).rows;
      const keys: string[] = [];
      for (const r of rows) {
        keys.push('name:' + normText(String(r.name)));
        if (r.account_code) keys.push('code:' + normText(String(r.account_code)));
        if (r.corporate_number) keys.push('corp:' + String(r.corporate_number));
      }
      return keys;
    },
    validate: (fields, cols, ctx, env) => {
      const v = validateAccount(fields, cols, ctx, env);
      const extraKeys: string[] = [];
      if (v.accountCode) extraKeys.push('code:' + normText(v.accountCode));
      if (v.corporateNumber) extraKeys.push('corp:' + v.corporateNumber);
      return { key: 'name:' + normText(v.name), extraKeys, value: v };
    },
    insertBatch: async (q, ctx, values: AccountValue[]) => {
      if (values.length === 0) return;
      const res = await q(
        `insert into rock.account (tenant_id, owner_id, name, industry, website, phone, address, description,
           account_code, corporate_number, customer_type, account_status, billing_address, payment_terms)
         select $1::uuid, u.owner_id, u.name, u.industry, u.website, u.phone, u.address, u.description,
           u.account_code, u.corporate_number, u.customer_type, u.account_status, u.billing_address, u.payment_terms
         from unnest(
           $2::uuid[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[],
           $9::text[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[]
         ) as u(owner_id, name, industry, website, phone, address, description,
                account_code, corporate_number, customer_type, account_status, billing_address, payment_terms)
         returning id, owner_id`,
        [
          ctx.tenantId,
          values.map((v) => v.ownerId),
          values.map((v) => v.name),
          values.map((v) => v.industry),
          values.map((v) => v.website),
          values.map((v) => v.phone),
          values.map((v) => v.address),
          values.map((v) => v.description),
          values.map((v) => v.accountCode),
          values.map((v) => v.corporateNumber),
          values.map((v) => v.customerType),
          values.map((v) => v.accountStatus),
          values.map((v) => v.billingAddress),
          values.map((v) => v.paymentTerms),
        ],
      );
      await emitEventsBatch(q, ctx, res.rows.map((row) => ({
        type: 'account.created',
        aggregateType: 'account',
        aggregateId: String(row.id),
        payload: { source: 'import', ownerId: row.owner_id },
      })));
    },
  },
  products: {
    resource: 'products', objectType: 'product', columns: PRODUCT_COLS, auditAction: 'product.import', adminOnly: true,
    loadExisting: async (q, ctx) => (await q('select code from rock.product where tenant_id = $1', [ctx.tenantId])).rows.map((r) => 'code:' + normText(String(r.code))),
    validate: (fields, cols) => { const v = validateProduct(fields, cols); return { key: 'code:' + normText(v.code), value: v }; },
    insertBatch: async (q, ctx, values: ProductValue[]) => {
      if (values.length === 0) return;
      await q(
        `insert into rock.product (tenant_id, code, name, category, unit, unit_price, min_unit_price, default_tax_rate_bp, description, active)
         select $1::uuid, u.code, u.name, u.category, u.unit, u.unit_price, u.min_unit_price, u.default_tax_rate_bp, u.description, u.active
         from unnest(
           $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::bigint[], $8::int[], $9::text[], $10::boolean[]
         ) as u(code, name, category, unit, unit_price, min_unit_price, default_tax_rate_bp, description, active)
         on conflict (tenant_id, code) do nothing`,
        [
          ctx.tenantId,
          values.map((v) => v.code),
          values.map((v) => v.name),
          values.map((v) => v.category),
          values.map((v) => v.unit),
          values.map((v) => String(v.unitPrice)),
          values.map((v) => (v.minUnitPrice === null ? null : String(v.minUnitPrice))),
          values.map((v) => v.defaultTaxRateBp),
          values.map((v) => v.description),
          values.map((v) => v.active),
        ],
      );
    },
  },
  contacts: {
    resource: 'contacts', objectType: 'contact', columns: CONTACT_COLS, auditAction: 'contact.import',
    loadExisting: async (q, ctx) => (await q('select account_id::text as account_id, lower(email) as email, name from rock.contact where tenant_id = $1 and archived_at is null', [ctx.tenantId])).rows.map((r) => r.account_id + '\u0000' + (r.email ? 'email:' + r.email : 'name:' + normText(String(r.name)))),
    validate: (fields, cols, ctx, env) => { const v = validateContact(fields, cols, ctx, env); return { key: v.accountId + '\u0000' + (v.email ? 'email:' + v.email : 'name:' + normText(v.name)), value: v }; },
    insertBatch: async (q, ctx, values: ContactValue[]) => {
      if (values.length === 0) return;
      const res = await q(
        `insert into rock.contact (tenant_id, account_id, owner_id, name, title, department, email, phone, mobile, is_primary)
         select $1::uuid, u.account_id, u.owner_id, u.name, u.title, u.department, u.email, u.phone, u.mobile, u.is_primary
         from unnest(
           $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::boolean[]
         ) as u(account_id, owner_id, name, title, department, email, phone, mobile, is_primary)
         returning id, owner_id, account_id, is_primary`,
        [
          ctx.tenantId,
          values.map((v) => v.accountId),
          values.map((v) => v.ownerId),
          values.map((v) => v.name),
          values.map((v) => v.title),
          values.map((v) => v.department),
          values.map((v) => v.email),
          values.map((v) => v.phone),
          values.map((v) => v.mobile),
          values.map((v) => v.isPrimary),
        ],
      );
      await emitEventsBatch(q, ctx, res.rows.map((row) => ({
        type: 'contact.created',
        aggregateType: 'contact',
        aggregateId: String(row.id),
        payload: { source: 'import', ownerId: row.owner_id, accountId: row.account_id, isPrimary: row.is_primary },
      })));
    },
  },
  deals: {
    resource: 'deals', objectType: 'deal', columns: DEAL_COLS, auditAction: 'deal.import',
    loadExisting: async (q, ctx) => (await q('select account_id::text as account_id, name from rock.deal where tenant_id = $1 and archived_at is null', [ctx.tenantId])).rows.map((r) => r.account_id + '\u0000' + normText(String(r.name))),
    validate: (fields, cols, ctx, env) => { const v = validateDeal(fields, cols, ctx, env); return { key: v.accountId + '\u0000' + normText(v.name), value: v }; },
    insertBatch: async (q, ctx, values: DealValue[]) => {
      if (values.length === 0) return;
      const res = await q(
        `insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, next_step, next_step_due_date, lost_reason, stage_since)
         select $1::uuid, u.account_id, u.owner_id, u.name, u.stage, u.amount, u.close_date, u.next_step, u.next_step_due_date, u.lost_reason,
           case when u.stage in ('won','lost') then u.close_date::timestamptz else now() end
         from unnest(
           $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::bigint[], $7::date[], $8::text[], $9::date[], $10::text[]
         ) as u(account_id, owner_id, name, stage, amount, close_date, next_step, next_step_due_date, lost_reason)
         returning id, owner_id`,
        [
          ctx.tenantId,
          values.map((v) => v.accountId),
          values.map((v) => v.ownerId),
          values.map((v) => v.name),
          values.map((v) => v.stage),
          values.map((v) => String(v.amount)),
          values.map((v) => v.closeDate),
          values.map((v) => v.nextStep),
          values.map((v) => v.nextStepDueDate),
          values.map((v) => v.lostReason),
        ],
      );
      await emitEventsBatch(q, ctx, res.rows.map((row) => ({
        type: 'deal.created',
        aggregateType: 'deal',
        aggregateId: String(row.id),
        payload: { source: 'import', ownerId: row.owner_id },
      })));
    },
  },
};

const OBJECT_TYPE_TO_ACCESS: Record<Importer['objectType'], AccessType> = {
  account: 'Account',
  contact: 'Contact',
  deal: 'Deal',
  product: 'Product',
};

function findDeniedImportField(objectType: Importer['objectType'], allowedFields: Set<string>, value: Record<string, any>): string | null {
  const has = (v: unknown) => v !== null && v !== undefined && v !== '';
  const checks: [string, unknown][] = objectType === 'account'
    ? [
      ['name', value.name],
      ['industry', value.industry],
      ['website', value.website],
      ['phone', value.phone],
      ['address', value.address],
      ['description', value.description],
      ['account_code', value.accountCode],
      ['corporate_number', value.corporateNumber],
      ['billing_address', value.billingAddress],
      ['payment_terms', value.paymentTerms],
    ]
    : objectType === 'contact'
      ? [
        ['name', value.name],
        ['title', value.title],
        ['department', value.department],
        ['email', value.email],
        ['phone', value.phone],
        ['mobile', value.mobile],
      ]
      : objectType === 'deal'
        ? [
          ['name', value.name],
          ['next_step', value.nextStep],
          ['lost_reason', value.lostReason],
        ]
        : [];
  for (const [field, val] of checks) {
    if (has(val) && !allowedFields.has(field)) return field;
  }
  return null;
}

function makeImportRoute(db: Db, importer: Importer) {
  return async function handler(c: any) {
    const ctx = c.var.ctx as Ctx;
    let allowedFields: Set<string>;
    try {
      if (importer.adminOnly && !ctx.isAdmin) {
        throw new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
      }
      requireDataRole(ctx);
      allowedFields = new Set(assertAllowed(ctx, OBJECT_TYPE_TO_ACCESS[importer.objectType], 'create'));
    } catch (e) {
      if (e instanceof HttpError) {
        await recordDenied(db, ctx, importer.auditAction, importer.objectType, '', { reason: e.code ?? 'NO_GRANT' });
        e.denialAudited = true;
      }
      throw e;
    }
    const b = only(await readJson(c), ['csv', 'dryRun', 'trackDuplicates', 'priorKeys']);
    if (typeof b.csv !== 'string') throw new HttpError(422, 'CSVデータを入力してください。');
    if (b.dryRun !== undefined && typeof b.dryRun !== 'boolean') throw new HttpError(422, 'dryRunは true か false で指定してください。');
    const dryRun = b.dryRun === true;
    if (b.trackDuplicates !== undefined && typeof b.trackDuplicates !== 'boolean') {
      throw new HttpError(422, 'trackDuplicatesは true か false で指定してください。');
    }
    const trackDuplicates = b.trackDuplicates === true;
    if ((trackDuplicates || b.priorKeys !== undefined) && !dryRun) {
      throw new HttpError(422, 'trackDuplicates / priorKeys は dryRun 時のみ指定できます。');
    }
    let priorKeys: string[] = [];
    if (b.priorKeys !== undefined) {
      if (!Array.isArray(b.priorKeys) || b.priorKeys.length > MAX_PRIOR_KEYS || !b.priorKeys.every((k) => typeof k === 'string' && HASH_KEY_RE.test(k))) {
        throw new HttpError(422, 'priorKeys の形式が正しくありません。');
      }
      priorKeys = b.priorKeys;
    }
    const parsed = parseImportCsv(b.csv, importer.columns);
    const run = async (q: Q): Promise<ImportResult> => {
      if (!dryRun) {
        await q('select pg_advisory_xact_lock(hashtext($1))', [`rock:import:${ctx.tenantId}:${importer.resource}`]);
        await q("set local statement_timeout = '30000'");
      }
      const env = await loadContext(q, ctx);
      const dbKeys = await importer.loadExisting(q, ctx);
      const existing = new Set(dbKeys.map(hashImportKey));
      for (const pk of priorKeys) existing.add(pk);
      const errors: RowError[] = []; const accepted: { row: number; key: string; value: any }[] = [];
      const acceptedKeys: string[] = [];
      for (const rec of parsed.rows) {
        let planned: { key: string; extraKeys?: string[]; value: any };
        try { planned = importer.validate(rec.fields, parsed.columns, ctx, env); } catch (e) { if (e instanceof RowErrorException) { errors.push({ row: rec.row, message: e.message }); continue; } throw e; }
        const allKeys = [planned.key, ...(planned.extraKeys ?? [])].map(hashImportKey);
        if (allKeys.some((k) => existing.has(k))) continue;
        for (const k of allKeys) {
          existing.add(k);
          if (dryRun && trackDuplicates) acceptedKeys.push(k);
        }
        accepted.push({ row: rec.row, ...planned });
      }
      for (const item of accepted) {
        const deniedField = findDeniedImportField(importer.objectType, allowedFields, item.value);
        if (deniedField) {
          throw new HttpError(403, `この項目（${deniedField}）を変更する権限がありません。`, 'FIELD_NOT_ALLOWED');
        }
      }
      let toInsert = accepted;
      if (!dryRun) {
        if (importer.resource === 'contacts' || importer.resource === 'deals') {
          const accountIds = [...new Set(accepted.map((item) => String(item.value.accountId).toLowerCase()))].sort();
          if (accountIds.length > 0) {
            const lockedRows = (await q(
              'select id from rock.account where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null order by id for key share',
              [ctx.tenantId, accountIds],
            )).rows;
            const lockedAccountIds = new Set(lockedRows.map((r) => String(r.id).toLowerCase()));
            const kept: typeof accepted = [];
            for (const item of accepted) {
              if (lockedAccountIds.has(String(item.value.accountId).toLowerCase())) kept.push(item);
              else errors.push({ row: item.row, message: '指定された取引先が見つかりません。' });
            }
            if (kept.length !== accepted.length) {
              errors.sort((a, b) => a.row - b.row);
            }
            toInsert = kept;
          }
        }
        for (let i = 0; i < toInsert.length; i += INSERT_BATCH_SIZE) {
          const slice = toInsert.slice(i, i + INSERT_BATCH_SIZE).map((item) => item.value);
          await importer.insertBatch(q, ctx, slice);
        }
        await recordAudit(q, ctx, { action: importer.auditAction, objectType: importer.objectType, objectId: '', outcome: 'success', detail: { total: parsed.rows.length, imported: toInsert.length, skipped: parsed.rows.length - toInsert.length, errors: errors.length } });
        await emitEvent(q, ctx, { type: importer.resource + '.imported', aggregateType: importer.objectType, aggregateId: ctx.userId, payload: { total: parsed.rows.length, imported: toInsert.length, skipped: parsed.rows.length - toInsert.length, errors: errors.length } });
      }
      const truncated = errors.length > MAX_RETURNED_ERRORS ? errors.length - MAX_RETURNED_ERRORS : 0;
      const returnedErrors = truncated ? errors.slice(0, MAX_RETURNED_ERRORS) : errors;
      return {
        dryRun,
        total: parsed.rows.length,
        imported: toInsert.length,
        skipped: parsed.rows.length - toInsert.length,
        errors: returnedErrors,
        ...(truncated ? { errorsTruncated: truncated } : {}),
        ...(dryRun && trackDuplicates ? { acceptedKeys } : {}),
      };
    };
    let res: ImportResult;
    try {
      const convertLockConflict = !dryRun && (importer.resource === 'accounts' || importer.resource === 'contacts' || importer.resource === 'deals');
      res = dryRun
        ? await db.read(run)
        : convertLockConflict
          ? await runWriteWithLockConflict(db, `${c.req.method} ${c.req.path}`, run)
          : await db.write(run);
    } catch (e) {
      if (e instanceof HttpError && e.status === 403 && !e.denialAudited) {
        await recordDenied(db, ctx, importer.auditAction, importer.objectType, '', { reason: e.code ?? 'FIELD_NOT_ALLOWED' });
        e.denialAudited = true;
      }
      throw e;
    }
    return c.json(res);
  };
}

/** Mint a fresh token from the configured OIDC provider, then exchange it for a Rock session. */
function websiteDomain(raw: string): string | null {
  const value = raw.trim(); if (!value) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : 'https://' + value);
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    return host.includes('.') ? host : null;
  } catch { return null; }
}
const phoneKey = (raw: string): string | null => { const d = raw.replace(/\D/g, ''); return d.length >= 10 ? d : null; };
const normGroup = (raw: string) => raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');

function groupBy<T>(rows: T[], keyFn: (r: T) => string | null): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const r of rows) { const k = keyFn(r); if (!k) continue; const list = map.get(k) ?? []; list.push(r); map.set(k, list); }
  return map;
}

const mergeConflict = (code: string) => new HttpError(409, 'ほかの操作と重なったため統合できませんでした。もう一度お試しください。', code);

/**
 * Moves the duplicates' deal roles to the primary contact, keeping one row per deal (UNIQUE tenant/deal/contact).
 * The primary's own row wins, then the duplicate flagged is_primary, then the oldest. The kept row takes over
 * the is_primary flag and, when its note is blank, the first non-blank note.
 */
async function mergeContactRoles(q: Q, tenantId: string, primaryId: string, duplicateIds: string[]): Promise<{ moved: number; folded: number; affectedDealIds: string[] }> {
  const params = [tenantId, primaryId, duplicateIds];
  const total = (await q('select id from rock.deal_contact_role where tenant_id = $1 and (contact_id = $2 or contact_id = any($3::uuid[])) order by id for update', params)).rows.length;
  if (!total) return { moved: 0, folded: 0, affectedDealIds: [] };
  const affectedDealIds = new Set<string>();
  const updatedRows = (await q(
    `with ranked as (
       select id, deal_id, contact_id, is_primary, note, row_number() over (partition by deal_id order by (contact_id = $2) desc, is_primary desc, created_at, id) as rn
         from rock.deal_contact_role r
        where tenant_id = $1 and (contact_id = $2 or contact_id = any($3::uuid[]))
     ), kept as (
       select (array_agg(id order by rn))[1] as id,
              (array_agg(contact_id order by rn))[1] as old_contact_id,
              bool_or(is_primary) as is_primary,
              coalesce((array_agg(note order by rn) filter (where note <> ''))[1], '') as note
         from ranked group by deal_id having bool_or(contact_id <> $2)
     )
     update rock.deal_contact_role r
        set contact_id = $2, is_primary = kept.is_primary, note = kept.note, updated_at = now()
       from kept where r.tenant_id = $1 and r.id = kept.id
     returning r.deal_id, kept.old_contact_id`, params)).rows;
  let moved = 0;
  for (const r of updatedRows) {
    affectedDealIds.add(String(r.deal_id).toLowerCase());
    if (String(r.old_contact_id).toLowerCase() !== primaryId.toLowerCase()) moved += 1;
  }
  // Every kept row now belongs to the primary, so whatever is left on a duplicate has been folded into it.
  const deletedRows = (await q('delete from rock.deal_contact_role where tenant_id = $1 and contact_id = any($2::uuid[]) returning deal_id', [tenantId, duplicateIds])).rows;
  for (const r of deletedRows) {
    affectedDealIds.add(String(r.deal_id).toLowerCase());
  }
  return { moved, folded: deletedRows.length, affectedDealIds: [...affectedDealIds].sort() };
}

export function mountData(app: Hono<AppEnv>, db: Db): void {
  app.post('/imports/accounts', makeImportRoute(db, IMPORTERS.accounts));
  app.post('/imports/contacts', makeImportRoute(db, IMPORTERS.contacts));
  app.post('/imports/deals', makeImportRoute(db, IMPORTERS.deals));
  app.post('/imports/products', makeImportRoute(db, IMPORTERS.products));

  app.get('/duplicates', async (c) => {
    const ctx = c.var.ctx;
    try { requireDataRole(ctx); } catch (e) {
      if (e instanceof HttpError) {
        await recordDenied(db, ctx, 'duplicate.list', 'duplicate', '', { reason: 'NO_GRANT' });
        e.denialAudited = true;
      }
      throw e;
    }
    const groups = await db.read(async (q) => {
      const out: { entity: 'account' | 'contact' | 'lead'; match: string; key: string; records: any[] }[] = [];
      const accounts = (await q('select a.id, a.name, a.website, a.phone, a.industry, a.account_code, a.corporate_number, a.owner_id, u.name as owner_name from rock.account a join rock.app_user u on u.id = a.owner_id where a.tenant_id = $1 and a.archived_at is null order by a.name, a.id', [ctx.tenantId])).rows;
      for (const [match, fn] of [
        ['name', (a: any) => normText(String(a.name))],
        ['domain', (a: any) => websiteDomain(String(a.website ?? ''))],
        ['corporate_number', (a: any) => String(a.corporate_number ?? '').trim() || null],
        ['account_code', (a: any) => normText(String(a.account_code ?? '')) || null],
      ] as const) {
        for (const [key, list] of groupBy(accounts, fn as any)) if (list.length > 1) out.push({ entity: 'account', match, key, records: list.slice(0, 20).map((a: any) => ({ id: a.id, name: a.name, website: a.website, phone: a.phone, industry: a.industry, account_code: a.account_code ?? '', corporate_number: a.corporate_number ?? '', owner_id: a.owner_id, owner_name: a.owner_name })) });
      }
      const contactRead = check(ctx, 'Contact', 'read');
      if (contactRead.allow) {
        const contactFields = new Set(contactRead.fields);
        const matchers: [string, (r: any) => string | null][] = [];
        if (contactFields.has('email')) matchers.push(['email', (r: any) => String(r.email ?? '').trim().toLowerCase() || null]);
        if (contactFields.has('phone')) matchers.push(['phone', (r: any) => phoneKey(String(r.phone ?? ''))]);
        if (matchers.length > 0) {
          const contacts = (await q(`select c.id, c.name, c.email, c.phone, c.account_id, a.name as account_name, c.owner_id, u.name as owner_name from rock.contact c join rock.account a on a.id = c.account_id join rock.app_user u on u.id = c.owner_id where c.tenant_id = $1 and c.archived_at is null and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')} order by c.name, c.id`, [ctx.tenantId, ctx.userId])).rows;
          for (const [match, fn] of matchers) {
            for (const [key, list] of groupBy(contacts, fn)) {
              if (list.length > 1) {
                out.push({
                  entity: 'contact',
                  match,
                  key,
                  records: list.slice(0, 20).map((r: any) => ({
                    id: r.id,
                    name: r.name,
                    ...(contactFields.has('email') ? { email: r.email } : {}),
                    ...(contactFields.has('phone') ? { phone: r.phone } : {}),
                    account_id: r.account_id,
                    account_name: r.account_name,
                    owner_id: r.owner_id,
                    owner_name: r.owner_name,
                  })),
                });
              }
            }
          }
        }
      }
      const leads = (await q(`select l.id, l.company_name, l.contact_name, l.email, l.phone, l.status, l.owner_id, u.name as owner_name from rock.lead l join rock.app_user u on u.id = l.owner_id where l.tenant_id = $1 and l.archived_at is null and ${ownerVisiblePredicate('l.owner_id', '$1', '$2')} order by l.company_name, l.id`, [ctx.tenantId, ctx.userId])).rows;
      for (const [match, fn] of [
        ['email', (r: any) => String(r.email ?? '').trim().toLowerCase() || null],
        ['company_contact', (r: any) => normText(String(r.company_name)) + '\u0000' + normText(String(r.contact_name ?? ''))],
        ['phone', (r: any) => phoneKey(String(r.phone ?? ''))],
      ] as const) {
        for (const [key, list] of groupBy(leads, fn as any)) if (list.length > 1) out.push({ entity: 'lead', match, key, records: list.slice(0, 20).map((r: any) => ({ id: r.id, company_name: r.company_name, contact_name: r.contact_name, email: r.email, phone: r.phone, status: r.status, owner_id: r.owner_id, owner_name: r.owner_name })) });
      }
      return out;
    });
    return c.json({ groups });
  });

  app.post('/duplicates/merge', async (c) => {
    const ctx = c.var.ctx;
    try { requireDataRole(ctx); } catch (e) {
      if (e instanceof HttpError) {
        let maybeBody: unknown;
        try { maybeBody = await c.req.json(); } catch { maybeBody = undefined; }
        const targetIds = extractRequestTargetIds(c, maybeBody);
        await recordDenied(db, ctx, 'duplicate.merge', 'duplicate', targetIds[0] ?? '', {
          reason: 'NO_GRANT',
          operation: 'update',
          ...(targetIds.length ? { targetIds } : {}),
        });
        e.denialAudited = true;
      }
      throw e;
    }
    const b = only(await readJson(c), ['entity', 'primaryId', 'duplicateIds']);
    if (b.entity !== 'account' && b.entity !== 'contact' && b.entity !== 'lead') throw new HttpError(422, '統合対象は account / contact / lead のいずれかです。');
    const primaryId = uuid(b.primaryId, '統合先');
    if (!Array.isArray(b.duplicateIds) || b.duplicateIds.length === 0) throw new HttpError(422, '統合する重複レコードを1件以上指定してください。');
    if (b.duplicateIds.length > 20) throw new HttpError(422, '一度に統合できる重複は20件までです。');
    const duplicateIds = b.duplicateIds.map((v) => uuid(v, '統合する重複'));
    if (new Set(duplicateIds).size !== duplicateIds.length) throw new HttpError(422, '統合する重複レコードが重複して指定されています。');
    if (duplicateIds.includes(primaryId)) throw new HttpError(422, '統合先を重複レコードに含めることはできません。');

    const mergeField = (raw: any): Record<string, unknown> => (raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {});
    const fillCustom = (primary: any, dups: any[]): string => {
      const merged = mergeField(primary);
      for (const d of dups) { const src = mergeField(d); for (const [k, v] of Object.entries(src)) { const cur = merged[k]; if (cur === undefined || cur === null || cur === '' || (Array.isArray(cur) && cur.length === 0)) merged[k] = v; } }
      return JSON.stringify(merged);
    };
    const fillText = (primary: any, dups: any[], keys: string[]): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const k of keys) { let v = primary[k]; if (v === null || v === undefined || v === '') { for (const d of dups) { if (d[k] !== null && d[k] !== undefined && d[k] !== '') { v = d[k]; break; } } } out[k] = v ?? null; }
      return out;
    };

    const mergeAccessType: AccessType = b.entity === 'account' ? 'Account' : b.entity === 'contact' ? 'Contact' : 'Lead';
    let updateFields: Set<string>;
    try {
      updateFields = new Set(assertAllowed(ctx, mergeAccessType, 'update'));
      assertAllowed(ctx, mergeAccessType, 'archive');
    } catch (e) {
      if (e instanceof HttpError) {
        await recordDenied(db, ctx, `${b.entity}.merge`, b.entity, primaryId, { reason: e.code ?? 'NO_GRANT', operation: 'update', targetIds: [primaryId, ...duplicateIds] });
        e.denialAudited = true;
      }
      throw e;
    }

    const assertMergeFieldsAllowed = (primary: Record<string, any>, filled: Record<string, unknown>, keys: string[]) => {
      for (const k of keys) {
        const before = primary[k] ?? null;
        const after = filled[k] ?? null;
        if (before !== after && !updateFields.has(k)) {
          throw new HttpError(403, `この項目（${k}）を変更する権限がありません。`, 'FIELD_NOT_ALLOWED');
        }
      }
    };

    let result: Record<string, unknown>;
    try {
      result = await runWriteWithLockConflict(db, `${c.req.method} ${c.req.path}`, async (q) => {
      let counts: Record<string, number> = {}; let merged: Record<string, unknown> = {};
      await q("set local lock_timeout = '3000ms'");
      // Account, contact and lead merges update overlapping tables in different orders, so run them one at a time per tenant. Taken before any other lock.
      await q('select pg_advisory_xact_lock(hashtext($1))', [`rock:duplicate_merge:${ctx.tenantId}`]);
      if (b.entity === 'account') {
        // Accounts are tenant-shared; any manager/admin may merge them.
        const ids = [primaryId, ...duplicateIds];
        // Same order as account updates: hierarchy advisory lock first, then contact hierarchy lock, then contract/account rows.
        await lockAccountHierarchy(q, ctx.tenantId);
        await lockContactHierarchy(q, ctx.tenantId);
        // Contract renewals lock the contract, then its account through a foreign key, so lock the contracts before the accounts. Sorted like the
        // renewal alert batch, which also locks several; not "for update", which would block foreign key checks from installed assets and cases.
        const sourceContracts = 'select id from rock.contract where tenant_id = $1 and account_id = any($2::uuid[]) order by end_date, id';
        const lockedContracts = new Set((await q(`${sourceContracts} for no key update`, [ctx.tenantId, duplicateIds])).rows.map((r) => r.id));
        const rows = (await q(`select id, parent_account_id, custom from rock.account where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null and ${ownerVisiblePredicate('owner_id', '$1', '$3')} order by id for update`, [ctx.tenantId, ids, ctx.userId])).rows;
        if (rows.length !== ids.length) throw new HttpError(404, '統合対象の取引先が見つかりません。');
        // From here on, foreign key checks make new contracts wait. One added before that is not locked, and locking it now would reverse the order.
        if ((await q(sourceContracts, [ctx.tenantId, duplicateIds])).rows.some((r) => !lockedContracts.has(r.id))) throw mergeConflict('ACCOUNT_MERGE_CONFLICT');
        const primary = rows.find((r) => r.id === primaryId); const dups = rows.filter((r) => r.id !== primaryId);
        const custom = fillCustom(primary.custom, dups.map((d) => d.custom));
        // If the primary sits below merged duplicates, it inherits their nearest parent that is not being merged.
        const mergedParents = new Map<string, string | null>([[primaryId, null], ...dups.map((d): [string, string | null] => [d.id, d.parent_account_id])]);
        let parentId: string | null = primary.parent_account_id;
        while (parentId && mergedParents.has(parentId)) {
          const next: string | null = mergedParents.get(parentId) ?? null;
          mergedParents.set(parentId, null); // terminates even if stored data already contains a cycle
          parentId = next;
        }
        const count = async (sql: string) => (await q(sql, [ctx.tenantId, primaryId, duplicateIds])).rowCount ?? 0;
        // Lock and move deals before contacts (each in ID order) to match contact merges and avoid deadlock cycles.
        await q('select id from rock.deal where tenant_id = $1 and account_id = any($2::uuid[]) order by id for no key update', [ctx.tenantId, duplicateIds]);
        const dealsCount = await count('update rock.deal set account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and account_id = any($3::uuid[])');
        await q('select id from rock.contact where tenant_id = $1 and account_id = any($2::uuid[]) order by id for no key update', [ctx.tenantId, duplicateIds]);
        const contactsCount = await count('update rock.contact set account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and account_id = any($3::uuid[])');
        counts = {
          contacts: contactsCount,
          deals: dealsCount,
          leads: await count('update rock.lead set converted_account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and converted_account_id = any($3::uuid[])'),
          tasks: await count('update rock.task set account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and account_id = any($3::uuid[])'),
          documents: await count('update rock.note_document set account_id = $2 where tenant_id = $1 and account_id = any($3::uuid[])'),
          cases: await count('update rock."case" set account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and account_id = any($3::uuid[])'),
          contracts: await count('update rock.contract set account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and account_id = any($3::uuid[])'),
          assets: await count('update rock.installed_asset set account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and account_id = any($3::uuid[])'),
          children: await count('update rock.account set parent_account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and parent_account_id = any($3::uuid[]) and id <> $2 and id <> all($3::uuid[])'),
          attachments: await count("update rock.attachment set object_id = $2 where tenant_id = $1 and object_type = 'account' and object_id = any($3::uuid[])"),
          customRecords: await moveAccountLookups(q, ctx.tenantId, primaryId, duplicateIds),
        };
        await q('update rock.account set version = version + 1, updated_at = now(), custom = $3::jsonb, parent_account_id = $4 where tenant_id = $1 and id = $2', [ctx.tenantId, primaryId, custom, parentId]);
        // Checked after the moves so the whole merged subtree is covered; a violation rolls the merge back.
        if (parentId && (counts.children > 0 || parentId !== primary.parent_account_id)) await assertHierarchyShape(q, ctx.tenantId, primaryId, parentId);
        await q('update rock.account set archived_at = now(), version = version + 1, updated_at = now() where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null', [ctx.tenantId, duplicateIds]);
        merged = { primaryId, mergedIds: duplicateIds, counts };
        await recordAudit(q, ctx, { action: 'account.merge', objectType: 'account', objectId: primaryId, detail: merged });
        await emitEvent(q, ctx, { type: 'account.merged', aggregateType: 'account', aggregateId: primaryId, payload: merged });
      } else if (b.entity === 'contact') {
        const ids = [primaryId, ...duplicateIds];
        const contactMergeHierarchyError = () => new HttpError(422, '上司関係が循環するか階層の上限を超えるため、担当者を統合できません。', 'CONTACT_MERGE_HIERARCHY');
        // Acquire contact hierarchy lock before deals/contacts to align with reports-to and retention lock order.
        await lockContactHierarchy(q, ctx.tenantId);
        // Same order as the deal contact routes (deal, then contact/role) so a concurrent role edit neither deadlocks nor leaves two primaries.
        const linkedDeals = 'select id from rock.deal where tenant_id = $1 and (primary_contact_id = any($2::uuid[]) or id in (select deal_id from rock.deal_contact_role where tenant_id = $1 and contact_id = any($2::uuid[]))) order by id';
        const lockedDeals = new Set((await q(`${linkedDeals} for update`, [ctx.tenantId, ids])).rows.map((r) => r.id));
        const rows = (await q(`select id, account_id, title, department, email, phone, mobile, custom, anonymized_at, reports_to_contact_id from rock.contact where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null and ${ownerVisiblePredicate('owner_id', '$1', '$3')} order by id for update`, [ctx.tenantId, ids, ctx.userId])).rows;
    if (rows.length !== ids.length) throw new HttpError(404, '統合対象の担当者が見つかりません。');
        // Merging would carry role notes out of an anonymized contact, or write personal data back into one. Checked after the 404 so hidden contacts reveal nothing.
        if (rows.some((r) => r.anonymized_at !== null)) throw new HttpError(422, '匿名化済みの担当者は統合できません。', 'CONTACT_ANONYMIZED');
    if (rows.some((r) => r.account_id !== rows[0].account_id)) throw new HttpError(422, '同じ取引先に紐づく担当者のみ統合できます。');
        const primary = rows.find((r) => r.id === primaryId); const dups = rows.filter((r) => r.id !== primaryId);
        const filled = fillText(primary, dups, ['title', 'department', 'email', 'phone', 'mobile']);
        assertMergeFieldsAllowed(primary, filled, ['title', 'department', 'email', 'phone', 'mobile']);
        // A deal may have been linked before the contacts were locked; from here on, foreign key checks make new links wait. Locking it now would
        // reverse the deal-then-contact order, and merging its roles unlocked could leave two primaries, so give up and let the user retry.
        if ((await q(linkedDeals, [ctx.tenantId, ids])).rows.some((r) => !lockedDeals.has(r.id))) throw mergeConflict('CONTACT_MERGE_CONFLICT');
        // Compute primary's next manager from pre-merge reporting lines across the whole account (incl. invisible & archived).
        const allAccountContacts = (await q(
          'select id, reports_to_contact_id from rock.contact where tenant_id = $1 and account_id = $2',
          [ctx.tenantId, primary.account_id],
        )).rows;
        const parentById = new Map<string, string | null>();
        for (const r of allAccountContacts) {
          parentById.set(String(r.id).toLowerCase(), r.reports_to_contact_id ? String(r.reports_to_contact_id).toLowerCase() : null);
        }
        const dupSet = new Set(duplicateIds.map((d) => d.toLowerCase()));
        const primaryLower = primaryId.toLowerCase();
        let nextPrimaryReportsTo: string | null = primary.reports_to_contact_id ? String(primary.reports_to_contact_id).toLowerCase() : null;
        const walkVisited = new Set<string>([primaryLower]);
        while (nextPrimaryReportsTo && dupSet.has(nextPrimaryReportsTo)) {
          if (walkVisited.has(nextPrimaryReportsTo)) throw contactMergeHierarchyError();
          walkVisited.add(nextPrimaryReportsTo);
          nextPrimaryReportsTo = parentById.get(nextPrimaryReportsTo) ?? null;
        }
        if (nextPrimaryReportsTo === primaryLower) throw contactMergeHierarchyError();
        const count = async (sql: string) => (await q(sql, [ctx.tenantId, primaryId, duplicateIds])).rowCount ?? 0;
        const roles = await mergeContactRoles(q, ctx.tenantId, primaryId, duplicateIds);
        if (roles.affectedDealIds.length > 0) {
          // Rotate contact_roles_token only (do not touch version/updated_at/touched_at for role changes).
          await q('update rock.deal set contact_roles_token = gen_random_uuid() where tenant_id = $1 and id = any($2::uuid[])', [ctx.tenantId, roles.affectedDealIds]);
        }
        counts = {
          deals: await count('update rock.deal set primary_contact_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and primary_contact_id = any($3::uuid[])'),
          tasks: await count('update rock.task set contact_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and contact_id = any($3::uuid[])'),
          leads: await count('update rock.lead set converted_contact_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and converted_contact_id = any($3::uuid[])'),
          cases: await count('update rock."case" set contact_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and contact_id = any($3::uuid[])'),
          contactRoles: roles.moved,
          contactRolesFolded: roles.folded,
          attachments: await count("update rock.attachment set object_id = $2 where tenant_id = $1 and object_type = 'contact' and object_id = any($3::uuid[])"),
        };
        // Reparent subordinates of merged duplicates (incl. invisible & archived) to primary without changing their updated_at.
        await q(
          'select id from rock.contact where tenant_id = $1 and reports_to_contact_id = any($3::uuid[]) and id <> $2 and id <> all($3::uuid[]) order by id for no key update',
          [ctx.tenantId, primaryId, duplicateIds],
        );
        await q(
          'update rock.contact set reports_to_contact_id = $2, version = version + 1 where tenant_id = $1 and reports_to_contact_id = any($3::uuid[]) and id <> $2 and id <> all($3::uuid[])',
          [ctx.tenantId, primaryId, duplicateIds],
        );
        await q('update rock.contact set version = version + 1, updated_at = now(), title = $3, department = $4, email = $5, phone = $6, mobile = $7, custom = $8::jsonb, reports_to_contact_id = $9 where tenant_id = $1 and id = $2', [ctx.tenantId, primaryId, filled.title, filled.department, filled.email, filled.phone, filled.mobile, fillCustom(primary.custom, dups.map((d) => d.custom)), nextPrimaryReportsTo]);
        await q('update rock.contact set archived_at = now(), reports_to_contact_id = null, version = version + 1, updated_at = now() where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null', [ctx.tenantId, duplicateIds]);
        await assertAccountContactHierarchyValid(q, ctx.tenantId, String(primary.account_id), contactMergeHierarchyError);
        merged = { primaryId, mergedIds: duplicateIds, counts };
        await recordAudit(q, ctx, { action: 'contact.merge', objectType: 'contact', objectId: primaryId, detail: merged });
        await emitEvent(q, ctx, { type: 'contact.merged', aggregateType: 'contact', aggregateId: primaryId, payload: merged });
      } else {
        const ids = [primaryId, ...duplicateIds];
        const rows = (await q(`select id, company_name, contact_name, title, email, phone, notes, custom from rock.lead where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null and ${ownerVisiblePredicate('owner_id', '$1', '$3')} order by id for update`, [ctx.tenantId, ids, ctx.userId])).rows;
        if (rows.length !== ids.length) throw new HttpError(404, '統合対象のリードが見つかりません。');
        const primary = rows.find((r) => r.id === primaryId); const dups = rows.filter((r) => r.id !== primaryId);
        const filled = fillText(primary, dups, ['company_name', 'contact_name', 'title', 'email', 'phone', 'notes']);
        assertMergeFieldsAllowed(primary, filled, ['company_name', 'contact_name', 'title', 'email', 'phone', 'notes']);
        counts = { tasks: (await q('update rock.task set lead_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and lead_id = any($3::uuid[])', [ctx.tenantId, primaryId, duplicateIds])).rowCount ?? 0 };
        await q('update rock.lead set version = version + 1, updated_at = now(), company_name = $3, contact_name = $4, title = $5, email = $6, phone = $7, notes = $8, custom = $9::jsonb where tenant_id = $1 and id = $2', [ctx.tenantId, primaryId, filled.company_name, filled.contact_name, filled.title, filled.email, filled.phone, filled.notes, fillCustom(primary.custom, dups.map((d) => d.custom))]);
        await q('update rock.lead set archived_at = now(), version = version + 1, updated_at = now() where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null', [ctx.tenantId, duplicateIds]);
        merged = { primaryId, mergedIds: duplicateIds, counts };
        await recordAudit(q, ctx, { action: 'lead.merge', objectType: 'lead', objectId: primaryId, detail: merged });
        await emitEvent(q, ctx, { type: 'lead.merged', aggregateType: 'lead', aggregateId: primaryId, payload: merged });
      }
      return { entity: b.entity, ...merged };
    });
    } catch (e) {
      if (e instanceof HttpError && e.status === 403 && !e.denialAudited) {
        await recordDenied(db, ctx, `${b.entity}.merge`, b.entity, primaryId, { reason: e.code ?? 'FIELD_NOT_ALLOWED', operation: 'update', targetIds: [primaryId, ...duplicateIds] });
        e.denialAudited = true;
      }
      throw e;
    }
    return c.json(result);
  });
}
