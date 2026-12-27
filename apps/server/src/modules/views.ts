// Phase B1: Server-side pagination, allowlisted custom-field filter compiler (with AccessKit oracle prevention),
// saved views (personal / team), and audited bulk deal edit.
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, VISIBLE_DEALS, dealForUpdate } from '../access.ts';
import { emitEvent, recordAudit, recordDenied } from '../audit.ts';
import { assertAllowed, check, projectRow, type AccessType } from '../authz.ts';
import { readJson, requireId } from '../http.ts';
import { logServerError, newErrorId } from '../error-response.ts';
import { DEAL_COLS, readDealDto, updateDealInTx } from '../usecases.ts';
import { day, isUuid, oneOf, only, text, uuid } from '../validation.ts';
import { customFieldDefs, type CustomFieldDef, type CustomObjectType } from './admin.ts';

const OBJECT_TYPES = ['deal', 'lead', 'contact', 'account', 'task'] as const;
type ViewObjectType = (typeof OBJECT_TYPES)[number];
const SCOPES = ['personal', 'team'] as const;
const OPERATORS = ['=', '!=', 'contains', '>=', '<=', 'in', 'null', 'notNull'] as const;
type FilterOperator = (typeof OPERATORS)[number];

type FieldSpec = {
  sql: string;
  kind: 'text' | 'number' | 'date' | 'boolean' | 'uuid';
  accessField?: string;
  sortable?: boolean;
};

type ObjectConfig = {
  accessType: AccessType;
  customType?: CustomObjectType;
  fields: Record<string, FieldSpec>;
  defaultSort: { field: string; dir: 'asc' | 'desc' };
  searchSql: (param: string) => string;
  ownerSql: string;
};

const DEAL_CONFIG: ObjectConfig = {
  accessType: 'Deal',
  customType: 'deal',
  defaultSort: { field: 'close_date', dir: 'asc' },
  ownerSql: 'v.owner_id',
  searchSql: (p) => `(v.name ilike ${p} escape '!' or v.account_name ilike ${p} escape '!' or v.owner_name ilike ${p} escape '!')`,
  fields: {
    name: { sql: 'v.name', kind: 'text', accessField: 'name', sortable: true },
    account_name: { sql: 'v.account_name', kind: 'text', sortable: true },
    owner_id: { sql: 'v.owner_id', kind: 'uuid', accessField: 'owner_id' },
    owner_name: { sql: 'v.owner_name', kind: 'text', sortable: true },
    stage: { sql: 'v.stage', kind: 'text', accessField: 'stage', sortable: true },
    amount: { sql: 'v.amount', kind: 'number', accessField: 'amount', sortable: true },
    close_date: { sql: 'v.close_date', kind: 'date', accessField: 'close_date', sortable: true },
    next_step: { sql: 'v.next_step', kind: 'text', accessField: 'next_step' },
    lost_reason: { sql: 'v.lost_reason', kind: 'text', accessField: 'lost_reason' },
    management_note: { sql: 'v.management_note', kind: 'text', accessField: 'management_note' },
    quiet_days: { sql: 'v.quiet_days', kind: 'number', sortable: true },
    touched_at: { sql: 'v.touched_at', kind: 'date', sortable: true },
    is_open: { sql: 'v.is_open', kind: 'boolean' },
    is_stalled: { sql: 'v.is_stalled', kind: 'boolean' },
    is_overdue: { sql: 'v.is_overdue', kind: 'boolean' },
  },
};

const LEAD_CONFIG: ObjectConfig = {
  accessType: 'Lead',
  customType: 'lead',
  defaultSort: { field: 'touched_at', dir: 'desc' },
  ownerSql: 'l.owner_id',
  searchSql: (p) => `(l.company_name ilike ${p} escape '!' or l.contact_name ilike ${p} escape '!' or l.email ilike ${p} escape '!')`,
  fields: {
    company_name: { sql: 'l.company_name', kind: 'text', accessField: 'company_name', sortable: true },
    contact_name: { sql: 'l.contact_name', kind: 'text', accessField: 'contact_name', sortable: true },
    status: { sql: 'l.status', kind: 'text', accessField: 'status', sortable: true },
    source: { sql: 'l.source', kind: 'text', accessField: 'source', sortable: true },
    estimated_amount: { sql: 'l.estimated_amount', kind: 'number', accessField: 'estimated_amount', sortable: true },
    email: { sql: 'l.email', kind: 'text', accessField: 'email' },
    owner_id: { sql: 'l.owner_id', kind: 'uuid', accessField: 'owner_id' },
    touched_at: { sql: 'l.touched_at', kind: 'date', sortable: true },
    created_at: { sql: 'l.created_at', kind: 'date', sortable: true },
  },
};

const CONTACT_CONFIG: ObjectConfig = {
  accessType: 'Contact',
  customType: 'contact',
  defaultSort: { field: 'name', dir: 'asc' },
  ownerSql: 'c.owner_id',
  searchSql: (p) => `(c.name ilike ${p} escape '!' or c.email ilike ${p} escape '!' or a.name ilike ${p} escape '!')`,
  fields: {
    name: { sql: 'c.name', kind: 'text', accessField: 'name', sortable: true },
    title: { sql: 'c.title', kind: 'text', accessField: 'title', sortable: true },
    department: { sql: 'c.department', kind: 'text', accessField: 'department', sortable: true },
    email: { sql: 'c.email', kind: 'text', accessField: 'email', sortable: true },
    is_primary: { sql: 'c.is_primary', kind: 'boolean', accessField: 'is_primary' },
    account_id: { sql: 'c.account_id', kind: 'uuid', accessField: 'account_id' },
    owner_id: { sql: 'c.owner_id', kind: 'uuid', accessField: 'owner_id' },
  },
};

const ACCOUNT_CONFIG: ObjectConfig = {
  accessType: 'Account',
  customType: 'account',
  defaultSort: { field: 'name', dir: 'asc' },
  ownerSql: 'a.owner_id',
  searchSql: (p) => `(a.name ilike ${p} escape '!' or a.industry ilike ${p} escape '!')`,
  fields: {
    name: { sql: 'a.name', kind: 'text', accessField: 'name', sortable: true },
    industry: { sql: 'a.industry', kind: 'text', accessField: 'industry', sortable: true },
    owner_id: { sql: 'a.owner_id', kind: 'uuid', accessField: 'owner_id' },
    created_at: { sql: 'a.created_at', kind: 'date', sortable: true },
  },
};

const TASK_CONFIG: ObjectConfig = {
  accessType: 'Task',
  defaultSort: { field: 'due_date', dir: 'asc' },
  ownerSql: 't.assignee_id',
  searchSql: (p) => `(t.title ilike ${p} escape '!' or t.notes ilike ${p} escape '!')`,
  fields: {
    title: { sql: 't.title', kind: 'text', accessField: 'title', sortable: true },
    kind: { sql: 't.kind', kind: 'text', accessField: 'kind', sortable: true },
    status: { sql: 't.status', kind: 'text', accessField: 'status', sortable: true },
    priority: { sql: 't.priority', kind: 'text', accessField: 'priority', sortable: true },
    due_date: { sql: 't.due_date', kind: 'date', accessField: 'due_date', sortable: true },
    assignee_id: { sql: 't.assignee_id', kind: 'uuid', accessField: 'assignee_id' },
    created_at: { sql: 't.created_at', kind: 'date', sortable: true },
  },
};

const OBJECT_CONFIGS: Record<ViewObjectType, ObjectConfig> = {
  deal: DEAL_CONFIG,
  lead: LEAD_CONFIG,
  contact: CONTACT_CONFIG,
  account: ACCOUNT_CONFIG,
  task: TASK_CONFIG,
};

const CUSTOM_ALIAS: Record<ViewObjectType, string> = {
  deal: 'v.custom',
  lead: 'l.custom',
  contact: 'c.custom',
  account: 'a.custom',
  task: "('{}'::jsonb)",
};

type FilterRule = { field: string; operator: FilterOperator; value?: unknown };
type FilterGroup = { combinator: 'and' | 'or'; not?: boolean; rules: Array<FilterRule | FilterGroup> };
type SortSpec = { field: string; dir: 'asc' | 'desc' };

const MAX_FILTER_DEPTH = 3;
const MAX_FILTER_RULES = 25;
const CUSTOM_KEY_RE = /^custom\.([a-z][a-z0-9_]{0,39})$/;
const likePattern = (term: string) => `%${term.replace(/[!%_]/g, '!$&')}%`;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function resolveField(
  objectType: ViewObjectType,
  cfg: ObjectConfig,
  customMap: Map<string, CustomFieldDef>,
  readableFields: Set<string>,
  rawField: string,
  forSort: boolean,
): { sql: string; kind: FieldSpec['kind'] } {
  if (typeof rawField !== 'string' || !rawField) {
    throw new HttpError(422, '絞り込み項目が正しくありません。', 'VALIDATION_ERROR');
  }
  const core = cfg.fields[rawField];
  if (core) {
    if (forSort && !core.sortable) {
      throw new HttpError(422, `この項目では並び替えできません: ${rawField}`, 'VALIDATION_ERROR');
    }
    if (core.accessField && !readableFields.has(core.accessField)) {
      // Oracle prevention: never allow filtering/sorting on a field the caller cannot read.
      throw new HttpError(403, '参照権限のない項目での絞り込み・並び替えはできません。', 'NO_GRANT');
    }
    return { sql: core.sql, kind: core.kind };
  }

  const cm = CUSTOM_KEY_RE.exec(rawField);
  if (cm && cfg.customType) {
    const def = customMap.get(cm[1]);
    if (!def || !def.active) {
      throw new HttpError(422, `未知または無効なカスタム項目です: ${rawField}`, 'VALIDATION_ERROR');
    }
    // Parameterize JSONB key extraction via safe literal regex-validated key.
    const expr = `(${CUSTOM_ALIAS[objectType]}->>'${def.key}')`;
    if (def.type === 'number' || def.type === 'integer') {
      return { sql: `(case when ${expr} ~ '^-?[0-9]+(\\.[0-9]+)?$' then (${expr})::numeric else null end)`, kind: 'number' };
    }
    if (def.type === 'date') {
      return { sql: `(case when ${expr} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then (${expr})::date else null end)`, kind: 'date' };
    }
    if (def.type === 'boolean') {
      return { sql: `(case when ${expr} in ('true','false') then (${expr})::boolean else null end)`, kind: 'boolean' };
    }
    return { sql: expr, kind: 'text' };
  }

  throw new HttpError(422, `使用できない項目です: ${rawField}`, 'VALIDATION_ERROR');
}

function coerceScalar(kind: FieldSpec['kind'], value: unknown): string | number | boolean {
  if (kind === 'uuid') {
    const s = String(value ?? '').trim();
    if (!isUuid(s)) throw new HttpError(422, 'ID は UUID 形式で指定してください。', 'VALIDATION_ERROR');
    return s;
  }
  if (kind === 'number') {
    const n = typeof value === 'number' ? value : Number(String(value ?? '').trim());
    if (!Number.isFinite(n)) throw new HttpError(422, '数値の絞り込み値が正しくありません。', 'VALIDATION_ERROR');
    return n;
  }
  if (kind === 'boolean') {
    if (typeof value === 'boolean') return value;
    const s = String(value ?? '').trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
    throw new HttpError(422, '真偽値の絞り込み値が正しくありません。', 'VALIDATION_ERROR');
  }
  if (kind === 'date') {
    return day(value, '日付');
  }
  const s = String(value ?? '').trim();
  if (s.length > 200) throw new HttpError(422, '絞り込み値が長すぎます。', 'VALIDATION_ERROR');
  return s;
}

/**
 * Compiles a react-querybuilder-compatible JSON tree into parameterized SQL using strict field/operator allowlists.
 * Throws 403 NO_GRANT if any field is outside the caller's AccessKit readable fields (oracle prevention).
 */
function compileFilterGroup(
  groupInput: unknown,
  objectType: ViewObjectType,
  cfg: ObjectConfig,
  customMap: Map<string, CustomFieldDef>,
  readableFields: Set<string>,
  params: unknown[],
): string {
  if (groupInput === undefined || groupInput === null) return '';
  let ruleCount = 0;

  const compile = (node: unknown, depth: number): string => {
    if (!isPlainObject(node)) throw new HttpError(422, '絞り込み条件の形式が正しくありません。', 'VALIDATION_ERROR');
    if (depth > MAX_FILTER_DEPTH) throw new HttpError(422, '絞り込み条件の階層が深すぎます。', 'VALIDATION_ERROR');
    const combinator = node.combinator === 'or' ? 'OR' : node.combinator === 'and' ? 'AND' : null;
    if (!combinator) throw new HttpError(422, 'combinator は and または or で指定してください。', 'VALIDATION_ERROR');
    if (!Array.isArray(node.rules)) throw new HttpError(422, 'rules は配列で指定してください。', 'VALIDATION_ERROR');
    if (node.rules.length === 0) return '';

    const parts: string[] = [];
    for (const entry of node.rules) {
      if (!isPlainObject(entry)) throw new HttpError(422, '絞り込みルールが正しくありません。', 'VALIDATION_ERROR');
      if ('rules' in entry) {
        const sub = compile(entry, depth + 1);
        if (sub) parts.push(`(${sub})`);
        continue;
      }
      ruleCount += 1;
      if (ruleCount > MAX_FILTER_RULES) throw new HttpError(422, `絞り込み条件は最大 ${MAX_FILTER_RULES} 件までです。`, 'VALIDATION_ERROR');

      const op = String(entry.operator ?? '') as FilterOperator;
      if (!OPERATORS.includes(op)) throw new HttpError(422, `使用できない演算子です: ${op}`, 'VALIDATION_ERROR');
      const field = resolveField(objectType, cfg, customMap, readableFields, String(entry.field ?? ''), false);

      if (op === 'null') {
        parts.push(field.kind === 'text' ? `(${field.sql} is null or ${field.sql} = '')` : `(${field.sql} is null)`);
      } else if (op === 'notNull') {
        parts.push(field.kind === 'text' ? `(${field.sql} is not null and ${field.sql} <> '')` : `(${field.sql} is not null)`);
      } else if (op === 'contains') {
        if (field.kind !== 'text') throw new HttpError(422, 'contains は文字列項目でのみ使用できます。', 'VALIDATION_ERROR');
        params.push(likePattern(String(coerceScalar('text', entry.value))));
        parts.push(`${field.sql} ilike $${params.length} escape '!'`);
      } else if (op === 'in') {
        const rawList = Array.isArray(entry.value)
          ? entry.value
          : String(entry.value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        if (!rawList.length || rawList.length > 50) throw new HttpError(422, 'in 演算子は1〜50件の値を指定してください。', 'VALIDATION_ERROR');
        const coerced = rawList.map((v) => coerceScalar(field.kind, v));
        params.push(coerced);
        const cast = field.kind === 'number' ? '::numeric[]' : field.kind === 'date' ? '::date[]' : field.kind === 'boolean' ? '::boolean[]' : field.kind === 'uuid' ? '::uuid[]' : '::text[]';
        parts.push(`${field.sql} = any($${params.length}${cast})`);
      } else {
        if ((field.kind === 'text' || field.kind === 'uuid') && (op === '>=' || op === '<=')) {
          throw new HttpError(422, '大小比較は数値・日付項目でのみ使用できます。', 'VALIDATION_ERROR');
        }
        const val = coerceScalar(field.kind, entry.value);
        params.push(val);
        const p = `$${params.length}`;
        const sqlOp = op === '=' ? '=' : op === '!=' ? '<>' : op === '>=' ? '>=' : '<=';
        parts.push(`${field.sql} ${sqlOp} ${p}`);
      }
    }
    if (!parts.length) return '';
    const joined = parts.join(` ${combinator} `);
    return node.not === true ? `not (${joined})` : joined;
  };

  return compile(groupInput, 1);
}

function compileSort(
  sortInput: unknown,
  objectType: ViewObjectType,
  cfg: ObjectConfig,
  customMap: Map<string, CustomFieldDef>,
  readableFields: Set<string>,
): { orderBy: string; normalized: SortSpec } {
  if (sortInput === undefined || sortInput === null) {
    const def = cfg.fields[cfg.defaultSort.field];
    return {
      orderBy: `${def.sql} ${cfg.defaultSort.dir} nulls last`,
      normalized: { ...cfg.defaultSort },
    };
  }
  if (!isPlainObject(sortInput)) throw new HttpError(422, '並び順の形式が正しくありません。', 'VALIDATION_ERROR');
  const dir = sortInput.dir === 'desc' ? 'desc' : sortInput.dir === 'asc' ? 'asc' : null;
  if (!dir) throw new HttpError(422, 'dir は asc または desc で指定してください。', 'VALIDATION_ERROR');
  const rawField = String(sortInput.field ?? cfg.defaultSort.field);
  const spec = resolveField(objectType, cfg, customMap, readableFields, rawField, true);
  return { orderBy: `${spec.sql} ${dir} nulls last`, normalized: { field: rawField, dir } };
}

function normalizeColumns(columnsInput: unknown): string[] {
  if (columnsInput === undefined || columnsInput === null) return [];
  if (!Array.isArray(columnsInput) || columnsInput.length > 30) {
    throw new HttpError(422, '表示列の指定が正しくありません。', 'VALIDATION_ERROR');
  }
  return [...new Set(columnsInput.map((c) => {
    if (typeof c !== 'string' || !/^[a-z][a-z0-9_.]{0,60}$/.test(c)) {
      throw new HttpError(422, '表示列名に不正な文字が含まれています。', 'VALIDATION_ERROR');
    }
    return c;
  }))];
}

function savedViewDto(row: Record<string, any>, fallbackOwnerName = '') {
  return {
    id: row.id,
    objectType: row.object_type,
    ownerId: row.owner_id,
    ownerName: row.owner_name ?? fallbackOwnerName,
    name: row.name,
    scope: row.scope,
    filter: row.filter_json ?? { combinator: 'and', rules: [] },
    sort: row.sort_json ?? { field: 'close_date', dir: 'asc' },
    columns: Array.isArray(row.columns_json) ? row.columns_json : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadFilterContext(q: Q, ctx: Ctx, objectType: ViewObjectType) {
  const cfg = OBJECT_CONFIGS[objectType];
  const decision = check(ctx, cfg.accessType, 'read');
  if (!decision.allow) throw new HttpError(403, 'この一覧を参照する権限がありません。', 'NO_GRANT');
  const readableFields = new Set(decision.fields);
  const customList = cfg.customType ? await customFieldDefs(q, ctx.tenantId, cfg.customType) : [];
  const customMap = new Map(customList.map((d) => [d.key, d]));
  return { cfg, readableFields, customMap };
}

function rowToDto(ctx: Ctx, objectType: ViewObjectType, r: Record<string, any>): Record<string, any> {
  if (objectType === 'deal') return readDealDto(ctx, r);
  if (objectType === 'lead') {
    return {
      id: r.id, company_name: r.company_name, contact_name: r.contact_name, title: r.title,
      email: r.email, phone: r.phone, source: r.source, status: r.status,
      estimated_amount: Number(r.estimated_amount ?? 0), notes: r.notes, custom: r.custom ?? {},
      owner_id: r.owner_id, owner_name: r.owner_name, version: Number(r.version),
      created_at: r.created_at, updated_at: r.updated_at, touched_at: r.touched_at,
    };
  }
  if (objectType === 'contact') {
    const projected = projectRow(ctx, 'Contact', { id: r.id, version: r.version, tenant_id: ctx.tenantId }, {
      id: String(r.id), account_id: String(r.account_id), name: String(r.name),
      title: String(r.title ?? ''), department: String(r.department ?? ''), email: String(r.email ?? ''),
      phone: String(r.phone ?? ''), mobile: String(r.mobile ?? ''), is_primary: Boolean(r.is_primary),
      owner_id: String(r.owner_id),
    });
    if (!projected) throw new HttpError(403, 'この担当者を読む権限がありません。', 'NO_GRANT');
    return {
      id: projected.id, account_id: projected.account_id, account_name: r.account_name,
      owner_id: projected.owner_id, owner_name: r.owner_name, name: projected.name,
      title: projected.title, department: projected.department, email: projected.email,
      phone: projected.phone, mobile: projected.mobile, is_primary: projected.is_primary,
      custom: r.custom ?? {}, version: Number(r.version),
    };
  }
  if (objectType === 'account') {
    return {
      id: r.id, name: r.name, industry: r.industry, website: r.website, phone: r.phone,
      address: r.address, description: r.description, owner_id: r.owner_id, owner_name: r.owner_name,
      custom: r.custom ?? {}, version: Number(r.version), created_at: r.created_at,
    };
  }
  return {
    id: r.id, title: r.title, kind: r.kind, status: r.status, priority: r.priority,
    due_date: r.due_date ?? null, notes: r.notes, assignee_id: r.assignee_id, assignee_name: r.assignee_name,
    deal_id: r.deal_id ?? null, account_id: r.account_id ?? null, version: Number(r.version),
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

export function mountViews(app: Hono<AppEnv>, db: Db): void {
  // Server-side paginated query with allowlisted filter/sort + AccessKit oracle check.
  app.post('/views/query', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['objectType', 'page', 'pageSize', 'search', 'ownerId', 'statusTab', 'filter', 'sort']);
    const objectType = oneOf(b.objectType, OBJECT_TYPES, '対象オブジェクト') as ViewObjectType;
    const pageRaw = b.page === undefined ? 1 : Number(b.page);
    const pageSizeRaw = b.pageSize === undefined ? 25 : Number(b.pageSize);
    const page = Number.isInteger(pageRaw) && pageRaw >= 1 ? Math.min(pageRaw, 10_000) : 1;
    const pageSize = Number.isInteger(pageSizeRaw) && pageSizeRaw >= 1 ? Math.min(pageSizeRaw, 200) : 25;
    const offset = (page - 1) * pageSize;

    const result = await db.read(async (q) => {
      const { cfg, readableFields, customMap } = await loadFilterContext(q, ctx, objectType);
      const params: unknown[] = [ctx.tenantId, ctx.userId];
      const wheres: string[] = [];

      if (b.ownerId !== undefined && b.ownerId !== null && b.ownerId !== '') {
        params.push(uuid(b.ownerId, '担当者'));
        wheres.push(`${cfg.ownerSql} = $${params.length}`);
      }
      if (typeof b.search === 'string' && b.search.trim()) {
        params.push(likePattern(b.search.trim().slice(0, 120)));
        wheres.push(cfg.searchSql(`$${params.length}`));
      }
      if (objectType === 'deal' && typeof b.statusTab === 'string' && b.statusTab) {
        if (b.statusTab === 'open') wheres.push('v.is_open');
        else if (b.statusTab === 'stalled') wheres.push('v.is_stalled');
        else if (b.statusTab === 'overdue') wheres.push('v.is_overdue');
        else if (b.statusTab === 'won') wheres.push("v.stage = 'won'");
        else if (b.statusTab === 'lost') wheres.push("v.stage = 'lost'");
        else if (b.statusTab !== 'all') throw new HttpError(422, '絞り込みタブが正しくありません。', 'VALIDATION_ERROR');
      }

      const compiledFilter = compileFilterGroup(b.filter, objectType, cfg, customMap, readableFields, params);
      if (compiledFilter) wheres.push(`(${compiledFilter})`);
      const { orderBy } = compileSort(b.sort, objectType, cfg, customMap, readableFields);

      let cte = '';
      let fromClause = '';
      let selectCols = '';
      let idCol = '';
      if (objectType === 'deal') {
        cte = `with ${VISIBLE_DEALS} `;
        fromClause = 'from v';
        selectCols = DEAL_COLS;
        idCol = 'v.id';
      } else if (objectType === 'lead') {
        fromClause = 'from rock.lead l join rock.app_user u on u.id = l.owner_id and u.tenant_id = l.tenant_id';
        wheres.unshift('l.tenant_id = $1 and l.archived_at is null and l.owner_id in (select user_id from rock.visible_users($1, $2))');
        selectCols = 'l.id, l.company_name, l.contact_name, l.title, l.email, l.phone, l.source, l.status, l.estimated_amount, l.notes, l.custom, l.owner_id, u.name as owner_name, l.version, l.created_at, l.updated_at, l.touched_at';
        idCol = 'l.id';
      } else if (objectType === 'contact') {
        fromClause = 'from rock.contact c join rock.account a on a.id = c.account_id and a.tenant_id = c.tenant_id join rock.app_user u on u.id = c.owner_id and u.tenant_id = c.tenant_id';
        wheres.unshift('c.tenant_id = $1 and c.archived_at is null and c.owner_id in (select user_id from rock.visible_users($1, $2))');
        selectCols = 'c.id, c.account_id, a.name as account_name, c.owner_id, u.name as owner_name, c.name, c.title, c.department, c.email, c.phone, c.mobile, c.is_primary, c.custom, c.version';
        idCol = 'c.id';
      } else if (objectType === 'account') {
        fromClause = 'from rock.account a join rock.app_user u on u.id = a.owner_id and u.tenant_id = a.tenant_id';
        wheres.unshift('a.tenant_id = $1 and a.archived_at is null and $2::uuid is not null');
        selectCols = 'a.id, a.name, a.industry, a.website, a.phone, a.address, a.description, a.owner_id, u.name as owner_name, a.custom, a.version, a.created_at';
        idCol = 'a.id';
      } else {
        fromClause = 'from rock.task t join rock.app_user au on au.id = t.assignee_id and au.tenant_id = t.tenant_id';
        wheres.unshift(`t.tenant_id = $1 and t.archived_at is null and t.assignee_id in (select user_id from rock.visible_users($1, $2))
          and (t.deal_id is null or exists (select 1 from rock.deal vd where vd.id = t.deal_id and vd.tenant_id = $1 and vd.archived_at is null and vd.owner_id in (select user_id from rock.visible_users($1, $2))))
          and (t.contact_id is null or exists (select 1 from rock.contact vc where vc.id = t.contact_id and vc.tenant_id = $1 and vc.archived_at is null and vc.owner_id in (select user_id from rock.visible_users($1, $2))))
          and (t.lead_id is null or exists (select 1 from rock.lead vl where vl.id = t.lead_id and vl.tenant_id = $1 and vl.archived_at is null and vl.owner_id in (select user_id from rock.visible_users($1, $2))))
          and (t.account_id is null or exists (select 1 from rock.account va where va.id = t.account_id and va.tenant_id = $1 and va.archived_at is null))`);
        selectCols = 't.id, t.title, t.kind, t.status, t.priority, t.due_date, t.notes, t.assignee_id, au.name as assignee_name, t.deal_id, t.account_id, t.version, t.created_at, t.updated_at';
        idCol = 't.id';
      }

      const whereSql = wheres.length ? ` where ${wheres.join(' and ')}` : '';
      const total = Number((await q(`${cte}select count(*)::int as n ${fromClause}${whereSql}`, params)).rows[0].n);
      const pageParams = [...params, pageSize, offset];
      const records = (await q(
        `${cte}select ${selectCols} ${fromClause}${whereSql} order by ${orderBy}, ${idCol} asc limit $${pageParams.length - 1} offset $${pageParams.length}`,
        pageParams,
      )).rows;
      return {
        items: records.map((r) => rowToDto(ctx, objectType, r)),
        total,
        page,
        pageSize,
        hasMore: offset + records.length < total,
      };
    });
    return c.json(result);
  });

  // Saved views CRUD
  app.get('/views', async (c) => {
    const ctx = c.var.ctx;
    const rawType = c.req.query('objectType');
    const objectType = rawType ? oneOf(rawType, OBJECT_TYPES, '対象オブジェクト') : null;
    const items = await db.read(async (q) => {
      const params: unknown[] = [ctx.tenantId, ctx.userId];
      let filterSql = '';
      if (objectType) {
        params.push(objectType);
        filterSql = `and sv.object_type = $${params.length}`;
      }
      const records = (await q(
        `select sv.id, sv.object_type, sv.owner_id, u.name as owner_name, sv.name, sv.scope,
                sv.filter_json, sv.sort_json, sv.columns_json, sv.created_at, sv.updated_at
           from rock.saved_view sv
           join rock.app_user u on u.id = sv.owner_id and u.tenant_id = sv.tenant_id
          where sv.tenant_id = $1
            and (sv.owner_id = $2 or sv.scope = 'team')
            ${filterSql}
          order by sv.scope desc, sv.name asc, sv.id asc`,
        params,
      )).rows;
      return records.map((r) => savedViewDto(r));
    });
    return c.json({ items });
  });

  app.post('/views', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['objectType', 'name', 'scope', 'filter', 'sort', 'columns']);
    const objectType = oneOf(b.objectType, OBJECT_TYPES, '対象オブジェクト') as ViewObjectType;
    const name = text(b.name, 'ビュー名', 80);
    const scope = b.scope === undefined ? 'personal' : oneOf(b.scope, SCOPES, '公開範囲');
    if (scope === 'team' && !ctx.roles?.includes('manager') && !ctx.isAdmin) {
      await recordDenied(db, ctx, 'saved_view.create', 'saved_view', '', { reason: 'NO_GRANT', scope: 'team' });
      throw new HttpError(403, 'チーム共有ビューの作成は上長以上の権限が必要です。', 'NO_GRANT');
    }
    const columns = normalizeColumns(b.columns);
    const saved = await db.write(async (q) => {
      const { cfg, readableFields, customMap } = await loadFilterContext(q, ctx, objectType);
      const dummyParams: unknown[] = [];
      compileFilterGroup(b.filter, objectType, cfg, customMap, readableFields, dummyParams);
      const { normalized: sortNorm } = compileSort(b.sort, objectType, cfg, customMap, readableFields);
      const filterJson = isPlainObject(b.filter) ? b.filter : { combinator: 'and', rules: [] };
      const inserted = (await q(
        `insert into rock.saved_view (tenant_id, owner_id, object_type, name, scope, filter_json, sort_json, columns_json)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb)
         returning id, object_type, owner_id, name, scope, filter_json, sort_json, columns_json, created_at, updated_at`,
        [ctx.tenantId, ctx.userId, objectType, name, scope, JSON.stringify(filterJson), JSON.stringify(sortNorm), JSON.stringify(columns)],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'saved_view.create', objectType: 'saved_view', objectId: inserted.id, detail: { objectType, scope } });
      return savedViewDto(inserted, ctx.name ?? '');
    });
    return c.json(saved, 201);
  });

  app.patch('/views/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), '保存ビューが見つかりません。');
    const b = only(await readJson(c), ['name', 'scope', 'filter', 'sort', 'columns']);
    const saved = await db.write(async (q) => {
      const cur = (await q(
        `select id, object_type, owner_id, name, scope, filter_json, sort_json, columns_json
           from rock.saved_view where id = $1 and tenant_id = $2 for update`,
        [id, ctx.tenantId],
      )).rows[0];
      if (!cur || (cur.scope === 'personal' && cur.owner_id !== ctx.userId)) {
        throw new HttpError(404, '保存ビューが見つかりません。');
      }
      if (cur.owner_id !== ctx.userId && !ctx.isAdmin) {
        throw new HttpError(403, '他の利用者が作成した共有ビューは変更できません。', 'NO_GRANT');
      }
      const nextScope = b.scope === undefined ? cur.scope : oneOf(b.scope, SCOPES, '公開範囲');
      if (nextScope === 'team' && !ctx.roles?.includes('manager') && !ctx.isAdmin) {
        throw new HttpError(403, 'チーム共有ビューへの変更は上長以上の権限が必要です。', 'NO_GRANT');
      }
      const objectType = cur.object_type as ViewObjectType;
      const { cfg, readableFields, customMap } = await loadFilterContext(q, ctx, objectType);
      const nextName = b.name === undefined ? cur.name : text(b.name, 'ビュー名', 80);
      const nextFilter = b.filter === undefined ? cur.filter_json : (compileFilterGroup(b.filter, objectType, cfg, customMap, readableFields, []), b.filter);
      const nextSort = b.sort === undefined ? cur.sort_json : compileSort(b.sort, objectType, cfg, customMap, readableFields).normalized;
      const nextCols = b.columns === undefined ? cur.columns_json : normalizeColumns(b.columns);
      const updated = (await q(
        `update rock.saved_view
            set name = $2, scope = $3, filter_json = $4::jsonb, sort_json = $5::jsonb, columns_json = $6::jsonb, updated_at = now()
          where id = $1 and tenant_id = $7
          returning id, object_type, owner_id, name, scope, filter_json, sort_json, columns_json, created_at, updated_at`,
        [id, nextName, nextScope, JSON.stringify(nextFilter), JSON.stringify(nextSort), JSON.stringify(nextCols), ctx.tenantId],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'saved_view.update', objectType: 'saved_view', objectId: id, detail: { scope: nextScope } });
      return savedViewDto(updated, ctx.name ?? '');
    });
    return c.json(saved);
  });

  app.delete('/views/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), '保存ビューが見つかりません。');
    await db.write(async (q) => {
      const cur = (await q('select id, owner_id, scope from rock.saved_view where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
      if (!cur || (cur.scope === 'personal' && cur.owner_id !== ctx.userId)) {
        throw new HttpError(404, '保存ビューが見つかりません。');
      }
      if (cur.owner_id !== ctx.userId && !ctx.isAdmin) {
        throw new HttpError(403, '他の利用者が作成した共有ビューは削除できません。', 'NO_GRANT');
      }
      await q('delete from rock.saved_view where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
      await recordAudit(q, ctx, { action: 'saved_view.delete', objectType: 'saved_view', objectId: id });
    });
    return c.json({ ok: true });
  });

  // Bulk deal edit (update or archive up to 100 deals with per-deal AccessKit + Layer-2 visibility + audit).
  app.post('/deals/bulk', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['ids', 'action', 'patch', 'versions']);
    if (!Array.isArray(b.ids) || b.ids.length === 0 || b.ids.length > 100) {
      throw new HttpError(422, '対象商談は1〜100件のUUIDで指定してください。', 'VALIDATION_ERROR');
    }
    const versionsMap = isPlainObject(b.versions) ? b.versions as Record<string, unknown> : null;
    const action = oneOf(b.action, ['update', 'archive'] as const, '操作');
    const uniqueIds = [...new Set(b.ids.map((x) => {
      if (typeof x !== 'string' || !isUuid(x)) throw new HttpError(422, '商談IDが正しくありません。', 'VALIDATION_ERROR');
      return x;
    }))].sort();

    let patchBody: Record<string, unknown> = {};
    if (action === 'update') {
      if (!isPlainObject(b.patch)) throw new HttpError(422, '更新内容を指定してください。', 'VALIDATION_ERROR');
      patchBody = only(b.patch, ['stage', 'closeDate', 'nextStep', 'nextStepDueDate', 'lostReason', 'custom']);
      if (Object.keys(patchBody).length === 0) throw new HttpError(422, '更新する項目を1つ以上指定してください。', 'VALIDATION_ERROR');
    }

    const updated: string[] = [];
    const failed: { id: string; code: string; message: string }[] = [];

    for (const id of uniqueIds) {
      try {
        await db.write(async (q) => {
          const cur = await dealForUpdate(q, ctx, id);
          const expectedVersion = versionsMap && Object.prototype.hasOwnProperty.call(versionsMap, id) ? Number(versionsMap[id]) : cur.version;
          if (expectedVersion !== cur.version) {
            throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。', 'STALE_DEAL_VERSION');
          }
          if (action === 'archive') {
            assertAllowed(ctx, 'Deal', 'archive', cur);
            await q('update rock.deal set archived_at = now(), updated_at = now(), version = version + 1 where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
            await recordAudit(q, ctx, { action: 'deal.archive', objectType: 'deal', objectId: id });
            await emitEvent(q, ctx, { type: 'deal.archived', aggregateType: 'deal', aggregateId: id, payload: {} });
          } else {
            await updateDealInTx(q, ctx, id, { version: expectedVersion, ...patchBody });
          }
        });
        updated.push(id);
      } catch (e) {
        if (e instanceof HttpError) {
          failed.push({ id, code: e.code || 'ERROR', message: e.message });
        } else {
          failed.push({ id, code: 'BULK_ITEM_FAILED', message: '更新できませんでした。' });
        }
      }
    }

    let summaryAuditRecorded = true;
    try {
      await db.write((q) => recordAudit(q, ctx, {
        action: action === 'archive' ? 'deal.bulk_archive' : 'deal.bulk_update',
        objectType: 'deal',
        objectId: updated[0] ?? '',
        detail: { requested: uniqueIds.length, updatedCount: updated.length, failedCount: failed.length, fields: Object.keys(patchBody) },
      }));
    } catch (auditErr) {
      summaryAuditRecorded = false;
      logServerError(newErrorId(), 'deals.bulk.summary_audit', auditErr);
    }

    return c.json({ updated, failed, summaryAuditRecorded });
  });
}
