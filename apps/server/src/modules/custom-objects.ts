// Step 4b-2: Custom objects, typed fields (including lookup_account, lookup_deal),
// and safe read-only CEL formula fields powered by @marcbachmann/cel-js (MIT, zero eval/Function).
import { Environment } from '@marcbachmann/cel-js';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { type Ctx, HttpError, dealReadablePredicate, ownerVisiblePredicate } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import { readJson, requireId } from '../http.ts';
import { runWriteWithLockConflict } from '../lock-conflict.ts';
import { STANDARD_OBJECTS } from '../object-registry.ts';
import { bool, isUuid, oneOf, only, text, uuid } from '../validation.ts';

const OBJECT_KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;
const FIELD_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const RECORD_REF_RE = /\brecord\.([a-z][a-z0-9_]{0,39})\b/g;
const FORBIDDEN_FORMULA_RE = /\brecord\s*\[|\.(map|filter|all|exists|exists_one)\s*\(/i;

export const CUSTOM_OBJECT_FIELD_TYPES = [
  'text', 'textarea', 'number', 'integer', 'date', 'boolean', 'select',
  'lookup_account', 'lookup_deal', 'formula',
] as const;
export type CustomObjectFieldType = (typeof CUSTOM_OBJECT_FIELD_TYPES)[number];
export const FORMULA_RETURN_TYPES = ['number', 'text', 'boolean'] as const;
export type FormulaReturnType = (typeof FORMULA_RETURN_TYPES)[number];
export const VISIBILITY_SCOPES = ['tenant_wide', 'owner_hierarchy'] as const;

const MAX_OBJECTS_PER_TENANT = 20;
const MAX_FIELDS_PER_OBJECT = 40;
const MAX_FORMULA_LEN = 300;
const MAX_LIST_LIMIT = 200;

const RESERVED_OBJECT_KEYS = new Set<string>([
  ...Object.keys(STANDARD_OBJECTS),
  'deals', 'accounts', 'contacts', 'leads', 'tasks', 'quotes', 'products', 'contracts', 'cases', 'assets', 'admin', 'settings', 'custom',
]);

// Dedicated sandboxed CEL environment for pure read-only formula evaluation.
const formulaEnv = new Environment({
  unlistedVariablesAreDyn: true,
  limits: {
    maxDepth: 12,
    maxAstNodes: 60,
    maxListElements: 10,
    maxMapEntries: 10,
    maxCallArguments: 4,
  },
});

for (const [op, fn] of [
  ['+', (a: bigint | number, b: bigint | number) => Number(a) + Number(b)],
  ['-', (a: bigint | number, b: bigint | number) => Number(a) - Number(b)],
  ['*', (a: bigint | number, b: bigint | number) => Number(a) * Number(b)],
  ['/', (a: bigint | number, b: bigint | number) => {
    const denom = Number(b);
    if (denom === 0) throw new Error('division by zero');
    return Number(a) / denom;
  }],
  ['%', (a: bigint | number, b: bigint | number) => {
    const denom = Number(b);
    if (denom === 0) throw new Error('modulo by zero');
    return Number(a) % denom;
  }],
] as const) {
  formulaEnv.registerOperator(`int ${op} double`, fn);
  formulaEnv.registerOperator(`double ${op} int`, fn);
}
formulaEnv.registerOperator('double % double', (a: number, b: number) => {
  if (b === 0) throw new Error('modulo by zero');
  return a % b;
});

type ObjectDefRow = {
  id: string; key: string; label: string; plural_label: string; description: string;
  visibility_scope: 'tenant_wide' | 'owner_hierarchy'; active: boolean; revision: number;
  created_at: string; updated_at: string;
};
type FieldRow = {
  id: string; object_def_id: string; key: string; label: string; type: CustomObjectFieldType;
  options: string[]; formula_expr: string | null; formula_return_type: FormulaReturnType | null;
  required: boolean; active: boolean; sort: number; revision: number;
};

const OBJ_COLS = 'id, key, label, plural_label, description, visibility_scope, active, revision, created_at, updated_at';
const FIELD_COLS = 'id, object_def_id, key, label, type, options, formula_expr, formula_return_type, required, active, sort, revision';
const REC_COLS = 'r.id, r.object_def_id, r.name, r.owner_id, u.name as owner_name, r.values, r.version, r.archived_at, r.created_at, r.updated_at';

function objectDto(row: ObjectDefRow, fields: FieldRow[] = []) {
  return {
    id: String(row.id),
    key: String(row.key),
    label: String(row.label),
    pluralLabel: String(row.plural_label),
    description: String(row.description ?? ''),
    visibilityScope: row.visibility_scope,
    active: Boolean(row.active),
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    fields: fields.map(fieldDto),
  };
}

function fieldDto(row: FieldRow) {
  return {
    id: String(row.id),
    objectDefId: String(row.object_def_id),
    key: String(row.key),
    label: String(row.label),
    type: row.type,
    options: Array.isArray(row.options) ? row.options.map(String) : [],
    formulaExpr: row.formula_expr ?? null,
    formulaReturnType: row.formula_return_type ?? null,
    required: Boolean(row.required),
    active: Boolean(row.active),
    sort: Number(row.sort ?? 0),
    revision: Number(row.revision ?? 1),
  };
}

function isRealDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  if (y < 1 || m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[m - 1];
}

function validateObjectKey(raw: unknown): string {
  const key = text(raw, 'オブジェクトキー', 40, true).trim().toLowerCase();
  if (!OBJECT_KEY_RE.test(key)) {
    throw new HttpError(422, 'オブジェクトキーは英小文字で始まる英数字・アンダースコア（2〜40文字）にしてください。', 'VALIDATION_ERROR');
  }
  if (RESERVED_OBJECT_KEYS.has(key)) {
    throw new HttpError(422, `標準オブジェクトまたは予約名（${key}）は使用できません。`, 'VALIDATION_ERROR');
  }
  return key;
}

function validateFieldKey(raw: unknown): string {
  const key = text(raw, '項目キー', 40, true).trim().toLowerCase();
  if (!FIELD_KEY_RE.test(key) || key === 'id' || key === 'name') {
    throw new HttpError(422, '項目キーは英小文字で始まる英数字・アンダースコア（最大40文字、id/name 不可）にしてください。', 'VALIDATION_ERROR');
  }
  return key;
}

function validateFormulaExpr(raw: unknown, fieldKey: string | null, existingFields: FieldRow[]): string {
  const expr = text(raw, '数式 (CEL)', MAX_FORMULA_LEN, true).trim();
  if (FORBIDDEN_FORMULA_RE.test(expr)) {
    throw new HttpError(422, '数式でブラケット参照（record[...]）や反復マクロは使用できません。', 'VALIDATION_ERROR');
  }
  try {
    formulaEnv.parse(expr);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (/Exceeded maxDepth|Exceeded maxAstNodes|Exceeded maxListElements|Exceeded maxMapEntries|Exceeded maxCallArguments/i.test(msg)) {
      throw new HttpError(422, '数式が複雑すぎるか入れ子が深すぎます。', 'VALIDATION_ERROR');
    }
    throw new HttpError(422, '数式 (CEL) の構文が正しくありません。', 'VALIDATION_ERROR');
  }
  const formulaKeys = new Set(existingFields.filter((f) => f.type === 'formula').map((f) => f.key));
  let m: RegExpExecArray | null;
  RECORD_REF_RE.lastIndex = 0;
  while ((m = RECORD_REF_RE.exec(expr)) !== null) {
    const ref = m[1];
    if (fieldKey && ref === fieldKey) {
      throw new HttpError(422, `数式で自分自身（record.${ref}）を参照できません。`, 'FORMULA_CYCLE');
    }
    if (formulaKeys.has(ref)) {
      throw new HttpError(422, `数式で他の数式項目（record.${ref}）を参照できません。`, 'FORMULA_CYCLE');
    }
  }
  return expr;
}

function evaluateFormula(
  expr: string,
  expectedType: FormulaReturnType,
  recordName: string,
  nonFormulaValues: Record<string, unknown>,
  fields: FieldRow[],
): { ok: true; value: number | string | boolean | null } | { ok: false; code: 'FORMULA_EVAL_ERROR' | 'FORMULA_TYPE_MISMATCH' } {
  const recordCtx: Record<string, unknown> = { name: recordName };
  for (const f of fields) {
    if (f.type === 'formula') continue;
    const raw = nonFormulaValues[f.key];
    if (f.type === 'number' || f.type === 'integer') {
      const n = Number(raw ?? 0);
      recordCtx[f.key] = Number.isFinite(n) ? n : 0;
    } else if (f.type === 'boolean') {
      recordCtx[f.key] = Boolean(raw);
    } else {
      recordCtx[f.key] = raw === undefined || raw === null ? '' : String(raw);
    }
  }
  try {
    const out = formulaEnv.evaluate(expr, { record: recordCtx });
    if (out === null || out === undefined) return { ok: true, value: null };
    if (expectedType === 'number') {
      if (typeof out === 'bigint') {
        const n = Number(out);
        return Number.isFinite(n) ? { ok: true, value: n } : { ok: false, code: 'FORMULA_EVAL_ERROR' };
      }
      if (typeof out !== 'number') return { ok: false, code: 'FORMULA_TYPE_MISMATCH' };
      if (!Number.isFinite(out)) return { ok: false, code: 'FORMULA_EVAL_ERROR' };
      return { ok: true, value: out };
    }
    if (expectedType === 'boolean') {
      if (typeof out !== 'boolean') return { ok: false, code: 'FORMULA_TYPE_MISMATCH' };
      return { ok: true, value: out };
    }
    if (typeof out !== 'string') return { ok: false, code: 'FORMULA_TYPE_MISMATCH' };
    return { ok: true, value: out.slice(0, 500) };
  } catch {
    return { ok: false, code: 'FORMULA_EVAL_ERROR' };
  }
}

function validateSelectOptions(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) {
    throw new HttpError(422, '選択肢は 1〜50 件の配列で指定してください。', 'VALIDATION_ERROR');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const s = text(item, '選択肢', 80, true).trim();
    if (!seen.has(s)) { seen.add(s); out.push(s); }
  }
  return out;
}

function parseRevision(raw: unknown, label = 'revision'): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new HttpError(422, `${label} は 1 以上の整数で指定してください。`, 'VALIDATION_ERROR');
  }
  return raw;
}

async function requireAdmin(db: Db, ctx: Ctx, action: string, objectId = '', objectType = 'custom_object_def'): Promise<void> {
  if (!ctx.isAdmin) {
    await throwDenied(
      db,
      ctx,
      { action, objectType, objectId, detail: { reason: 'NOT_ADMIN' } },
      new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN'),
    );
  }
}

function isUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '23505');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

/**
 * Whoever saves record values locks the definition 'for share', and whoever changes a field locks it 'for update', so a field cannot change
 * or be recreated with another type while values checked against it are being saved. The fields are read by a later statement than the lock,
 * which therefore sees them as they are once the lock is held. Lock order: definition, then accounts or the field, then records.
 */
async function loadObjectAndFields(q: Q, tenantId: string, key: string, opts: { activeOnly?: boolean; lock?: 'for share' | 'for update' } = {}): Promise<{ obj: ObjectDefRow; fields: FieldRow[] } | null> {
  const obj = (await q(
    `select ${OBJ_COLS} from rock.custom_object_def
      where tenant_id = $1 and key = $2${opts.activeOnly ? ' and active = true' : ''} ${opts.lock ?? ''}`,
    [tenantId, key],
  )).rows[0] as ObjectDefRow | undefined;
  if (!obj) return null;
  const fields = (await q(
    `select ${FIELD_COLS} from rock.custom_object_field
      where tenant_id = $1 and object_def_id = $2${opts.activeOnly ? ' and active = true' : ''}
      order by sort asc, key asc, id asc`,
    [tenantId, obj.id],
  )).rows as FieldRow[];
  return { obj, fields };
}

/**
 * Locks the active accounts that `input` refers to, so none can be archived by a merge before the record is saved, and returns their ids.
 * Call before locking the record: a merge locks its accounts first and then the records it moves. Sorted by id, like the merge.
 */
async function lockLookupAccounts(q: Q, ctx: Ctx, fields: FieldRow[], input: unknown): Promise<Set<string>> {
  if (!isPlainObject(input)) return new Set();
  const ids = fields.filter((f) => f.active && f.type === 'lookup_account').map((f) => input[f.key]).filter(isUuid);
  if (ids.length === 0) return new Set();
  const rows = (await q(
    'select id from rock.account where tenant_id = $1 and id = any($2::uuid[]) and archived_at is null order by id for key share',
    [ctx.tenantId, ids],
  )).rows;
  return new Set(rows.map((r) => String(r.id)));
}

/**
 * Points every account lookup at the primary instead of the merged duplicates and returns the number of records changed.
 * Covers archived records and disabled fields, as both can come back. The caller must already hold the account locks.
 */
export async function moveAccountLookups(q: Q, tenantId: string, primaryId: string, duplicateIds: string[]): Promise<number> {
  // Keeps a field from being deleted, and its key reused with another type, until the merge commits. Field deletion also locks the field before its records.
  await q("select id from rock.custom_object_field where tenant_id = $1 and type = 'lookup_account' order by id for key share", [tenantId]);
  // Saved UUIDs keep the case they were sent in.
  const lookups = `from rock.custom_object_field f
      where f.tenant_id = r.tenant_id and f.object_def_id = r.object_def_id and f.type = 'lookup_account'
        and lower(r.values ->> f.key) = any($2::uuid[]::text[])`;
  const ids = (await q(
    `select r.id from rock.custom_object_record r where r.tenant_id = $1 and exists (select 1 ${lookups}) order by r.id for update of r`,
    [tenantId, duplicateIds],
  )).rows.map((r) => r.id);
  if (ids.length === 0) return 0;
  return (await q(
    `update rock.custom_object_record r
        set values = r.values || (select jsonb_object_agg(f.key, $3::uuid) ${lookups}), version = r.version + 1, updated_at = now()
      where r.tenant_id = $1 and r.id = any($4::uuid[])`,
    [tenantId, duplicateIds, primaryId, ids],
  )).rowCount ?? 0;
}

async function normalizeRecordValues(
  q: Q,
  ctx: Ctx,
  fields: FieldRow[],
  rawInput: unknown,
  existing: Record<string, unknown>,
  opts: { partial: boolean; lockedAccounts: Set<string> },
): Promise<Record<string, unknown>> {
  if (rawInput === undefined) {
    if (!opts.partial) {
      for (const f of fields) {
        if (f.active && f.type !== 'formula' && f.required) {
          throw new HttpError(422, `${f.label}は必須項目です。`, 'VALIDATION_ERROR');
        }
      }
    }
    return { ...existing };
  }
  if (!isPlainObject(rawInput)) {
    throw new HttpError(422, 'values はオブジェクトで指定してください。', 'VALIDATION_ERROR');
  }
  const byKey = new Map(fields.map((f) => [f.key, f]));
  for (const k of Object.keys(rawInput)) {
    const def = byKey.get(k);
    if (!def) throw new HttpError(422, `未知の項目キーです: ${k}`, 'VALIDATION_ERROR');
    if (def.type === 'formula') {
      throw new HttpError(422, `数式項目（${def.label}）は自動計算のため直接指定できません。`, 'VALIDATION_ERROR');
    }
  }

  const next: Record<string, unknown> = opts.partial ? { ...existing } : {};
  for (const def of fields) {
    if (!def.active || def.type === 'formula') continue;
    const provided = Object.prototype.hasOwnProperty.call(rawInput, def.key);
    if (opts.partial && !provided) continue;
    const raw = rawInput[def.key];
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
      if (def.required) throw new HttpError(422, `${def.label}は必須項目です。`, 'VALIDATION_ERROR');
      delete next[def.key];
      continue;
    }
    switch (def.type) {
      case 'text':
      case 'textarea': {
        if (typeof raw !== 'string') throw new HttpError(422, `${def.label}は文字列で入力してください。`, 'VALIDATION_ERROR');
        const max = def.type === 'text' ? 500 : 5000;
        const s = raw.trim();
        if (s.length > max) throw new HttpError(422, `${def.label}は${max}文字までです。`, 'VALIDATION_ERROR');
        next[def.key] = s;
        break;
      }
      case 'integer': {
        if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || Math.abs(raw) > 1e12) {
          throw new HttpError(422, `${def.label}は有効な整数で入力してください。`, 'VALIDATION_ERROR');
        }
        next[def.key] = raw === 0 ? 0 : raw;
        break;
      }
      case 'number': {
        if (typeof raw !== 'number' || !Number.isFinite(raw) || Math.abs(raw) > 1e12) {
          throw new HttpError(422, `${def.label}は有効な数値で入力してください。`, 'VALIDATION_ERROR');
        }
        next[def.key] = raw === 0 ? 0 : raw;
        break;
      }
      case 'date': {
        if (typeof raw !== 'string' || !isRealDate(raw.trim())) {
          throw new HttpError(422, `${def.label}は実在する日付（YYYY-MM-DD）で入力してください。`, 'VALIDATION_ERROR');
        }
        next[def.key] = raw.trim();
        break;
      }
      case 'boolean': {
        if (typeof raw !== 'boolean') throw new HttpError(422, `${def.label}は true か false で指定してください。`, 'VALIDATION_ERROR');
        next[def.key] = raw;
        break;
      }
      case 'select': {
        const optsList = Array.isArray(def.options) ? def.options.map(String) : [];
        if (typeof raw !== 'string' || !optsList.includes(raw)) {
          throw new HttpError(422, `${def.label}の値が選択肢にありません。`, 'VALIDATION_ERROR');
        }
        next[def.key] = raw;
        break;
      }
      case 'lookup_account': {
        if (typeof raw !== 'string' || !isUuid(raw)) {
          throw new HttpError(422, `${def.label}は取引先 UUID で指定してください。`, 'VALIDATION_ERROR');
        }
        if (!opts.lockedAccounts.has(raw.toLowerCase())) throw new HttpError(404, `${def.label}で指定された取引先が見つかりません。`, 'NOT_FOUND');
        next[def.key] = raw;
        break;
      }
      case 'lookup_deal': {
        if (typeof raw !== 'string' || !isUuid(raw)) {
          throw new HttpError(422, `${def.label}は商談 UUID で指定してください。`, 'VALIDATION_ERROR');
        }
        const exists = (await q(
          `select id from rock.deal
            where id = $1 and tenant_id = $2 and archived_at is null
              and ${dealReadablePredicate('rock.deal', '$2', '$3')}`,
          [raw, ctx.tenantId, ctx.userId],
        )).rowCount;
        if (!exists) throw new HttpError(404, `${def.label}で指定された商談が見つかりません。`, 'NOT_FOUND');
        next[def.key] = raw;
        break;
      }
    }
  }
  return next;
}

async function loadVisibleDealIds(q: Q, ctx: Ctx, rows: Record<string, any>[], fields: FieldRow[]): Promise<Set<string>> {
  const dealFields = fields.filter((f) => f.active && f.type === 'lookup_deal').map((f) => f.key);
  if (dealFields.length === 0 || rows.length === 0) return new Set();
  const ids = new Set<string>();
  for (const row of rows) {
    const vals = isPlainObject(row.values) ? row.values : {};
    for (const key of dealFields) {
      const v = vals[key];
      if (typeof v === 'string' && isUuid(v)) ids.add(v);
    }
  }
  if (ids.size === 0) return new Set();
  const visible = (await q(
    `select id from rock.deal
      where tenant_id = $1 and id = any($3::uuid[]) and archived_at is null
        and ${dealReadablePredicate('rock.deal', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, [...ids]],
  )).rows;
  return new Set(visible.map((r) => String(r.id)));
}

function recordDto(row: Record<string, any>, fields: FieldRow[], visibleDealIds: Set<string>) {
  const rawValues = isPlainObject(row.values) ? row.values : {};
  // Project only active non-formula fields and mask lookup_deal IDs the caller cannot read.
  const values: Record<string, unknown> = {};
  for (const f of fields) {
    if (!f.active || f.type === 'formula') continue;
    if (!Object.prototype.hasOwnProperty.call(rawValues, f.key)) continue;
    const v = rawValues[f.key];
    if (f.type === 'lookup_deal' && (typeof v !== 'string' || !visibleDealIds.has(v))) {
      continue;
    }
    values[f.key] = v;
  }
  const computed: Record<string, number | string | boolean | null> = {};
  const computedErrors: Record<string, string> = {};
  for (const f of fields) {
    if (!f.active || f.type !== 'formula' || !f.formula_expr || !f.formula_return_type) continue;
    const res = evaluateFormula(f.formula_expr, f.formula_return_type, String(row.name), values, fields);
    if (res.ok) computed[f.key] = res.value;
    else {
      computed[f.key] = null;
      computedErrors[f.key] = res.code;
    }
  }
  return {
    id: String(row.id),
    objectDefId: String(row.object_def_id),
    name: String(row.name),
    ownerId: String(row.owner_id),
    ownerName: row.owner_name ? String(row.owner_name) : null,
    values,
    computed,
    computedErrors,
    version: Number(row.version),
    archivedAt: row.archived_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function assertOwnerAssignable(q: Q, ctx: Ctx, ownerId: string): Promise<void> {
  const row = (await q(
    `select id from rock.app_user where id = $1 and tenant_id = $2 and active = true`,
    [ownerId, ctx.tenantId],
  )).rows[0];
  if (!row) throw new HttpError(422, '指定された担当者は利用できません。', 'VALIDATION_ERROR');
  if (!ctx.isAdmin && ownerId !== ctx.userId) {
    const visible = (await q(
      `select 1 where ${ownerVisiblePredicate('$3', '$1', '$2')}`,
      [ctx.tenantId, ctx.userId, ownerId],
    )).rowCount;
    if (!visible) throw new HttpError(403, 'その担当者へ割り当てる権限がありません。', 'FORBIDDEN');
  }
}

export function mountCustomObjects(app: Hono<AppEnv>, db: Db): void {
  // List custom object definitions (authenticated users see active objects; admin may pass includeArchived=1).
  app.get('/custom-objects', async (c) => {
    const ctx = c.var.ctx;
    const includeArchived = c.req.query('includeArchived') === '1' && ctx.isAdmin;
    const items = await db.read(async (q) => {
      const objs = (await q(
        `select ${OBJ_COLS} from rock.custom_object_def
          where tenant_id = $1${includeArchived ? '' : ' and active = true'}
          order by label asc, key asc`,
        [ctx.tenantId],
      )).rows as ObjectDefRow[];
      if (objs.length === 0) return [];
      const ids = objs.map((o) => o.id);
      const fields = (await q(
        `select ${FIELD_COLS} from rock.custom_object_field
          where tenant_id = $1 and object_def_id = any($2::uuid[])${includeArchived ? '' : ' and active = true'}
          order by sort asc, key asc, id asc`,
        [ctx.tenantId, ids],
      )).rows as FieldRow[];
      const grouped = new Map<string, FieldRow[]>();
      for (const f of fields) {
        const list = grouped.get(f.object_def_id) ?? [];
        list.push(f);
        grouped.set(f.object_def_id, list);
      }
      return objs.map((o) => objectDto(o, grouped.get(o.id) ?? []));
    });
    return c.json({ items });
  });

  app.post('/custom-objects', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(db, ctx, 'custom_object_def.create');
    const b = only(await readJson(c), ['key', 'label', 'pluralLabel', 'description', 'visibilityScope']);
    const key = validateObjectKey(b.key);
    const label = text(b.label, '表示名', 60, true).trim();
    const pluralLabel = b.pluralLabel === undefined ? label : text(b.pluralLabel, '一覧表示名', 60, true).trim();
    const description = b.description === undefined ? '' : text(b.description, '説明', 300, false).trim();
    const visibilityScope = b.visibilityScope === undefined ? 'owner_hierarchy' : oneOf(b.visibilityScope, VISIBILITY_SCOPES, '可視範囲');

    try {
      const created = await db.write(async (q) => {
        await q("select pg_advisory_xact_lock(hashtext('custom_object_def:' || $1))", [ctx.tenantId]);
        const cnt = (await q(
          'select count(*)::int as n from rock.custom_object_def where tenant_id = $1 and active = true',
          [ctx.tenantId],
        )).rows[0]?.n ?? 0;
        if (cnt >= MAX_OBJECTS_PER_TENANT) {
          throw new HttpError(409, `カスタムオブジェクトは最大${MAX_OBJECTS_PER_TENANT}件まで作成できます。`, 'LIMIT_EXCEEDED');
        }
        const row = (await q(
          `insert into rock.custom_object_def (tenant_id, key, label, plural_label, description, visibility_scope, created_by, updated_by)
           values ($1, $2, $3, $4, $5, $6, $7, $7)
           returning ${OBJ_COLS}`,
          [ctx.tenantId, key, label, pluralLabel, description, visibilityScope, ctx.userId],
        )).rows[0] as ObjectDefRow;
        await recordAudit(q, ctx, {
          action: 'custom_object_def.create',
          objectType: 'custom_object_def',
          objectId: String(row.id),
          detail: { key, visibilityScope },
        });
        return objectDto(row, []);
      });
      return c.json(created, 201);
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, `キー「${key}」はすでに使われています。`, 'CONFLICT');
      throw err;
    }
  });

  app.patch('/custom-objects/:key', async (c) => {
    const ctx = c.var.ctx;
    const key = c.req.param('key').trim().toLowerCase();
    await requireAdmin(db, ctx, 'custom_object_def.update', key);
    const b = only(await readJson(c), ['revision', 'label', 'pluralLabel', 'description', 'visibilityScope', 'active']);
    const revision = parseRevision(b.revision);

    const saved = await db.write(async (q) => {
      const cur = (await q(
        `select ${OBJ_COLS} from rock.custom_object_def where tenant_id = $1 and key = $2 for update`,
        [ctx.tenantId, key],
      )).rows[0] as ObjectDefRow | undefined;
      if (!cur) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      if (Number(cur.revision) !== revision) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。', 'CONFLICT');

      const label = b.label === undefined ? cur.label : text(b.label, '表示名', 60, true).trim();
      const pluralLabel = b.pluralLabel === undefined ? cur.plural_label : text(b.pluralLabel, '一覧表示名', 60, true).trim();
      const description = b.description === undefined ? cur.description : text(b.description, '説明', 300, false).trim();
      const visibilityScope = b.visibilityScope === undefined ? cur.visibility_scope : oneOf(b.visibilityScope, VISIBILITY_SCOPES, '可視範囲');
      const active = b.active === undefined ? cur.active : bool(b.active, '有効');
      if (active && !cur.active) {
        await q("select pg_advisory_xact_lock(hashtext('custom_object_def:' || $1))", [ctx.tenantId]);
        const cnt = (await q(
          'select count(*)::int as n from rock.custom_object_def where tenant_id = $1 and active = true',
          [ctx.tenantId],
        )).rows[0]?.n ?? 0;
        if (cnt >= MAX_OBJECTS_PER_TENANT) {
          throw new HttpError(409, `カスタムオブジェクトは最大${MAX_OBJECTS_PER_TENANT}件まで有効化できます。`, 'LIMIT_EXCEEDED');
        }
      }

      const next = (await q(
        `update rock.custom_object_def
            set label = $3, plural_label = $4, description = $5, visibility_scope = $6, active = $7,
                revision = revision + 1, updated_by = $8, updated_at = now()
          where tenant_id = $1 and id = $2
          returning ${OBJ_COLS}`,
        [ctx.tenantId, cur.id, label, pluralLabel, description, visibilityScope, active, ctx.userId],
      )).rows[0] as ObjectDefRow;
      const fields = (await q(
        `select ${FIELD_COLS} from rock.custom_object_field where tenant_id = $1 and object_def_id = $2 order by sort, key, id`,
        [ctx.tenantId, cur.id],
      )).rows as FieldRow[];
      await recordAudit(q, ctx, {
        action: 'custom_object_def.update',
        objectType: 'custom_object_def',
        objectId: String(cur.id),
        detail: { key, visibilityScope, active },
      });
      return objectDto(next, fields);
    });
    return c.json(saved);
  });

  app.post('/custom-objects/:key/archive', async (c) => {
    const ctx = c.var.ctx;
    const key = c.req.param('key').trim().toLowerCase();
    await requireAdmin(db, ctx, 'custom_object_def.archive', key);
    const b = only(await readJson(c), ['revision']);
    const revision = parseRevision(b.revision);
    const archived = await db.write(async (q) => {
      const cur = (await q(
        `select ${OBJ_COLS} from rock.custom_object_def where tenant_id = $1 and key = $2 for update`,
        [ctx.tenantId, key],
      )).rows[0] as ObjectDefRow | undefined;
      if (!cur) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      if (Number(cur.revision) !== revision) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。', 'CONFLICT');
      const next = (await q(
        `update rock.custom_object_def set active = false, revision = revision + 1, updated_by = $3, updated_at = now()
          where tenant_id = $1 and id = $2 returning ${OBJ_COLS}`,
        [ctx.tenantId, cur.id, ctx.userId],
      )).rows[0] as ObjectDefRow;
      await recordAudit(q, ctx, { action: 'custom_object_def.archive', objectType: 'custom_object_def', objectId: String(cur.id), detail: { key } });
      return objectDto(next, []);
    });
    return c.json(archived);
  });

  // Field definitions
  app.post('/custom-objects/:key/fields', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    await requireAdmin(db, ctx, 'custom_object_field.create', objKey, 'custom_object_field');
    const b = only(await readJson(c), ['key', 'label', 'type', 'options', 'formulaExpr', 'formulaReturnType', 'required', 'sort']);
    const fieldKey = validateFieldKey(b.key);
    const label = text(b.label, '項目ラベル', 60, true).trim();
    const type = oneOf(b.type, CUSTOM_OBJECT_FIELD_TYPES, '項目型');
    const sort = b.sort === undefined ? 0 : (typeof b.sort === 'number' && Number.isSafeInteger(b.sort) ? b.sort : (() => { throw new HttpError(422, 'sort は整数で指定してください。', 'VALIDATION_ERROR'); })());

    try {
      const created = await db.write(async (q) => {
        const lockedObj = (await q(
          `select id from rock.custom_object_def where tenant_id = $1 and key = $2 for update`,
          [ctx.tenantId, objKey],
        )).rows[0];
        if (!lockedObj) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
        const loaded = await loadObjectAndFields(q, ctx.tenantId, objKey);
        if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
        if (loaded.fields.length >= MAX_FIELDS_PER_OBJECT) {
          throw new HttpError(409, `カスタム項目は最大${MAX_FIELDS_PER_OBJECT}件まで作成できます。`, 'LIMIT_EXCEEDED');
        }
        const options = type === 'select' ? validateSelectOptions(b.options) : [];
        let formulaExpr: string | null = null;
        let formulaReturnType: FormulaReturnType | null = null;
        let required = b.required === undefined ? false : bool(b.required, '必須');
        if (type === 'formula') {
          formulaReturnType = oneOf(b.formulaReturnType ?? 'number', FORMULA_RETURN_TYPES, '数式の戻り型');
          formulaExpr = validateFormulaExpr(b.formulaExpr, fieldKey, loaded.fields);
          required = false;
        }
        const row = (await q(
          `insert into rock.custom_object_field
             (tenant_id, object_def_id, key, label, type, options, formula_expr, formula_return_type, required, sort)
           values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
           returning ${FIELD_COLS}`,
          [ctx.tenantId, loaded.obj.id, fieldKey, label, type, JSON.stringify(options), formulaExpr, formulaReturnType, required, sort],
        )).rows[0] as FieldRow;
        await recordAudit(q, ctx, {
          action: 'custom_object_field.create',
          objectType: 'custom_object_field',
          objectId: String(row.id),
          detail: { objectKey: objKey, fieldKey, type },
        });
        return fieldDto(row);
      });
      return c.json(created, 201);
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, `項目キー「${fieldKey}」はすでに使われています。`, 'CONFLICT');
      throw err;
    }
  });

  app.patch('/custom-objects/:key/fields/:fieldId', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    const fieldId = requireId(c.req.param('fieldId'), '項目が見つかりません。');
    await requireAdmin(db, ctx, 'custom_object_field.update', fieldId, 'custom_object_field');
    const b = only(await readJson(c), ['revision', 'label', 'options', 'formulaExpr', 'formulaReturnType', 'required', 'active', 'sort']);
    const revision = parseRevision(b.revision);

    const saved = await db.write(async (q) => {
      const loaded = await loadObjectAndFields(q, ctx.tenantId, objKey, { lock: 'for update' });
      if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      const cur = (await q(
        `select ${FIELD_COLS} from rock.custom_object_field where tenant_id = $1 and object_def_id = $2 and id = $3 for update`,
        [ctx.tenantId, loaded.obj.id, fieldId],
      )).rows[0] as FieldRow | undefined;
      if (!cur) throw new HttpError(404, '項目が見つかりません。', 'NOT_FOUND');
      if (Number(cur.revision) !== revision) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。', 'CONFLICT');

      const label = b.label === undefined ? cur.label : text(b.label, '項目ラベル', 60, true).trim();
      const options = cur.type === 'select'
        ? (b.options === undefined ? (Array.isArray(cur.options) ? cur.options : []) : validateSelectOptions(b.options))
        : [];
      let formulaExpr = cur.formula_expr;
      let formulaReturnType = cur.formula_return_type;
      let required = b.required === undefined ? cur.required : bool(b.required, '必須');
      if (cur.type === 'formula') {
        formulaReturnType = b.formulaReturnType === undefined ? (cur.formula_return_type ?? 'number') : oneOf(b.formulaReturnType, FORMULA_RETURN_TYPES, '数式の戻り型');
        formulaExpr = b.formulaExpr === undefined ? cur.formula_expr : validateFormulaExpr(b.formulaExpr, cur.key, loaded.fields.filter((f) => f.id !== cur.id));
        required = false;
      }
      const active = b.active === undefined ? cur.active : bool(b.active, '有効');
      const sort = b.sort === undefined ? cur.sort : (typeof b.sort === 'number' && Number.isSafeInteger(b.sort) ? b.sort : (() => { throw new HttpError(422, 'sort は整数で指定してください。', 'VALIDATION_ERROR'); })());

      const next = (await q(
        `update rock.custom_object_field
            set label = $4, options = $5::jsonb, formula_expr = $6, formula_return_type = $7,
                required = $8, active = $9, sort = $10, revision = revision + 1, updated_at = now()
          where tenant_id = $1 and object_def_id = $2 and id = $3
          returning ${FIELD_COLS}`,
        [ctx.tenantId, loaded.obj.id, fieldId, label, JSON.stringify(options), formulaExpr, formulaReturnType, required, active, sort],
      )).rows[0] as FieldRow;
      await recordAudit(q, ctx, { action: 'custom_object_field.update', objectType: 'custom_object_field', objectId: fieldId, detail: { objectKey: objKey, fieldKey: cur.key } });
      return fieldDto(next);
    });
    return c.json(saved);
  });

  app.delete('/custom-objects/:key/fields/:fieldId', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    const fieldId = requireId(c.req.param('fieldId'), '項目が見つかりません。');
    await requireAdmin(db, ctx, 'custom_object_field.delete', fieldId, 'custom_object_field');
    const out = await db.write(async (q) => {
      const loaded = await loadObjectAndFields(q, ctx.tenantId, objKey, { lock: 'for update' });
      if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      const cur = (await q(
        'select id, key from rock.custom_object_field where tenant_id = $1 and object_def_id = $2 and id = $3 for update',
        [ctx.tenantId, loaded.obj.id, fieldId],
      )).rows[0];
      if (!cur) throw new HttpError(404, '項目が見つかりません。', 'NOT_FOUND');
      const fieldKey = String(cur.key);
      // Remove historical values for the deleted key from all records (including archived) so key reuse never resurfaces stale data.
      // Locked in id order, like an account merge, which may be moving lookups in the same records. Only these are updated, so none is locked out of order.
      const recordIds = (await q('select id from rock.custom_object_record where tenant_id = $1 and object_def_id = $2 and values ? $3::text order by id for update', [ctx.tenantId, loaded.obj.id, fieldKey])).rows.map((r) => r.id);
      const stripped = await q(
        `update rock.custom_object_record
            set values = values - $3::text
          where tenant_id = $1 and object_def_id = $2 and id = any($4::uuid[])`,
        [ctx.tenantId, loaded.obj.id, fieldKey, recordIds],
      );
      await q('delete from rock.custom_object_field where tenant_id = $1 and object_def_id = $2 and id = $3', [ctx.tenantId, loaded.obj.id, fieldId]);
      await recordAudit(q, ctx, { action: 'custom_object_field.delete', objectType: 'custom_object_field', objectId: fieldId, detail: { objectKey: objKey, fieldKey, strippedRecords: stripped.rowCount ?? 0 } });
      return { ok: true as const };
    });
    return c.json(out);
  });

  // Admin formula preview (no persistence)
  app.post('/custom-objects/:key/formula-preview', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    await requireAdmin(db, ctx, 'custom_object_field.preview', objKey, 'custom_object_field');
    const b = only(await readJson(c), ['formulaExpr', 'formulaReturnType', 'sampleName', 'sampleValues']);
    const returnType = oneOf(b.formulaReturnType ?? 'number', FORMULA_RETURN_TYPES, '数式の戻り型');
    const sampleName = b.sampleName === undefined ? 'サンプル' : text(b.sampleName, 'サンプル名', 100, false);
    const sampleValues = isPlainObject(b.sampleValues) ? b.sampleValues : {};
    const loaded = await db.read((q) => loadObjectAndFields(q, ctx.tenantId, objKey));
    if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
    const expr = validateFormulaExpr(b.formulaExpr, null, loaded.fields);
    const result = evaluateFormula(expr, returnType, sampleName, sampleValues, loaded.fields);
    return c.json(result.ok ? { ok: true, value: result.value } : { ok: false, errorCode: result.code, value: null });
  });

  // Records CRUD (Layer-2 visibility enforced)
  app.get('/custom-objects/:key/records', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    const qText = c.req.query('q')?.trim() ?? '';
    const limitRaw = Number(c.req.query('limit') ?? 50);
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= MAX_LIST_LIMIT ? limitRaw : 50;
    const offsetRaw = Number(c.req.query('offset') ?? 0);
    const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 && offsetRaw <= 100_000 ? offsetRaw : 0;

    const data = await db.read(async (q) => {
      const loaded = await loadObjectAndFields(q, ctx.tenantId, objKey, { activeOnly: true });
      if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      const params: unknown[] = [ctx.tenantId, loaded.obj.id];
      let where = 'r.tenant_id = $1 and r.object_def_id = $2 and r.archived_at is null';
      if (loaded.obj.visibility_scope === 'owner_hierarchy') {
        params.push(ctx.userId);
        where += ` and ${ownerVisiblePredicate('r.owner_id', '$1', `$${params.length}`)}`;
      }
      if (qText) {
        params.push(`%${qText}%`);
        where += ` and r.name ilike $${params.length}`;
      }
      params.push(limit + 1);
      const limitIdx = params.length;
      params.push(offset);
      const offsetIdx = params.length;
      const fetched = (await q(
        `select ${REC_COLS}
           from rock.custom_object_record r
           left join rock.app_user u on u.id = r.owner_id and u.tenant_id = r.tenant_id
          where ${where}
          order by r.updated_at desc, r.id desc
          limit $${limitIdx} offset $${offsetIdx}`,
        params,
      )).rows;
      const hasMore = fetched.length > limit;
      const rows = hasMore ? fetched.slice(0, limit) : fetched;
      const visibleDeals = await loadVisibleDealIds(q, ctx, rows, loaded.fields);
      return {
        object: objectDto(loaded.obj, loaded.fields),
        items: rows.map((row) => recordDto(row, loaded.fields, visibleDeals)),
        limit,
        offset,
        hasMore,
      };
    });
    return c.json(data);
  });

  app.get('/custom-objects/:key/records/:id', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    const recId = requireId(c.req.param('id'), 'レコードが見つかりません。');
    const item = await db.read(async (q) => {
      const loaded = await loadObjectAndFields(q, ctx.tenantId, objKey, { activeOnly: true });
      if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      const params: unknown[] = [ctx.tenantId, loaded.obj.id, recId];
      let where = 'r.tenant_id = $1 and r.object_def_id = $2 and r.id = $3 and r.archived_at is null';
      if (loaded.obj.visibility_scope === 'owner_hierarchy') {
        params.push(ctx.userId);
        where += ` and ${ownerVisiblePredicate('r.owner_id', '$1', `$${params.length}`)}`;
      }
      const row = (await q(
        `select ${REC_COLS}
           from rock.custom_object_record r
           left join rock.app_user u on u.id = r.owner_id and u.tenant_id = r.tenant_id
          where ${where}`,
        params,
      )).rows[0];
      if (!row) throw new HttpError(404, 'レコードが見つかりません。', 'NOT_FOUND');
      const visibleDeals = await loadVisibleDealIds(q, ctx, [row], loaded.fields);
      return recordDto(row, loaded.fields, visibleDeals);
    });
    return c.json(item);
  });

  app.post('/custom-objects/:key/records', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    const b = only(await readJson(c), ['name', 'ownerId', 'values']);
    const name = text(b.name, 'レコード名', 120, true).trim();
    const ownerId = b.ownerId === undefined ? ctx.userId : uuid(b.ownerId, '担当者');

    const created = await runWriteWithLockConflict(db, `${c.req.method} ${c.req.path}`, async (q) => {
      const loaded = await loadObjectAndFields(q, ctx.tenantId, objKey, { activeOnly: true, lock: 'for share' });
      if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      await assertOwnerAssignable(q, ctx, ownerId);
      const lockedAccounts = await lockLookupAccounts(q, ctx, loaded.fields, b.values);
      const values = await normalizeRecordValues(q, ctx, loaded.fields, b.values, {}, { partial: false, lockedAccounts });
      const inserted = (await q(
        `insert into rock.custom_object_record (tenant_id, object_def_id, name, owner_id, values, created_by, updated_by)
         values ($1, $2, $3, $4, $5::jsonb, $6, $6)
         returning id`,
        [ctx.tenantId, loaded.obj.id, name, ownerId, JSON.stringify(values), ctx.userId],
      )).rows[0];
      const row = (await q(
        `select ${REC_COLS} from rock.custom_object_record r
           left join rock.app_user u on u.id = r.owner_id and u.tenant_id = r.tenant_id
          where r.tenant_id = $1 and r.id = $2`,
        [ctx.tenantId, inserted.id],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'custom_object_record.create',
        objectType: `custom:${objKey}`,
        objectId: String(inserted.id),
        detail: { objectKey: objKey, ownerId },
      });
      const visibleDeals = await loadVisibleDealIds(q, ctx, [row], loaded.fields);
      return recordDto(row, loaded.fields, visibleDeals);
    });
    return c.json(created, 201);
  });

  app.patch('/custom-objects/:key/records/:id', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    const recId = requireId(c.req.param('id'), 'レコードが見つかりません。');
    const b = only(await readJson(c), ['version', 'name', 'ownerId', 'values']);
    const version = parseRevision(b.version, 'version');

    const saved = await runWriteWithLockConflict(db, `${c.req.method} ${c.req.path}`, async (q) => {
      const loaded = await loadObjectAndFields(q, ctx.tenantId, objKey, { activeOnly: true, lock: 'for share' });
      if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      const params: unknown[] = [ctx.tenantId, loaded.obj.id, recId];
      let where = 'tenant_id = $1 and object_def_id = $2 and id = $3 and archived_at is null';
      if (loaded.obj.visibility_scope === 'owner_hierarchy') {
        params.push(ctx.userId);
        where += ` and ${ownerVisiblePredicate('owner_id', '$1', `$${params.length}`)}`;
      }
      const lockedAccounts = await lockLookupAccounts(q, ctx, loaded.fields, b.values);
      const cur = (await q(
        `select id, name, owner_id, values, version from rock.custom_object_record where ${where} for update`,
        params,
      )).rows[0];
      if (!cur) throw new HttpError(404, 'レコードが見つかりません。', 'NOT_FOUND');
      if (Number(cur.version) !== version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。', 'CONFLICT');

      // For tenant_wide objects, only owner / manager-in-hierarchy / admin can mutate.
      if (loaded.obj.visibility_scope === 'tenant_wide' && !ctx.isAdmin && String(cur.owner_id) !== ctx.userId) {
        const manages = (await q(
          `select 1 where ${ownerVisiblePredicate('$3', '$1', '$2')}`,
          [ctx.tenantId, ctx.userId, String(cur.owner_id)],
        )).rowCount;
        if (!manages) throw new HttpError(403, 'このレコードを編集する権限がありません。', 'FORBIDDEN');
      }

      const nextName = b.name === undefined ? String(cur.name) : text(b.name, 'レコード名', 120, true).trim();
      const nextOwnerId = b.ownerId === undefined ? String(cur.owner_id) : uuid(b.ownerId, '担当者');
      if (b.ownerId !== undefined) await assertOwnerAssignable(q, ctx, nextOwnerId);
      const curValues = isPlainObject(cur.values) ? cur.values : {};
      const nextValues = await normalizeRecordValues(q, ctx, loaded.fields, b.values, curValues, { partial: true, lockedAccounts });

      await q(
        `update rock.custom_object_record
            set name = $3, owner_id = $4, values = $5::jsonb, version = version + 1, updated_by = $6, updated_at = now()
          where tenant_id = $1 and id = $2`,
        [ctx.tenantId, recId, nextName, nextOwnerId, JSON.stringify(nextValues), ctx.userId],
      );
      const row = (await q(
        `select ${REC_COLS} from rock.custom_object_record r
           left join rock.app_user u on u.id = r.owner_id and u.tenant_id = r.tenant_id
          where r.tenant_id = $1 and r.id = $2`,
        [ctx.tenantId, recId],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'custom_object_record.update',
        objectType: `custom:${objKey}`,
        objectId: recId,
        detail: { objectKey: objKey },
      });
      const visibleDeals = await loadVisibleDealIds(q, ctx, [row], loaded.fields);
      return recordDto(row, loaded.fields, visibleDeals);
    });
    return c.json(saved);
  });

  app.post('/custom-objects/:key/records/:id/archive', async (c) => {
    const ctx = c.var.ctx;
    const objKey = c.req.param('key').trim().toLowerCase();
    const recId = requireId(c.req.param('id'), 'レコードが見つかりません。');
    const b = only(await readJson(c), ['version']);
    const version = parseRevision(b.version, 'version');

    const out = await db.write(async (q) => {
      const loaded = await loadObjectAndFields(q, ctx.tenantId, objKey, { activeOnly: true });
      if (!loaded) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
      const params: unknown[] = [ctx.tenantId, loaded.obj.id, recId];
      let where = 'tenant_id = $1 and object_def_id = $2 and id = $3 and archived_at is null';
      if (loaded.obj.visibility_scope === 'owner_hierarchy') {
        params.push(ctx.userId);
        where += ` and ${ownerVisiblePredicate('owner_id', '$1', `$${params.length}`)}`;
      }
      const cur = (await q(
        `select id, owner_id, version from rock.custom_object_record where ${where} for update`,
        params,
      )).rows[0];
      if (!cur) throw new HttpError(404, 'レコードが見つかりません。', 'NOT_FOUND');
      if (Number(cur.version) !== version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。', 'CONFLICT');
      if (loaded.obj.visibility_scope === 'tenant_wide' && !ctx.isAdmin && String(cur.owner_id) !== ctx.userId) {
        const manages = (await q(
          `select 1 where ${ownerVisiblePredicate('$3', '$1', '$2')}`,
          [ctx.tenantId, ctx.userId, String(cur.owner_id)],
        )).rowCount;
        if (!manages) throw new HttpError(403, 'このレコードをアーカイブする権限がありません。', 'FORBIDDEN');
      }
      await q('update rock.custom_object_record set archived_at = now(), version = version + 1, updated_by = $3, updated_at = now() where tenant_id = $1 and id = $2', [ctx.tenantId, recId, ctx.userId]);
      await recordAudit(q, ctx, { action: 'custom_object_record.archive', objectType: `custom:${objKey}`, objectId: recId, detail: { objectKey: objKey } });
      return { ok: true as const };
    });
    return c.json(out);
  });
}
