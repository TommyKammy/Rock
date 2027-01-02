// Admin module: custom fields (definitions + value validation helpers for other modules),
// read-only audit log, admin user list, CSV export (deals / accounts / contacts / leads / quotes) and lead CSV import.
import { createHash } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, assertAdmin, VISIBLE_DEALS, ownerVisiblePredicate, type Ctx } from '../access.ts';
import { emitEvent, emitEventsBatch, recordAudit, recordDenied } from '../audit.ts';
import { assertAllowed, check, dealAccessValues, projectRow, type AccessType } from '../authz.ts';
import { readJson, requireId } from '../http.ts';
import { EMAIL_RE, bad, bool, isUuid, only } from '../validation.ts';

// ============================================================================
// Custom fields
// ============================================================================
export const CUSTOM_OBJECT_TYPES = ['deal', 'account', 'contact', 'lead'] as const;
export type CustomObjectType = (typeof CUSTOM_OBJECT_TYPES)[number];
export const CUSTOM_FIELD_TYPES = ['text', 'textarea', 'number', 'integer', 'date', 'boolean', 'select'] as const;
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

export type CustomFieldDef = {
  id: string; object_type: CustomObjectType; key: string; label: string; type: CustomFieldType;
  options: string[]; required: boolean; active: boolean; sort: number; revision: number;
};

const DEF_COLS = 'id, object_type, key, label, type, options, required, active, sort, revision';
const DEFINITION_NOT_FOUND = 'カスタム項目が見つかりません。';
const STALE_DEFINITION = 'ほかの人が先に更新しました。最新の内容を読み直してください。';
const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

/** All definitions for one object type in a tenant (active and inactive), ordered for display. */
export async function customFieldDefs(q: Q, tenantId: string, objectType: CustomObjectType): Promise<CustomFieldDef[]> {
  const r = await q(`select ${DEF_COLS} from rock.custom_field_def where tenant_id = $1 and object_type = $2 order by sort, key, id`, [tenantId, objectType]);
  return r.rows as CustomFieldDef[];
}

const hasOwn = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
const isUnset = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function isRealDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[mo - 1];
}

const RANGE_ERROR = 'は -1,000,000,000,000〜1,000,000,000,000 の範囲で入力してください。';

/** Validates and normalizes one value for one definition. Returns undefined when the value means 'unset'. */
function normalizeCustomValue(def: CustomFieldDef, raw: unknown): unknown {
  // Empty string / whitespace / null all mean 'not set' for every type; required fields are checked afterwards.
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return undefined;
  switch (def.type) {
    case 'text':
    case 'textarea': {
      if (typeof raw !== 'string') throw new HttpError(422, `${def.label}は文字列で入力してください。`);
      const s = raw.trim();
      if (!s) return undefined;
      const max = def.type === 'text' ? 500 : 5000;
      if (s.length > max) throw new HttpError(422, `${def.label}は${max}文字までです。`);
      return s;
    }
    case 'integer': {
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw new HttpError(422, `${def.label}は整数で入力してください。`);
      if (Math.abs(raw) > 1e12) throw new HttpError(422, `${def.label}${RANGE_ERROR}`);
      return raw === 0 ? 0 : raw;
    }
    case 'number': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new HttpError(422, `${def.label}は数値で入力してください。`);
      if (Math.abs(raw) > 1e12) throw new HttpError(422, `${def.label}${RANGE_ERROR}`);
      return raw === 0 ? 0 : raw;
    }
    case 'date': {
      if (typeof raw !== 'string') throw new HttpError(422, `${def.label}は YYYY-MM-DD 形式の日付で入力してください。`);
      const s = raw.trim();
      if (!s) return undefined;
      if (!isRealDate(s)) throw new HttpError(422, `${def.label}は実在する日付（YYYY-MM-DD）で入力してください。`);
      return s;
    }
    case 'boolean': {
      if (typeof raw !== 'boolean') throw new HttpError(422, `${def.label}は true か false で指定してください。`);
      return raw;
    }
    case 'select': {
      if (typeof raw !== 'string') throw new HttpError(422, `${def.label}は選択肢から選んでください。`);
      const s = raw.trim();
      if (!s) return undefined;
      if (!Array.isArray(def.options) || !def.options.includes(s)) throw new HttpError(422, `${def.label}は選択肢から選んでください。`);
      return s;
    }
    default:
      throw new HttpError(422, `${def.label}の項目の種類が正しくありません。`);
  }
}

/**
 * Validates custom field values for one object (deal / account / contact / lead).
 * - `input` must be a plain object; keys without an active definition are rejected (422).
 * - `existing` values for inactive definitions are preserved untouched; new input for them is rejected.
 * - Empty/null optional values are removed from the result.
 * - Create (partial=false): every required active field must be supplied with a valid non-empty value.
 * - Update (partial=true): the merged final state must satisfy required fields.
 * Returns an object containing only defined keys (normalized values).
 */
export function normalizeCustomValues(
  defs: CustomFieldDef[],
  input: unknown,
  existing: Record<string, unknown> = {},
  opts: { partial?: boolean } = {},
): Record<string, unknown> {
  if (!isPlainObject(input)) throw new HttpError(422, 'カスタム項目の入力形式が正しくありません。');
  if (existing !== undefined && existing !== null && !isPlainObject(existing)) throw new HttpError(422, 'カスタム項目の既存値の形式が正しくありません。');
  const byKey = new Map<string, CustomFieldDef>();
  for (const d of defs) byKey.set(d.key, d);
  const out: Record<string, unknown> = {};
  // Preserve stored values for defined keys. Active empties are treated as unset; inactive values stay as they are.
  for (const [k, v] of Object.entries((existing ?? {}) as Record<string, unknown>)) {
    const d = byKey.get(k);
    if (!d || v === undefined) continue;
    if (d.active) { if (!isUnset(v)) out[k] = v; }
    else out[k] = v;
  }
  const supplied = new Map<string, unknown>();
  for (const k of Object.keys(input)) {
    const d = byKey.get(k);
    if (!d) throw new HttpError(422, '指定できないカスタム項目が含まれています。');
    if (!d.active) throw new HttpError(422, `カスタム項目「${d.label}」は現在使用できません。`);
    if (input[k] === undefined) continue;
    const norm = normalizeCustomValue(d, input[k]);
    if (norm === undefined) { delete out[k]; supplied.delete(k); }
    else { out[k] = norm; supplied.set(k, norm); }
  }
  for (const d of defs) {
    if (!d.active || !d.required) continue;
    if (opts.partial) {
      if (isUnset(out[d.key])) throw new HttpError(422, `${d.label}を入力してください。`);
    } else {
      if (isUnset(supplied.get(d.key))) throw new HttpError(422, `${d.label}を入力してください。`);
    }
  }
  return out;
}

function parseOptions(v: unknown, type: CustomFieldType, requiredForSelect: boolean): string[] {
  if (v === undefined) {
    if (type === 'select' && requiredForSelect) throw new HttpError(422, '選択肢を1つ以上入力してください。');
    return [];
  }
  if (!Array.isArray(v)) throw new HttpError(422, '選択肢は文字列の配列で指定してください。');
  if (type !== 'select') {
    if (v.length !== 0) throw new HttpError(422, '選択肢は選択式の項目でのみ指定できます。');
    return [];
  }
  if (v.length < 1 || v.length > 50) throw new HttpError(422, '選択肢は1〜50件で入力してください。');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of v) {
    if (typeof raw !== 'string') throw new HttpError(422, '選択肢は文字列で指定してください。');
    const s = raw.trim();
    if (!s) throw new HttpError(422, '選択肢に空の項目は指定できません。');
    if (s.length > 100) throw new HttpError(422, '選択肢は1件100文字までです。');
    if (seen.has(s)) throw new HttpError(422, '選択肢が重複しています。');
    seen.add(s); out.push(s);
  }
  return out;
}

function parseLabel(v: unknown): string {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(422, '表示名を入力してください。');
  const s = v.trim();
  if (s.length > 100) throw new HttpError(422, '表示名は100文字までです。');
  return s;
}
function parseKey(v: unknown): string {
  if (typeof v !== 'string' || !KEY_RE.test(v)) throw new HttpError(422, 'キーは英小文字で始まり、英小文字・数字・アンダースコアの40文字以内で入力してください。');
  return v;
}
function parseSort(v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < -2147483648 || v > 2147483647) throw new HttpError(422, '並び順は整数で入力してください。');
  return v;
}

// ============================================================================
// Audit log & admin users
// ============================================================================
const AUDIT_OUTCOMES = ['success', 'denied', 'failure'] as const;

const AUTH_METHODS = ['oidc', 'saml', 'dev', 'api_token', 'ai_worker'] as const;

async function listAudit(
  db: Db,
  ctx: Ctx,
  params: { limit?: string; action?: string; outcome?: string; objectType?: string; objectId?: string; authMethod?: string; tokenId?: string },
) {
  assertAdmin(ctx);
  let limit = 100;
  if (params.limit !== undefined && params.limit !== '') {
    if (!/^\d+$/.test(params.limit)) throw bad('limitは1以上の整数で指定してください。');
    const n = Number(params.limit);
    if (!Number.isSafeInteger(n) || n < 1) throw bad('limitは1以上の整数で指定してください。');
    limit = Math.min(n, 500);
  }
  const where = ['e.tenant_id = $1'];
  const vals: unknown[] = [ctx.tenantId];
  const add = (sql: string, v: string) => { vals.push(v); where.push(sql.replaceAll('?', `$${vals.length}`)); };
  if (params.action) add('e.action = ?', params.action);
  if (params.outcome) { if (!(AUDIT_OUTCOMES as readonly string[]).includes(params.outcome)) throw bad('outcomeの指定が正しくありません。'); add('e.outcome = ?', params.outcome); }
  if (params.objectType) add('e.object_type = ?', params.objectType);
  if (params.objectId) add('e.object_id = ?', params.objectId);
  if (params.authMethod) {
    if (!(AUTH_METHODS as readonly string[]).includes(params.authMethod)) throw bad('authMethodの指定が正しくありません。');
    add("coalesce(e.auth_method, nullif(e.detail->>'authMethod', ''), '') = ?", params.authMethod);
  }
  if (params.tokenId) {
    if (!isUuid(params.tokenId)) throw bad('tokenIdはUUID形式で指定してください。');
    add("(e.token_id = ?::uuid or e.detail->>'tokenId' = ?::text or e.detail->'actor'->>'tokenId' = ?::text or (e.object_type = 'api_token' and e.object_id = ?::text))", params.tokenId.toLowerCase());
  }
  vals.push(limit);
  return db.read(async (q) => (await q(
    `select e.id, e.occurred_at, e.actor_id, coalesce(nullif(u.name, ''), nullif(aw.name, ''), e.actor_label) as actor_name, e.actor_label,
       e.action, e.object_type, e.object_id, e.outcome, e.detail,
       coalesce(e.auth_method, nullif(e.detail->>'authMethod', '')) as auth_method,
       coalesce(e.token_id::text, nullif(e.detail->>'tokenId', ''), nullif(e.detail->'actor'->>'tokenId', '')) as token_id,
       e.ai_worker_id,
       aw.name as ai_worker_name,
       e.run_id,
       t.name as token_name,
       tu.name as token_owner_name,
       tcu.name as token_created_by_name,
       t.scopes as token_scopes,
       t.expires_at as token_expires_at,
       t.revoked_at as token_revoked_at
     from rock.audit_event e
     left join rock.app_user u on u.id = e.actor_id and u.tenant_id = e.tenant_id
     left join rock.ai_worker aw on aw.id = e.ai_worker_id and aw.tenant_id = e.tenant_id
     left join rock.api_token t on t.tenant_id = e.tenant_id and t.id::text = coalesce(
       e.token_id::text,
       nullif(e.detail->>'tokenId', ''),
       nullif(e.detail->'actor'->>'tokenId', ''),
       case when e.object_type = 'api_token' then nullif(e.object_id, '') end
     )
     left join rock.app_user tu on tu.id = t.user_id and tu.tenant_id = t.tenant_id
     left join rock.app_user tcu on tcu.id = t.created_by and tcu.tenant_id = t.tenant_id
     where ${where.join(' and ')} order by e.occurred_at desc, e.id desc limit $${vals.length}`,
    vals)).rows);
}

// ============================================================================
// CSV export
// ============================================================================
type ExportColumn = { key: string; label?: string; numeric?: boolean };

/** RFC4180 cell escaping plus spreadsheet-formula neutralization for string cells. Numbers stay numeric. */
function csvCell(value: unknown, numeric = false): string {
  if (value === null || value === undefined) return '';
  if (numeric && typeof value === 'number') return String(value);
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/** Builds an RFC4180 CSV document (CRLF records, header row, trailing CRLF). Pass bom:true for spreadsheet-friendly UTF-8. */
export function toCsv(columns: ExportColumn[], rows: Record<string, unknown>[], options: { bom?: boolean } = {}): string {
  const out = [columns.map((c) => csvCell(c.label ?? c.key)).join(',')];
  for (const row of rows) out.push(columns.map((c) => csvCell(row[c.key], c.numeric === true)).join(','));
  return (options.bom ? '\uFEFF' : '') + out.join('\r\n') + '\r\n';
}

function projectExportRow(ctx: Ctx, type: AccessType, raw: Record<string, any>, values: Record<string, unknown>): Record<string, unknown> | null {
  return projectRow(ctx, type, { id: String(raw.id), version: Number(raw.version), tenant_id: String(raw.tenant_id ?? ctx.tenantId) }, values);
}

const num = (v: unknown) => Number(v ?? 0);
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));

async function exportDeals(q: Q, ctx: Ctx) {
  const readable = new Set(check(ctx, 'Deal', 'read').fields);
  const columns: ExportColumn[] = [];
  const add = (key: string, ok: boolean, numeric = false) => { if (ok) columns.push({ key, numeric }); };
  add('id', readable.has('id'));
  add('name', readable.has('name'));
  add('account_name', readable.has('account_id'));
  add('owner_name', readable.has('owner_id'));
  add('stage', readable.has('stage'));
  add('amount', readable.has('amount'), true);
  add('close_date', readable.has('close_date'));
  add('next_step', readable.has('next_step'));
  add('primary_contact_id', readable.has('primary_contact_id'));
  add('lost_reason', readable.has('lost_reason'));
  add('management_note', readable.has('management_note'));
  const raw = (await q(`with ${VISIBLE_DEALS} select id, version, tenant_id, name, account_id, account_name, owner_id, owner_name, stage, amount, close_date, next_step, primary_contact_id, lost_reason, management_note from v order by close_date, id`, [ctx.tenantId, ctx.userId])).rows;
  const rows = raw.map((r) => {
    const p = projectExportRow(ctx, 'Deal', r, dealAccessValues(r));
    if (!p) throw new HttpError(403, 'この商談を読む権限がありません。', 'NO_GRANT');
    const out: Record<string, unknown> = {};
    for (const c of columns) {
      if (c.key === 'account_name') out.account_name = r.account_name;
      else if (c.key === 'owner_name') out.owner_name = r.owner_name;
      else out[c.key] = p[c.key] ?? '';
    }
    return out;
  });
  return { columns, rows };
}

async function exportAccounts(q: Q, ctx: Ctx) {
  const readable = new Set(check(ctx, 'Account', 'read').fields);
  const columns: ExportColumn[] = [];
  for (const k of ['id', 'name', 'industry', 'website', 'phone', 'address', 'description']) if (readable.has(k)) columns.push({ key: k });
  if (readable.has('owner_id')) columns.push({ key: 'owner_name' });
  const raw = (await q(`select a.id, a.tenant_id, a.version, a.name, a.industry, a.website, a.phone, a.address, a.description, a.owner_id, u.name as owner_name from rock.account a join rock.app_user u on u.id = a.owner_id where a.tenant_id = $1 and a.archived_at is null order by a.name, a.id`, [ctx.tenantId])).rows;
  const rows = raw.map((r) => {
    const values = { id: str(r.id), name: str(r.name), industry: str(r.industry), website: str(r.website), phone: str(r.phone), address: str(r.address), description: str(r.description), owner_id: str(r.owner_id) };
    const p = projectExportRow(ctx, 'Account', r, values);
    if (!p) throw new HttpError(403, 'この取引先を読む権限がありません。', 'NO_GRANT');
    return { ...p, owner_name: r.owner_name };
  });
  return { columns, rows };
}

async function exportContacts(q: Q, ctx: Ctx) {
  const readable = new Set(check(ctx, 'Contact', 'read').fields);
  const columns: ExportColumn[] = [];
  const add = (key: string, ok: boolean) => { if (ok) columns.push({ key }); };
  add('id', readable.has('id'));
  add('account_name', readable.has('account_id'));
  add('name', readable.has('name'));
  add('title', readable.has('title'));
  add('department', readable.has('department'));
  add('email', readable.has('email'));
  add('phone', readable.has('phone'));
  add('mobile', readable.has('mobile'));
  add('is_primary', readable.has('is_primary'));
  add('owner_name', readable.has('owner_id'));
  const raw = (await q(`select c.id, c.tenant_id, c.version, c.account_id, c.name, c.title, c.department, c.email, c.phone, c.mobile, c.is_primary, c.owner_id, a.name as account_name, u.name as owner_name from rock.contact c join rock.account a on a.id = c.account_id join rock.app_user u on u.id = c.owner_id where c.tenant_id = $1 and c.archived_at is null and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')} order by c.created_at, c.id`, [ctx.tenantId, ctx.userId])).rows;
  const rows = raw.map((r) => {
    const values = { id: str(r.id), account_id: str(r.account_id), name: str(r.name), title: str(r.title), department: str(r.department), email: str(r.email), phone: str(r.phone), mobile: str(r.mobile), is_primary: Boolean(r.is_primary), owner_id: str(r.owner_id), reports_to_contact_id: '' };
    const p = projectExportRow(ctx, 'Contact', r, values);
    if (!p) throw new HttpError(403, 'この担当者を読む権限がありません。', 'NO_GRANT');
    return { ...p, account_name: r.account_name, owner_name: r.owner_name };
  });
  return { columns, rows };
}

async function exportLeads(q: Q, ctx: Ctx) {
  const readable = new Set(check(ctx, 'Lead', 'read').fields);
  const columns: ExportColumn[] = [];
  const add = (key: string, ok: boolean, numeric = false) => { if (ok) columns.push({ key, numeric }); };
  add('id', readable.has('id'));
  add('company_name', readable.has('company_name'));
  add('contact_name', readable.has('contact_name'));
  add('title', readable.has('title'));
  add('email', readable.has('email'));
  add('phone', readable.has('phone'));
  add('source', readable.has('source'));
  add('status', readable.has('status'));
  add('estimated_amount', readable.has('estimated_amount'), true);
  add('notes', readable.has('notes'));
  add('owner_name', readable.has('owner_id'));
  const raw = (await q(`select l.id, l.tenant_id, l.version, l.company_name, l.contact_name, l.title, l.email, l.phone, l.source, l.status, l.estimated_amount, l.notes, l.owner_id, u.name as owner_name from rock.lead l join rock.app_user u on u.id = l.owner_id where l.tenant_id = $1 and l.archived_at is null and ${ownerVisiblePredicate('l.owner_id', '$1', '$2')} order by l.created_at, l.id`, [ctx.tenantId, ctx.userId])).rows;
  const rows = raw.map((r) => {
    const values = { id: str(r.id), company_name: str(r.company_name), contact_name: str(r.contact_name), title: str(r.title), email: str(r.email), phone: str(r.phone), source: str(r.source), status: str(r.status), estimated_amount: num(r.estimated_amount), notes: str(r.notes), owner_id: str(r.owner_id) };
    const p = projectExportRow(ctx, 'Lead', r, values);
    if (!p) throw new HttpError(403, 'このリードを読む権限がありません。', 'NO_GRANT');
    return { ...p, owner_name: r.owner_name };
  });
  return { columns, rows };
}

async function exportQuotes(q: Q, ctx: Ctx) {
  const readable = new Set(check(ctx, 'Quote', 'read').fields);
  const columns: ExportColumn[] = [];
  const add = (key: string, ok: boolean, numeric = false) => { if (ok) columns.push({ key, numeric }); };
  add('id', readable.has('id'));
  add('quote_number', readable.has('quote_number'));
  add('deal_name', readable.has('deal_id'));
  add('title', readable.has('title'));
  add('status', readable.has('status'));
  add('valid_until', readable.has('valid_until'));
  add('notes', readable.has('notes'));
  add('subtotal', readable.has('subtotal'), true);
  add('discount_total', readable.has('discount_total'), true);
  add('total', readable.has('total'), true);
  add('requires_approval', readable.has('requires_approval'));
  add('content_revision', readable.has('content_revision'));
  const raw = (await q(`with ${VISIBLE_DEALS} select q.id, q.tenant_id, q.version, q.deal_id, q.quote_number, q.title, q.status, q.valid_until, q.notes, q.subtotal, q.discount_total, q.total, q.requires_approval, q.content_revision, q.created_by, v.name as deal_name from rock.quote q join v on v.id = q.deal_id where q.tenant_id = $1 order by q.created_at, q.id`, [ctx.tenantId, ctx.userId])).rows;
  const rows = raw.map((r) => {
    const values = { id: str(r.id), deal_id: str(r.deal_id), quote_number: str(r.quote_number), title: str(r.title), status: str(r.status), valid_until: r.valid_until ? String(r.valid_until) : '', notes: str(r.notes), subtotal: num(r.subtotal), discount_total: num(r.discount_total), total: num(r.total), requires_approval: Boolean(r.requires_approval), content_revision: num(r.content_revision), created_by: str(r.created_by) };
    const p = projectExportRow(ctx, 'Quote', r, values);
    if (!p) throw new HttpError(403, 'この見積を読む権限がありません。', 'NO_GRANT');
    return { ...p, deal_name: r.deal_name };
  });
  return { columns, rows };
}

const EXPORT_SPECS: Record<string, { type: AccessType; run: (q: Q, ctx: Ctx) => Promise<{ columns: ExportColumn[]; rows: Record<string, unknown>[] }> }> = {
  deals: { type: 'Deal', run: exportDeals },
  accounts: { type: 'Account', run: exportAccounts },
  contacts: { type: 'Contact', run: exportContacts },
  leads: { type: 'Lead', run: exportLeads },
  quotes: { type: 'Quote', run: exportQuotes },
};
const EXPORT_OBJECT: Record<string, CustomObjectType | undefined> = { deals: 'deal', accounts: 'account', contacts: 'contact', leads: 'lead', quotes: undefined };
const EXPORT_JP_LABELS: Record<string, Record<string, string>> = {
  deals: { id: 'ID', name: '商談名', account_name: '取引先名', owner_name: '担当者', stage: 'ステージ', amount: '金額（円）', close_date: '完了予定日', next_step: '次の一手', primary_contact_id: '主な担当者ID', lost_reason: '失注理由', management_note: '上長メモ' },
  accounts: { id: 'ID', name: '取引先名', industry: '業種', website: 'Webサイト', phone: '電話番号', address: '所在地', description: '説明', owner_name: '担当者' },
  contacts: { id: 'ID', account_name: '取引先名', name: '氏名', title: '役職', department: '部署', email: 'メールアドレス', phone: '電話番号', mobile: '携帯電話', is_primary: '主担当', owner_name: '担当者' },
  leads: { id: 'ID', company_name: '会社名', contact_name: '担当者名', title: '役職', email: 'メールアドレス', phone: '電話番号', source: '流入元', status: 'ステータス', estimated_amount: '見積金額（円）', notes: 'メモ', owner_name: '担当者' },
  quotes: { id: 'ID', quote_number: '見積番号', deal_name: '商談名', title: '件名', status: 'ステータス', valid_until: '有効期限', notes: '備考', subtotal: '小計', discount_total: '値引き合計', total: '合計', requires_approval: '承認必須', content_revision: '内容版' },
};

// ============================================================================
// Lead CSV import
// ============================================================================
const IMPORT_HEADERS = ['companyName', 'contactName', 'title', 'email', 'phone', 'source', 'status', 'estimatedAmount', 'notes'] as const;
type ImportHeader = (typeof IMPORT_HEADERS)[number];
const HEADER_LOOKUP = new Map<string, ImportHeader>(IMPORT_HEADERS.map((h) => [h.toLowerCase(), h]));
const LEAD_SOURCES = ['web', 'referral', 'event', 'outbound', 'phone', 'other'] as const;
const IMPORT_STATUSES = ['new', 'working', 'qualified', 'unqualified'] as const;
const MAX_IMPORT_ROWS = 2500;
const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const LEAD_INSERT_BATCH_SIZE = 500;
const LEAD_MAX_RETURNED_ERRORS = 200;
const LEAD_MAX_PRIOR_KEYS = 60_000;
const LEAD_HASH_KEY_RE = /^[0-9a-f]{24}$/;
const hashLeadKey = (raw: string): string => createHash('sha256').update(raw).digest('hex').slice(0, 24);

export class CsvFormatError extends Error {
  line: number;
  constructor(line: number, message: string) { super(message); this.line = line; }
}

/** Strict RFC4180 parser: quoted commas/newlines/escaped quotes, CRLF/LF/CR record terminators. */
export function parseCsvRecords(text: string): { line: number; fields: string[] }[] {
  const records: { line: number; fields: string[] }[] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let afterQuote = false;
  let line = 1;
  let recordLine = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { inQuotes = false; afterQuote = true; }
      } else {
        if (ch === '\n') line++;
        else if (ch === '\r' && text[i + 1] !== '\n') line++;
        field += ch;
      }
      continue;
    }
    if (afterQuote) {
      if (ch === ',') { row.push(field); field = ''; afterQuote = false; continue; }
      if (ch === '\r' || ch === '\n') {
        row.push(field); field = ''; afterQuote = false;
        records.push({ line: recordLine, fields: row });
        row = [];
        if (ch === '\r' && text[i + 1] === '\n') i++;
        line++; recordLine = line;
        continue;
      }
      throw new CsvFormatError(recordLine, '引用符の後に区切り文字以外の文字があります。');
    }
    if (ch === '"') {
      if (field.length === 0) { inQuotes = true; continue; }
      throw new CsvFormatError(recordLine, '引用符の位置が正しくありません。');
    }
    if (ch === ',') { row.push(field); field = ''; continue; }
    if (ch === '\r' || ch === '\n') {
      if (field.length > 0 || row.length > 0) {
        row.push(field);
        records.push({ line: recordLine, fields: row });
        row = [];
      }
      field = '';
      if (ch === '\r' && text[i + 1] === '\n') i++;
      line++; recordLine = line;
      continue;
    }
    field += ch;
  }
  if (inQuotes) throw new CsvFormatError(recordLine, '引用符が閉じられていません。');
  if (afterQuote || field.length > 0 || row.length > 0) { row.push(field); records.push({ line: recordLine, fields: row }); }
  return records;
}

function parseLeadCsv(csv: string): { columns: ImportHeader[]; rows: { row: number; fields: string[] }[] } {
  let records: { line: number; fields: string[] }[];
  try { records = parseCsvRecords(csv); }
  catch (e) {
    if (e instanceof CsvFormatError) throw new HttpError(422, 'CSVの形式が正しくありません。');
    throw e;
  }
  // Blank lines carry no data; everything else is a record (header first).
  const nonEmpty = records.filter((r) => !(r.fields.length === 1 && r.fields[0].trim() === ''));
  if (!nonEmpty.length) throw new HttpError(422, 'CSVのヘッダー行がありません。');
  const header = nonEmpty[0].fields.map((h) => h.trim());
  if (!header.length || header.every((h) => !h)) throw new HttpError(422, 'CSVのヘッダー行がありません。');
  const columns: ImportHeader[] = [];
  const seen = new Set<ImportHeader>();
  for (let i = 0; i < header.length; i++) {
    const raw = header[i];
    const canon = HEADER_LOOKUP.get(raw.toLowerCase());
    if (!canon) throw new HttpError(422, 'CSVのヘッダーに使用できない項目が含まれています。');
    if (seen.has(canon)) throw new HttpError(422, 'CSVのヘッダーが重複しています。');
    seen.add(canon); columns.push(canon);
  }
  if (!seen.has('companyName')) throw new HttpError(422, 'CSVに必須のヘッダー companyName がありません。');
  const rows = nonEmpty.slice(1).map((r, i) => ({ row: i + 2, fields: r.fields }));
  return { columns, rows };
}

type LeadImportValue = { companyName: string; contactName: string; title: string; email: string; phone: string; source: string; status: string; estimatedAmount: number; notes: string };
type ExistingLead = { email: string | null; company: string | null; contact: string | null };
type DupSets = { emails: Set<string>; companies: Set<string>; pairs: Set<string> };

const AMOUNT_ERROR = '見積金額は 0〜1,000,000,000,000 の整数で入力してください。';

function validateImportRow(fields: string[], columns: ImportHeader[]): { ok: true; value: LeadImportValue } | { ok: false; message: string } {
  if (fields.length !== columns.length) return { ok: false, message: `列数がヘッダーと一致しません（${fields.length}列ありますが、ヘッダーは${columns.length}列です）。` };
  if (fields.some((f) => f.includes('\u0000'))) return { ok: false, message: '使用できない文字が含まれています。' };
  const idx = new Map<ImportHeader, number>();
  columns.forEach((c, i) => idx.set(c, i));
  const get = (name: ImportHeader) => { const i = idx.get(name); return i === undefined ? '' : (fields[i] ?? ''); };
  const msgs: string[] = [];
  const companyName = get('companyName').trim();
  if (!companyName) msgs.push('会社名を入力してください。');
  else if (companyName.length > 120) msgs.push('会社名は120文字までです。');
  const contactName = get('contactName').trim();
  if (contactName.length > 100) msgs.push('担当者名は100文字までです。');
  const title = get('title').trim();
  if (title.length > 100) msgs.push('役職は100文字までです。');
  const email = get('email').trim().toLowerCase();
  if (email.length > 254) msgs.push('メールアドレスは254文字までです。');
  else if (email && !EMAIL_RE.test(email)) msgs.push('メールアドレスの形式が正しくありません。');
  const phone = get('phone').trim();
  if (phone.length > 40) msgs.push('電話番号は40文字までです。');
  const notes = get('notes').trim();
  if (notes.length > 4000) msgs.push('メモは4000文字までです。');
  const source = get('source').trim() || 'other';
  if (!(LEAD_SOURCES as readonly string[]).includes(source)) msgs.push('流入元が正しくありません。');
  const status = get('status').trim() || 'new';
  if (!(IMPORT_STATUSES as readonly string[]).includes(status)) msgs.push('ステータスが正しくありません。');
  const amountRaw = get('estimatedAmount').trim();
  let estimatedAmount = 0;
  if (amountRaw !== '') {
    if (!/^\d+$/.test(amountRaw)) msgs.push(AMOUNT_ERROR);
    else {
      const n = Number(amountRaw);
      if (!Number.isSafeInteger(n) || n > 1e12) msgs.push(AMOUNT_ERROR);
      else estimatedAmount = n;
    }
  }
  if (msgs.length) return { ok: false, message: msgs.join(' ') };
  return { ok: true, value: { companyName, contactName, title, email, phone, source, status, estimatedAmount, notes } };
}

function makeDupSets(existing: ExistingLead[]): DupSets {
  const emails = new Set<string>(); const companies = new Set<string>(); const pairs = new Set<string>();
  for (const r of existing) {
    if (r.email) emails.add(r.email);
    if (r.company) { companies.add(r.company); pairs.add(r.company + '\u0000' + (r.contact ?? '')); }
  }
  return { emails, companies, pairs };
}

// Duplicate = non-empty email match, OR company+contact match; an incoming row without a contact matches on company alone.
function isDuplicateLeads(sets: DupSets, company: string, contact: string, email: string): boolean {
  if (email && sets.emails.has(email)) return true;
  if (contact === '') return sets.companies.has(company);
  return sets.pairs.has(company + '\u0000' + contact);
}

function planImport(rows: { row: number; fields: string[] }[], columns: ImportHeader[], sets: DupSets) {
  const errors: { row: number; message: string }[] = [];
  const accepted: LeadImportValue[] = [];
  for (const rec of rows) {
    const checked = validateImportRow(rec.fields, columns);
    if (!checked.ok) { errors.push({ row: rec.row, message: checked.message }); continue; }
    const lead = checked.value;
    const company = lead.companyName.toLowerCase(); const contact = lead.contactName.toLowerCase();
    if (isDuplicateLeads(sets, company, contact, lead.email)) continue;
    if (lead.email) sets.emails.add(lead.email);
    sets.companies.add(company);
    sets.pairs.add(company + '\u0000' + contact);
    accepted.push(lead);
  }
  return { errors, accepted };
}

// ============================================================================
// Routes
// ============================================================================
type SearchHit = { type: 'deal' | 'account' | 'contact' | 'lead'; id: string; title: string; subtitle: string };

export function mountAdmin(app: Hono<AppEnv>, db: Db): void {
  // ---- custom field definitions
  app.get('/custom-fields', async (c) => {
    const ctx = c.var.ctx;
    const rawType = c.req.query('objectType');
    const rows = await db.read(async (q) => {
      if (rawType !== undefined && rawType !== '') {
        const objectType = CUSTOM_OBJECT_TYPES.find((t) => t === rawType);
        if (!objectType) throw bad('対象オブジェクトの指定が正しくありません。');
        return (await q(`select ${DEF_COLS} from rock.custom_field_def where tenant_id = $1 and object_type = $2 order by sort, key, id`, [ctx.tenantId, objectType])).rows;
      }
      return (await q(`select ${DEF_COLS} from rock.custom_field_def where tenant_id = $1 order by object_type, sort, key, id`, [ctx.tenantId])).rows;
    });
    return c.json(rows);
  });

  app.post('/custom-fields', async (c) => {
    const ctx = c.var.ctx;
    if (!ctx.isAdmin) {
      await recordDenied(db, ctx, 'custom_field.create', 'custom_field', '', { reason: 'NOT_ADMIN' });
      const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
      err.denialAudited = true;
      throw err;
    }
    const b = only(await readJson(c), ['objectType', 'key', 'label', 'type', 'options', 'required', 'sort', 'active']);
    const objectType = CUSTOM_OBJECT_TYPES.find((t) => t === b.objectType);
    if (!objectType) throw bad('対象オブジェクトの指定が正しくありません。');
    const key = parseKey(b.key);
    const label = parseLabel(b.label);
    const fieldType = CUSTOM_FIELD_TYPES.find((t) => t === b.type);
    if (!fieldType) throw bad('項目の種類の指定が正しくありません。');
    const options = parseOptions(b.options, fieldType, true);
    const required = b.required === undefined ? false : bool(b.required, '必須');
    const active = b.active === undefined ? true : bool(b.active, '有効');
    const sort = b.sort === undefined ? 0 : parseSort(b.sort);
    const row = await db.write(async (q) => {
      let ins: any;
      try {
        ins = (await q(`insert into rock.custom_field_def (tenant_id, object_type, key, label, type, options, required, active, sort) values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9) returning ${DEF_COLS}`, [ctx.tenantId, objectType, key, label, fieldType, JSON.stringify(options), required, active, sort])).rows[0];
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw new HttpError(409, '同じキーのカスタム項目がすでに存在します。');
        throw e;
      }
      await recordAudit(q, ctx, { action: 'custom_field.create', objectType: 'custom_field', objectId: ins.id, detail: { objectType, key } });
      await emitEvent(q, ctx, { type: 'custom_field.created', aggregateType: 'custom_field', aggregateId: ins.id, payload: { objectType, key } });
      return ins;
    });
    return c.json(row, 201);
  });

  app.patch('/custom-fields/:id', async (c) => {
    const ctx = c.var.ctx;
    if (!ctx.isAdmin) {
      await recordDenied(db, ctx, 'custom_field.update', 'custom_field', c.req.param('id'), { reason: 'NOT_ADMIN' });
      const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
      err.denialAudited = true;
      throw err;
    }
    const id = requireId(c.req.param('id'), DEFINITION_NOT_FOUND);
    const b = only(await readJson(c), ['revision', 'label', 'options', 'required', 'active', 'sort']);
    if (typeof b.revision !== 'number' || !Number.isSafeInteger(b.revision)) throw bad('revisionを指定してください。');
    const revision = b.revision;
    const row = await db.write(async (q) => {
      const cur = (await q(`select ${DEF_COLS} from rock.custom_field_def where id = $1 and tenant_id = $2 for update`, [id, ctx.tenantId])).rows[0] as CustomFieldDef | undefined;
      if (!cur) throw new HttpError(404, DEFINITION_NOT_FOUND);
      if (cur.revision !== revision) throw new HttpError(409, STALE_DEFINITION);
      const label = b.label === undefined ? cur.label : parseLabel(b.label);
      const options = b.options === undefined ? (Array.isArray(cur.options) ? cur.options : []) : parseOptions(b.options, cur.type, true);
      const required = b.required === undefined ? cur.required : bool(b.required, '必須');
      const active = b.active === undefined ? cur.active : bool(b.active, '有効');
      const sort = b.sort === undefined ? cur.sort : parseSort(b.sort);
      const next = (await q(`update rock.custom_field_def set label = $3, options = $4::jsonb, required = $5, active = $6, sort = $7, revision = revision + 1, updated_at = now() where id = $1 and tenant_id = $2 and revision = $8 returning ${DEF_COLS}`, [id, ctx.tenantId, label, JSON.stringify(options), required, active, sort, revision])).rows[0];
      if (!next) throw new HttpError(409, STALE_DEFINITION);
      const fields: string[] = [];
      if (label !== cur.label) fields.push('label');
      if (JSON.stringify(options) !== JSON.stringify(cur.options ?? [])) fields.push('options');
      if (required !== cur.required) fields.push('required');
      if (active !== cur.active) fields.push('active');
      if (sort !== cur.sort) fields.push('sort');
      await recordAudit(q, ctx, { action: 'custom_field.update', objectType: 'custom_field', objectId: id, detail: { objectType: cur.object_type, key: cur.key, fields } });
      await emitEvent(q, ctx, { type: 'custom_field.updated', aggregateType: 'custom_field', aggregateId: id, payload: { objectType: cur.object_type, key: cur.key, fields } });
      return next;
    });
    return c.json(row);
  });

  app.post('/custom-fields/:id/archive', async (c) => {
    const ctx = c.var.ctx;
    if (!ctx.isAdmin) {
      await recordDenied(db, ctx, 'custom_field.archive', 'custom_field', c.req.param('id'), { reason: 'NOT_ADMIN' });
      const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
      err.denialAudited = true;
      throw err;
    }
    const id = requireId(c.req.param('id'), DEFINITION_NOT_FOUND);
    const b = only(await readJson(c), ['revision']);
    if (typeof b.revision !== 'number' || !Number.isSafeInteger(b.revision)) throw bad('revisionを指定してください。');
    const revision = b.revision;
    const row = await db.write(async (q) => {
      const cur = (await q(`select ${DEF_COLS} from rock.custom_field_def where id = $1 and tenant_id = $2 for update`, [id, ctx.tenantId])).rows[0] as CustomFieldDef | undefined;
      if (!cur) throw new HttpError(404, DEFINITION_NOT_FOUND);
      if (cur.revision !== revision) throw new HttpError(409, STALE_DEFINITION);
      const next = (await q(`update rock.custom_field_def set active = false, revision = revision + 1, updated_at = now() where id = $1 and tenant_id = $2 and revision = $3 returning ${DEF_COLS}`, [id, ctx.tenantId, revision])).rows[0];
      if (!next) throw new HttpError(409, STALE_DEFINITION);
      await recordAudit(q, ctx, { action: 'custom_field.archive', objectType: 'custom_field', objectId: id, detail: { objectType: cur.object_type, key: cur.key } });
      await emitEvent(q, ctx, { type: 'custom_field.archived', aggregateType: 'custom_field', aggregateId: id, payload: { objectType: cur.object_type, key: cur.key } });
      return next;
    });
    return c.json(row);
  });

  // ---- audit log
  app.get('/audit', async (c) => c.json(await listAudit(db, c.var.ctx, {
    limit: c.req.query('limit'), action: c.req.query('action'), outcome: c.req.query('outcome'),
    objectType: c.req.query('objectType'), objectId: c.req.query('objectId'),
    authMethod: c.req.query('authMethod'), tokenId: c.req.query('tokenId'),
  })));
  app.get('/audit/export', async (c) => {
    const rows = await listAudit(db, c.var.ctx, {
      limit: c.req.query('limit') ?? '500', action: c.req.query('action'), outcome: c.req.query('outcome'),
      objectType: c.req.query('objectType'), objectId: c.req.query('objectId'),
      authMethod: c.req.query('authMethod'), tokenId: c.req.query('tokenId'),
    });
    const columns: ExportColumn[] = [
      { key: 'id', numeric: true },
      { key: 'occurred_at' },
      { key: 'actor_id' },
      { key: 'actor_name' },
      { key: 'actor_label' },
      { key: 'auth_method' },
      { key: 'token_id' },
      { key: 'token_name' },
      { key: 'token_owner_name' },
      { key: 'token_created_by_name' },
      { key: 'ai_worker_id' },
      { key: 'ai_worker_name' },
      { key: 'run_id' },
      { key: 'action' },
      { key: 'object_type' },
      { key: 'object_id' },
      { key: 'outcome' },
      { key: 'detail' },
    ];
    const formatted = rows.map((r) => ({
      ...r,
      id: Number(r.id),
      detail: r.detail ? JSON.stringify(r.detail) : '',
    }));
    const csv = toCsv(columns, formatted, { bom: true });
    return c.body(csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="audit-log.csv"',
      'Cache-Control': 'no-store',
    });
  });

  // ---- admin: users (active and inactive)
  app.get('/admin/users', async (c) => {
    const ctx = c.var.ctx;
    assertAdmin(ctx);
    const rows = await db.read(async (q) => (await q(
      `select u.id, u.name, r.name as role, u.email, u.active, r.is_admin from rock.app_user u join rock.sales_role r on r.id = u.role_id where u.tenant_id = $1 order by u.sort, u.id`,
      [ctx.tenantId])).rows);
    return c.json(rows);
  });

  // ---- cross-object search (visible rows, readable fields only, max 20 per object)
  app.get('/search', async (c) => {
    const ctx = c.var.ctx;
    const term = (c.req.query('q') ?? '').trim();
    if (term.length < 1 || term.length > 50) throw bad('検索語は1〜50文字で入力してください。');
    // Escape LIKE wildcards (and the escape character itself) so % and _ are matched literally.
    const pattern = '%' + term.replace(/[!%_]/g, '!$&') + '%';
    const result = await db.read(async (q) => {
      const deals: SearchHit[] = [];
      const dealDec = check(ctx, 'Deal', 'read');
      if (dealDec.allow && dealDec.fields.includes('name')) {
        const dealClauses = ['name ilike $3 escape \'!\''];
        if (dealDec.fields.includes('account_id')) dealClauses.push('account_name ilike $3 escape \'!\'');
        if (dealDec.fields.includes('owner_id')) dealClauses.push('owner_name ilike $3 escape \'!\'');
        const dealsRaw = (await q(`with ${VISIBLE_DEALS} select id, version, name, account_id, account_name, owner_id, owner_name, stage, amount, close_date, next_step, primary_contact_id, lost_reason, management_note from v where ${dealClauses.join(' or ')} order by close_date, id limit 20`, [ctx.tenantId, ctx.userId, pattern])).rows;
        for (const r of dealsRaw) {
          const p = projectRow(ctx, 'Deal', { id: String(r.id), version: Number(r.version), tenant_id: ctx.tenantId }, dealAccessValues(r));
          if (!p || typeof p.name !== 'string') continue;
          const sub = [p.account_id ? r.account_name : '', p.owner_id ? r.owner_name : ''].filter(Boolean).join(' / ');
          deals.push({ type: 'deal', id: String(p.id ?? r.id), title: p.name, subtitle: sub });
        }
      }
      const accounts: SearchHit[] = [];
      const accountDec = check(ctx, 'Account', 'read');
      if (accountDec.allow && accountDec.fields.includes('name')) {
        const accountClauses = ['a.name ilike $2 escape \'!\''];
        if (accountDec.fields.includes('industry')) accountClauses.push('a.industry ilike $2 escape \'!\'');
        if (accountDec.fields.includes('website')) accountClauses.push('a.website ilike $2 escape \'!\'');
        const accountsRaw = (await q(`select a.id, a.version, a.name, a.industry, a.website, a.phone, a.address, a.description, a.owner_id, u.name as owner_name from rock.account a join rock.app_user u on u.id = a.owner_id where a.tenant_id = $1 and a.archived_at is null and (${accountClauses.join(' or ')}) order by a.name, a.id limit 20`, [ctx.tenantId, pattern])).rows;
        for (const r of accountsRaw) {
          const p = projectRow(ctx, 'Account', { id: String(r.id), version: Number(r.version), tenant_id: ctx.tenantId }, { id: String(r.id), name: String(r.name), industry: String(r.industry ?? ''), website: String(r.website ?? ''), phone: String(r.phone ?? ''), address: String(r.address ?? ''), description: String(r.description ?? ''), owner_id: String(r.owner_id) });
          if (!p || typeof p.name !== 'string') continue;
          const sub = [typeof p.industry === 'string' ? p.industry : '', 'owner_id' in p ? r.owner_name : ''].filter(Boolean).join(' / ');
          accounts.push({ type: 'account', id: String(p.id ?? r.id), title: p.name, subtitle: sub });
        }
      }
      const contacts: SearchHit[] = [];
      const contactDec = check(ctx, 'Contact', 'read');
      if (contactDec.allow && contactDec.fields.includes('name')) {
        const contactClauses = ['c.name ilike $3 escape \'!\''];
        if (contactDec.fields.includes('email')) contactClauses.push('c.email ilike $3 escape \'!\'');
        if (contactDec.fields.includes('phone')) contactClauses.push('c.phone ilike $3 escape \'!\'');
        if (contactDec.fields.includes('account_id')) contactClauses.push('a.name ilike $3 escape \'!\'');
        const contactsRaw = (await q(`select c.id, c.version, c.account_id, c.name, c.title, c.department, c.email, c.phone, c.mobile, c.is_primary, c.owner_id, a.name as account_name from rock.contact c join rock.account a on a.id = c.account_id where c.tenant_id = $1 and c.archived_at is null and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')} and (${contactClauses.join(' or ')}) order by c.name, c.id limit 20`, [ctx.tenantId, ctx.userId, pattern])).rows;
        for (const r of contactsRaw) {
          const p = projectRow(ctx, 'Contact', { id: String(r.id), version: Number(r.version), tenant_id: ctx.tenantId }, { id: String(r.id), account_id: String(r.account_id), name: String(r.name), title: String(r.title ?? ''), department: String(r.department ?? ''), email: String(r.email ?? ''), phone: String(r.phone ?? ''), mobile: String(r.mobile ?? ''), is_primary: Boolean(r.is_primary), owner_id: String(r.owner_id), reports_to_contact_id: '' });
          if (!p || typeof p.name !== 'string') continue;
          const sub = [p.account_id ? r.account_name : '', typeof p.email === 'string' ? p.email : ''].filter(Boolean).join(' / ');
          contacts.push({ type: 'contact', id: String(p.id ?? r.id), title: p.name, subtitle: sub });
        }
      }
      const leads: SearchHit[] = [];
      const leadDec = check(ctx, 'Lead', 'read');
      if (leadDec.allow && leadDec.fields.includes('company_name')) {
        const leadClauses = ['l.company_name ilike $3 escape \'!\''];
        if (leadDec.fields.includes('contact_name')) leadClauses.push('l.contact_name ilike $3 escape \'!\'');
        if (leadDec.fields.includes('email')) leadClauses.push('l.email ilike $3 escape \'!\'');
        const leadsRaw = (await q(`select l.id, l.version, l.company_name, l.contact_name, l.title, l.email, l.phone, l.source, l.status, l.estimated_amount, l.notes, l.owner_id from rock.lead l where l.tenant_id = $1 and l.archived_at is null and ${ownerVisiblePredicate('l.owner_id', '$1', '$2')} and (${leadClauses.join(' or ')}) order by l.updated_at desc, l.id limit 20`, [ctx.tenantId, ctx.userId, pattern])).rows;
        for (const r of leadsRaw) {
          const p = projectRow(ctx, 'Lead', { id: String(r.id), version: Number(r.version), tenant_id: ctx.tenantId }, { id: String(r.id), company_name: String(r.company_name), contact_name: String(r.contact_name ?? ''), title: String(r.title ?? ''), email: String(r.email ?? ''), phone: String(r.phone ?? ''), source: String(r.source), status: String(r.status), estimated_amount: Number(r.estimated_amount), notes: String(r.notes ?? ''), owner_id: String(r.owner_id) });
          if (!p || typeof p.company_name !== 'string') continue;
          const sub = [typeof p.contact_name === 'string' ? p.contact_name : '', typeof p.email === 'string' ? p.email : ''].filter(Boolean).join(' / ');
          leads.push({ type: 'lead', id: String(p.id ?? r.id), title: p.company_name, subtitle: sub });
        }
      }
      return { deals, accounts, contacts, leads };
    });
    return c.json(result);
  });

  // ---- CSV export
  app.get('/exports/:resource/enhanced', async (c) => {
    const ctx = c.var.ctx;
    const resource = c.req.param('resource');
    const spec = Object.prototype.hasOwnProperty.call(EXPORT_SPECS, resource) ? EXPORT_SPECS[resource] : undefined;
    if (!spec) throw new HttpError(404, 'エクスポート対象が見つかりません。');
    try { assertAllowed(ctx, spec.type, 'export'); }
    catch (e) { if (e instanceof HttpError) { await recordDenied(db, ctx, 'export.create', 'export', '', { resource, reason: e.code ?? 'NO_GRANT' }); e.denialAudited = true; } throw e; }
    if (!check(ctx, spec.type, 'read').allow) {
      await recordDenied(db, ctx, 'export.create', 'export', '', { resource, reason: 'NO_GRANT' });
      const err = new HttpError(403, 'この操作を行う権限がありません。', 'NO_GRANT');
      err.denialAudited = true;
      throw err;
    }
    const csv = await db.write(async (q) => {
      const { columns, rows } = await spec.run(q, ctx);
      const labels = EXPORT_JP_LABELS[resource] ?? {};
      const enhanced: ExportColumn[] = columns.map((col) => ({ key: col.key, label: labels[col.key] ?? col.key, numeric: col.numeric }));
      const objectType = EXPORT_OBJECT[resource];
      if (objectType) {
        const defs = (await customFieldDefs(q, ctx.tenantId, objectType)).filter((d) => d.active);
        if (defs.length) {
          const ids = rows.map((r) => String(r.id ?? '')).filter(Boolean);
          const customBy = new Map<string, Record<string, unknown>>();
          if (ids.length) {
            const raw = await q('select id, custom from rock.' + objectType + ' where tenant_id = $1 and id = any($2::uuid[])', [ctx.tenantId, ids]);
            for (const r of raw.rows) customBy.set(String(r.id), (r.custom ?? {}) as Record<string, unknown>);
          }
          for (const d of defs) {
            const key = 'custom_' + d.key; enhanced.push({ key, label: d.label });
            for (const row of rows) {
              const cv = customBy.get(String(row.id))?.[d.key];
              row[key] = cv === undefined || cv === null ? '' : typeof cv === 'boolean' ? (cv ? 'true' : 'false') : Array.isArray(cv) ? cv.join(',') : String(cv);
            }
          }
        }
      }
      const body = toCsv(enhanced, rows, { bom: true });
      await recordAudit(q, ctx, { action: 'export.create', objectType: 'export', objectId: '', outcome: 'success', detail: { resource, row_count: rows.length, format: 'enhanced' } });
      await emitEvent(q, ctx, { type: 'export.created', aggregateType: 'export', aggregateId: resource, payload: { resource, row_count: rows.length, format: 'enhanced' } });
      return body;
    });
    return c.body(csv, 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="' + resource + '-enhanced.csv"' });
  });

  app.get('/exports/:resource', async (c) => {
    const ctx = c.var.ctx;
    const resource = c.req.param('resource');
    const spec = Object.prototype.hasOwnProperty.call(EXPORT_SPECS, resource) ? EXPORT_SPECS[resource] : undefined;
    if (!spec) throw new HttpError(404, 'エクスポート対象が見つかりません。');
    try {
      assertAllowed(ctx, spec.type, 'export');
    } catch (e) {
      if (e instanceof HttpError) { await recordDenied(db, ctx, 'export.create', 'export', '', { resource, reason: e.code ?? 'NO_GRANT' }); e.denialAudited = true; }
      throw e;
    }
    if (!check(ctx, spec.type, 'read').allow) {
      await recordDenied(db, ctx, 'export.create', 'export', '', { resource, reason: 'NO_GRANT' });
      const err = new HttpError(403, 'この操作を行う権限がありません。', 'NO_GRANT');
      err.denialAudited = true;
      throw err;
    }
    const csv = await db.write(async (q) => {
      const { columns, rows } = await spec.run(q, ctx);
      const body = toCsv(columns, rows);
      await recordAudit(q, ctx, { action: 'export.create', objectType: 'export', objectId: '', outcome: 'success', detail: { resource, row_count: rows.length } });
      await emitEvent(q, ctx, { type: 'export.created', aggregateType: 'export', aggregateId: resource, payload: { resource, row_count: rows.length } });
      return body;
    });
    return c.body(csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${resource}.csv"`,
    });
  });

  // ---- lead CSV import
  app.post('/imports/leads', async (c) => {
    const ctx = c.var.ctx;
    try {
      assertAllowed(ctx, 'Lead', 'import');
    } catch (e) {
      if (e instanceof HttpError) { await recordDenied(db, ctx, 'lead.import', 'lead', '', { reason: e.code ?? 'NO_GRANT' }); e.denialAudited = true; }
      throw e;
    }
    const b = only(await readJson(c), ['csv', 'dryRun', 'trackDuplicates', 'priorKeys']);
    if (typeof b.csv !== 'string') throw bad('CSVデータを入力してください。');
    if (b.dryRun !== undefined && typeof b.dryRun !== 'boolean') throw bad('dryRunは true か false で指定してください。');
    const dryRun = b.dryRun === true;
    if (b.trackDuplicates !== undefined && typeof b.trackDuplicates !== 'boolean') {
      throw bad('trackDuplicatesは true か false で指定してください。');
    }
    const trackDuplicates = b.trackDuplicates === true;
    if ((trackDuplicates || b.priorKeys !== undefined) && !dryRun) {
      throw bad('trackDuplicates / priorKeys は dryRun 時のみ指定できます。');
    }
    let priorKeys: string[] = [];
    if (b.priorKeys !== undefined) {
      if (!Array.isArray(b.priorKeys) || b.priorKeys.length > LEAD_MAX_PRIOR_KEYS || !b.priorKeys.every((k) => typeof k === 'string' && LEAD_HASH_KEY_RE.test(k))) {
        throw bad('priorKeys の形式が正しくありません。');
      }
      priorKeys = b.priorKeys;
    }
    let csv = b.csv;
    if (csv.charCodeAt(0) === 0xFEFF) csv = csv.slice(1);
    if (Buffer.byteLength(csv, 'utf8') > MAX_IMPORT_BYTES) throw new HttpError(413, 'CSVが大きすぎます。2MB以内にしてください。');
    if (!csv.trim()) throw bad('CSVデータを入力してください。');
    const parsed = parseLeadCsv(csv);
    if (parsed.rows.length > MAX_IMPORT_ROWS) throw bad('CSVのデータ行は2,500行までです。');
    const run = async (q: Q) => {
      if (!dryRun) {
        await q('select pg_advisory_xact_lock(hashtext($1))', [`rock:import:${ctx.tenantId}:leads`]);
        await q("set local statement_timeout = '30000'");
      }
      // Duplicate detection covers every non-archived lead in the tenant, plus rows accepted earlier in this file (and prior dry-run chunks when supplied).
      const existing = (await q(`select lower(email) as email, lower(company_name) as company, lower(contact_name) as contact from rock.lead where tenant_id = $1 and archived_at is null`, [ctx.tenantId])).rows as ExistingLead[];
      const hashedSet = new Set<string>();
      for (const r of existing) {
        if (r.email) hashedSet.add(hashLeadKey('e:' + r.email));
        if (r.company) {
          hashedSet.add(hashLeadKey('c:' + r.company));
          hashedSet.add(hashLeadKey('p:' + r.company + '\u0000' + (r.contact ?? '')));
        }
      }
      for (const pk of priorKeys) hashedSet.add(pk);
      const errors: { row: number; message: string }[] = [];
      const accepted: LeadImportValue[] = [];
      const acceptedKeys: string[] = [];
      for (const rec of parsed.rows) {
        const checked = validateImportRow(rec.fields, parsed.columns);
        if (!checked.ok) { errors.push({ row: rec.row, message: checked.message }); continue; }
        const lead = checked.value;
        const company = lead.companyName.toLowerCase();
        const contact = lead.contactName.toLowerCase();
        const emailHash = lead.email ? hashLeadKey('e:' + lead.email) : null;
        const companyHash = hashLeadKey('c:' + company);
        const pairHash = hashLeadKey('p:' + company + '\u0000' + contact);
        if ((emailHash && hashedSet.has(emailHash)) || (contact === '' ? hashedSet.has(companyHash) : hashedSet.has(pairHash))) {
          continue;
        }
        const added: string[] = [];
        if (emailHash && !hashedSet.has(emailHash)) { hashedSet.add(emailHash); added.push(emailHash); }
        if (!hashedSet.has(companyHash)) { hashedSet.add(companyHash); added.push(companyHash); }
        if (!hashedSet.has(pairHash)) { hashedSet.add(pairHash); added.push(pairHash); }
        if (dryRun && trackDuplicates) acceptedKeys.push(...added);
        accepted.push(lead);
      }
      if (!dryRun) {
        for (let i = 0; i < accepted.length; i += LEAD_INSERT_BATCH_SIZE) {
          const slice = accepted.slice(i, i + LEAD_INSERT_BATCH_SIZE);
          const ins = await q(
            `insert into rock.lead (tenant_id, company_name, contact_name, title, email, phone, source, status, estimated_amount, notes, owner_id)
             select $1::uuid, u.company_name, u.contact_name, u.title, u.email, u.phone, u.source, u.status, u.estimated_amount, u.notes, $2::uuid
             from unnest(
               $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::bigint[], $11::text[]
             ) as u(company_name, contact_name, title, email, phone, source, status, estimated_amount, notes)
             returning id`,
            [
              ctx.tenantId,
              ctx.userId,
              slice.map((l) => l.companyName),
              slice.map((l) => l.contactName),
              slice.map((l) => l.title),
              slice.map((l) => l.email),
              slice.map((l) => l.phone),
              slice.map((l) => l.source),
              slice.map((l) => l.status),
              slice.map((l) => String(l.estimatedAmount)),
              slice.map((l) => l.notes),
            ],
          );
          await emitEventsBatch(q, ctx, ins.rows.map((row) => ({
            type: 'lead.created',
            aggregateType: 'lead',
            aggregateId: String(row.id),
            payload: { source: 'import', ownerId: ctx.userId },
          })));
        }
      }
      const total = parsed.rows.length;
      const imported = accepted.length;
      const skipped = total - imported;
      if (!dryRun) {
        await recordAudit(q, ctx, { action: 'lead.import', objectType: 'lead', objectId: '', outcome: 'success', detail: { total, imported, skipped } });
        await emitEvent(q, ctx, { type: 'leads.imported', aggregateType: 'lead', aggregateId: ctx.userId, payload: { total, imported, skipped } });
      }
      const truncated = errors.length > LEAD_MAX_RETURNED_ERRORS ? errors.length - LEAD_MAX_RETURNED_ERRORS : 0;
      const returnedErrors = truncated ? errors.slice(0, LEAD_MAX_RETURNED_ERRORS) : errors;
      return {
        dryRun,
        total,
        imported,
        skipped,
        errors: returnedErrors,
        ...(truncated ? { errorsTruncated: truncated } : {}),
        ...(dryRun && trackDuplicates ? { acceptedKeys } : {}),
      };
    };
    const result = dryRun ? await db.read(run) : await db.write(run);
    return c.json({
      dryRun: result.dryRun,
      total: result.total,
      imported: result.imported,
      skipped: result.skipped,
      errors: result.errors,
      ...(result.errorsTruncated ? { errorsTruncated: result.errorsTruncated } : {}),
      ...(result.acceptedKeys ? { acceptedKeys: result.acceptedKeys } : {}),
    });
  });
}
