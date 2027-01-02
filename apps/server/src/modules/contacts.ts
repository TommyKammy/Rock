import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { OPEN, type Ctx, HttpError, VISIBLE_DEALS, assertAssignable, ownerVisiblePredicate } from '../access.ts';
import { emitEvent, readWithDeniedAudit, recordAudit, writeWithDeniedAudit } from '../audit.ts';
import { assertAllowed, projectRow, validatePatch } from '../authz.ts';
import { readJson, requireId } from '../http.ts';
import { withLockConflictDb } from '../lock-conflict.ts';
import { bad, bool, email, only, text, uuid } from '../validation.ts';
import { customFieldDefs, normalizeCustomValues } from './admin.ts';

// Contacts (取引先担当者) and account profile / archive use cases.
// Layer 2: a contact (PII included) is visible only to its owner and the roles above that owner,
// in the same tenant and while not archived. Invisible and missing contacts return the same 404.
// Account profiles are shared across the tenant, but their embedded contacts are filtered the same way.

const CONTACT_NOT_FOUND = '担当者が見つかりません。';
const ACCOUNT_NOT_FOUND = '取引先が見つかりません。';
const STALE_VERSION = '古い版です。ほかの人が先に更新しました。最新の内容を読み直してください。';
const ACCOUNT_READONLY = 'この取引先は、担当者とその上長だけが編集できます。';
export const CONTACT_ANONYMIZED_MSG = '匿名化済みの担当者は変更・関連付けできません。新しく担当者を登録してください。';
export const throwContactAnonymized = (): never => {
  throw new HttpError(422, CONTACT_ANONYMIZED_MSG, 'CONTACT_ANONYMIZED');
};

const CONTACT_SELECT = `select c.id, c.tenant_id, c.account_id, a.name as account_name, c.owner_id, u.name as owner_name,
    c.name, c.title, c.department, c.email, c.phone, c.mobile, c.is_primary, c.custom, c.version, c.anonymized_at
  from rock.contact c
  join rock.account a on a.id = c.account_id and a.tenant_id = c.tenant_id
  join rock.app_user u on u.id = c.owner_id and u.tenant_id = c.tenant_id`;

/** Layer 2 predicate. $1 = tenant, $2 = caller. */
const VISIBLE_CONTACT = `c.tenant_id = $1 and c.archived_at is null
  and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')}`;

const CONTACT_LIMITS = { name: 100, title: 60, department: 60, email: 254, phone: 40, mobile: 40 } as const;

const CONTACT_CREATE_API_TO_DB: Record<string, string> = {
  name: 'name', accountId: 'account_id', title: 'title', department: 'department', email: 'email',
  phone: 'phone', mobile: 'mobile', isPrimary: 'is_primary', ownerId: 'owner_id',
};

/** AccessKit sees only the contract fields; account_name / owner_name / custom / version are host data. */
function contactAccessValues(row: Record<string, any>): Record<string, unknown> {
  return {
    id: String(row.id), account_id: String(row.account_id), name: String(row.name),
    title: String(row.title ?? ''), department: String(row.department ?? ''), email: String(row.email ?? ''),
    phone: String(row.phone ?? ''), mobile: String(row.mobile ?? ''), is_primary: Boolean(row.is_primary),
    owner_id: String(row.owner_id), reports_to_contact_id: '',
  };
}

/** Contact DTO: only fields AccessKit allows the caller to read, plus host-computed columns. */
function contactDto(ctx: Ctx, row: Record<string, any>, opts: { includeAnonymized?: boolean; includeArchived?: boolean } = {}): Record<string, any> {
  const projected = projectRow(
    ctx, 'Contact',
    { id: row.id, version: row.version, tenant_id: row.tenant_id ?? ctx.tenantId },
    contactAccessValues(row),
  );
  if (!projected) throw new HttpError(403, 'この担当者を読む権限がありません。', 'NO_GRANT');
  return {
    id: projected.id, account_id: projected.account_id, account_name: row.account_name,
    owner_id: projected.owner_id, owner_name: row.owner_name,
    name: projected.name, title: projected.title, department: projected.department,
    email: projected.email, phone: projected.phone, mobile: projected.mobile,
    is_primary: projected.is_primary, custom: row.custom ?? {}, version: row.version,
    ...(opts.includeAnonymized ? { anonymized: row.anonymized_at !== null && row.anonymized_at !== undefined } : {}),
    ...(opts.includeArchived && row.archived_at !== undefined ? { archived_at: row.archived_at } : {}),
  };
}

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, '\\$&');
}

/** Locks a visible, non-archived contact for writing. Invisible, archived and missing ids all give the same 404. */
async function contactForUpdate(q: Q, ctx: Ctx, id: string): Promise<Record<string, any> & { id: string; version: number; tenant_id: string; account_id: string }> {
  const r = await q(
    `select c.* from rock.contact c where c.id = $3 and ${VISIBLE_CONTACT} for update`,
    [ctx.tenantId, ctx.userId, id],
  );
  if (!r.rows[0]) throw new HttpError(404, CONTACT_NOT_FOUND);
  return r.rows[0];
}

async function readContact(q: Q, ctx: Ctx, id: string, includeAnonymized = false): Promise<Record<string, any>> {
  const row = (await q(`${CONTACT_SELECT} where c.id = $3 and ${VISIBLE_CONTACT}`, [ctx.tenantId, ctx.userId, id])).rows[0];
  if (!row) throw new HttpError(404, CONTACT_NOT_FOUND);
  return contactDto(ctx, row, { includeAnonymized });
}

/** Reusable projected/visibility-checked contact read (also used by lead conversion). */
export async function readVisibleContact(q: Q, ctx: Ctx, id: string): Promise<Record<string, any>> {
  return readContact(q, ctx, id, false);
}

// ---- contacts

export const listContacts = (db: Db, ctx: Ctx, filter: { accountId?: string | null; q?: string | null; archived?: boolean; includeAnonymized?: boolean } = {}) => db.read(async (q) => {
  const readableFields = new Set(assertAllowed(ctx, 'Contact', 'read'));
  const archived = filter.archived === true;
  const params: unknown[] = [ctx.tenantId, ctx.userId];
  let where = archived ? `c.tenant_id = $1 and c.archived_at is not null and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')}` : VISIBLE_CONTACT;
  const accountId = (filter.accountId ?? '').trim();
  if (accountId) {
    params.push(uuid(accountId, '取引先'));
    where += ` and c.account_id = $${params.length}`;
  }
  const term = (filter.q ?? '').trim();
  if (term) {
    params.push(`%${escapeLike(term)}%`);
    const p = `$${params.length}`;
    const clauses: string[] = [];
    if (readableFields.has('name')) clauses.push(`c.name ilike ${p} escape '\\'`);
    if (readableFields.has('email')) clauses.push(`c.email ilike ${p} escape '\\'`);
    if (readableFields.has('department')) clauses.push(`c.department ilike ${p} escape '\\'`);
    if (readableFields.has('account_id')) clauses.push(`a.name ilike ${p} escape '\\'`);
    if (clauses.length === 0) return [];
    where += ` and (${clauses.join(' or ')})`;
  }
  const select = archived ? CONTACT_SELECT.replace('c.version, c.anonymized_at', 'c.version, c.anonymized_at, c.archived_at') : CONTACT_SELECT;
  const rows = (await q(`${select} where ${where} order by ${archived ? 'c.archived_at desc, ' : ''}a.name, c.is_primary desc, c.name, c.id`, params)).rows;
  return rows.map((row) => contactDto(ctx, row, { includeAnonymized: Boolean(filter.includeAnonymized), includeArchived: archived }));
});

export const getContact = (db: Db, ctx: Ctx, id: string, opts: { includeAnonymized?: boolean } = {}) => readWithDeniedAudit(
  db, ctx,
  { action: 'contact.read', objectType: 'contact', objectId: id, operation: 'read', existenceCheck: { table: 'contact', id } },
  () => db.read((q) => readContact(q, ctx, id, Boolean(opts.includeAnonymized))),
);

export const createContact = (db: Db, ctx: Ctx, body: unknown, opts: { includeAnonymized?: boolean } = {}) => writeWithDeniedAudit(db, ctx, { action: 'contact.create', objectType: 'contact', operation: 'create' }, async (q) => {
  const b = only(body, ['name', 'accountId', 'title', 'department', 'email', 'phone', 'mobile', 'isPrimary', 'ownerId', 'custom']);
  const allowed = new Set(assertAllowed(ctx, 'Contact', 'create'));
  for (const [apiKey, dbKey] of Object.entries(CONTACT_CREATE_API_TO_DB)) {
    if (b[apiKey] !== undefined && !allowed.has(dbKey)) throw new HttpError(422, 'この項目を指定する権限がありません。', 'FIELD_NOT_ALLOWED');
  }
  const accountId = uuid(b.accountId, '取引先');
  const ownerId = b.ownerId === undefined ? ctx.userId : uuid(b.ownerId, '担当者');
  const name = text(b.name, '氏名', CONTACT_LIMITS.name);
  const title = text(b.title ?? '', '役職', CONTACT_LIMITS.title, false);
  const department = text(b.department ?? '', '部署', CONTACT_LIMITS.department, false);
  const emailAddress = email(b.email, 'メールアドレス');
  const phone = text(b.phone ?? '', '電話番号', CONTACT_LIMITS.phone, false);
  const mobile = text(b.mobile ?? '', '携帯電話', CONTACT_LIMITS.mobile, false);
  const isPrimary = b.isPrimary === undefined ? false : bool(b.isPrimary, '主担当');
  const customJson = JSON.stringify(normalizeCustomValues(await customFieldDefs(q, ctx.tenantId, 'contact'), b.custom ?? {}, {}, { partial: false }));
  if (b.ownerId !== undefined) await assertAssignable(q, ctx, ownerId);
  const account = (await q('select 1 from rock.account where id = $1 and tenant_id = $2 and archived_at is null for key share', [accountId, ctx.tenantId])).rowCount;
  if (!account) throw bad('取引先を選んでください。');
  const id = (await q(
    `insert into rock.contact (tenant_id, account_id, owner_id, name, title, department, email, phone, mobile, is_primary, custom)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb) returning id`,
    [ctx.tenantId, accountId, ownerId, name, title, department, emailAddress, phone, mobile, isPrimary, customJson])).rows[0].id;
  await recordAudit(q, ctx, { action: 'contact.create', objectType: 'contact', objectId: id, detail: { accountId } });
  await emitEvent(q, ctx, { type: 'contact.created', aggregateType: 'contact', aggregateId: id, payload: { accountId, ownerId, isPrimary } });
  return readContact(q, ctx, id, Boolean(opts.includeAnonymized));
});

export const updateContact = (db: Db, ctx: Ctx, id: string, body: unknown, opts: { includeAnonymized?: boolean } = {}) => writeWithDeniedAudit(db, ctx, { action: 'contact.update', objectType: 'contact', objectId: id, operation: 'update', existenceCheck: { table: 'contact', id } }, async (q) => {
  const cur = await contactForUpdate(q, ctx, id);
  const b = only(body, ['version', 'name', 'title', 'department', 'email', 'phone', 'mobile', 'isPrimary', 'ownerId', 'custom']);
  // Refuse fields the caller's role may not write before looking at their values (denied attempts are audited).
  const allowed = new Set(assertAllowed(ctx, 'Contact', 'update', cur));
  for (const [apiKey, dbKey] of Object.entries(CONTACT_CREATE_API_TO_DB)) {
    if (b[apiKey] !== undefined && !allowed.has(dbKey)) throw new HttpError(422, 'この項目を変更する権限がありません。', 'FIELD_NOT_ALLOWED');
  }
  if (cur.anonymized_at !== null && cur.anonymized_at !== undefined) throwContactAnonymized();
  if (b.version !== cur.version) throw new HttpError(409, STALE_VERSION);
  const raw: Record<string, unknown> = {};
  if (b.name !== undefined) raw.name = text(b.name, '氏名', CONTACT_LIMITS.name);
  if (b.title !== undefined) raw.title = text(b.title ?? '', '役職', CONTACT_LIMITS.title, false);
  if (b.department !== undefined) raw.department = text(b.department ?? '', '部署', CONTACT_LIMITS.department, false);
  if (b.email !== undefined) raw.email = email(b.email, 'メールアドレス');
  if (b.phone !== undefined) raw.phone = text(b.phone ?? '', '電話番号', CONTACT_LIMITS.phone, false);
  if (b.mobile !== undefined) raw.mobile = text(b.mobile ?? '', '携帯電話', CONTACT_LIMITS.mobile, false);
  if (b.isPrimary !== undefined) raw.is_primary = bool(b.isPrimary, '主担当');
  if (b.ownerId !== undefined) raw.owner_id = uuid(b.ownerId, '担当者');
  let nextCustomJson = JSON.stringify(cur.custom ?? {});
  let customChanged = false;
  if (b.custom !== undefined) {
    const normalized = normalizeCustomValues(await customFieldDefs(q, ctx.tenantId, 'contact'), b.custom, cur.custom ?? {}, { partial: true });
    nextCustomJson = JSON.stringify(normalized);
    customChanged = nextCustomJson !== JSON.stringify(cur.custom ?? {});
  }
  // AccessKit: rep may not touch owner_id (FIELD_NOT_ALLOWED); managers/admins may. No raw fields is a plain action check.
  let checked: Record<string, unknown> = {};
  if (Object.keys(raw).length) checked = validatePatch(ctx, 'Contact', cur, raw);
  else assertAllowed(ctx, 'Contact', 'update', cur);
  const next: Record<string, any> = { ...cur, ...checked };
  if (checked.owner_id !== undefined && checked.owner_id !== cur.owner_id) await assertAssignable(q, ctx, String(checked.owner_id));
  const changed = [...Object.keys(checked).filter((k) => next[k] !== cur[k]), ...(customChanged ? ['custom'] : [])];
  await q(
    `update rock.contact set name = $2, title = $3, department = $4, email = $5, phone = $6, mobile = $7,
       is_primary = $8, owner_id = $9, custom = $11::jsonb, version = version + 1, updated_at = now()
     where id = $1 and tenant_id = $10`,
    [id, next.name, next.title, next.department, next.email, next.phone, next.mobile, next.is_primary, next.owner_id, ctx.tenantId, nextCustomJson]);
  await recordAudit(q, ctx, { action: 'contact.update', objectType: 'contact', objectId: id, detail: { fields: changed } });
  await emitEvent(q, ctx, { type: 'contact.updated', aggregateType: 'contact', aggregateId: id, payload: { fields: changed, accountId: cur.account_id } });
  return readContact(q, ctx, id, Boolean(opts.includeAnonymized));
});

export const archiveContact = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'contact.archive', objectType: 'contact', objectId: id, operation: 'delete', existenceCheck: { table: 'contact', id } }, async (q) => {
  const cur = await contactForUpdate(q, ctx, id);
  const b = only(body, ['version']);
  if (b.version !== cur.version) throw new HttpError(409, STALE_VERSION);
  assertAllowed(ctx, 'Contact', 'archive', cur);
  await q(
    'update rock.contact set archived_at = now(), updated_at = now(), version = version + 1 where id = $1 and tenant_id = $2',
    [id, ctx.tenantId]);
  await recordAudit(q, ctx, { action: 'contact.archive', objectType: 'contact', objectId: id, detail: { accountId: cur.account_id } });
  await emitEvent(q, ctx, { type: 'contact.archived', aggregateType: 'contact', aggregateId: id, payload: { accountId: cur.account_id } });
  return { id, archived: true };
});

// ---- account detail and archive (PATCH /accounts/:id stays in usecases.ts)

export const getAccountDetail = (db: Db, ctx: Ctx, id: string, opts: { includeAnonymized?: boolean } = {}) => readWithDeniedAudit(
  db, ctx,
  { action: 'account.read', objectType: 'account', objectId: id, operation: 'read', existenceCheck: { table: 'account', id } },
  () => db.read(async (q) => {
  const row = (await q(
    `with ${VISIBLE_DEALS}
     select a.id, a.name, a.industry, a.website, a.phone, a.address, a.description,
       a.account_code, a.corporate_number, a.customer_type, a.account_status, a.billing_address, a.payment_terms,
       a.parent_account_id, a.custom,
       a.owner_id, u.name as owner_name, a.version,
       (${ownerVisiblePredicate('a.owner_id', '$1', '$2')}) as can_edit,
       a.created_at, a.updated_at,
       count(v.id) filter (where v.is_open)::int as open_count,
       coalesce(sum(v.amount) filter (where v.is_open), 0)::bigint as open_amount,
       count(v.id) filter (where v.is_stalled)::int as stalled_count
     from rock.account a
     join rock.app_user u on u.id = a.owner_id
     left join v on v.account_id = a.id
     where a.id = $3 and a.tenant_id = $1 and a.archived_at is null
     group by a.id, u.name`, [ctx.tenantId, ctx.userId, id])).rows[0];
  if (!row) throw new HttpError(404, ACCOUNT_NOT_FOUND);
  assertAllowed(ctx, 'Contact', 'read');
  const contacts = (await q(
    `${CONTACT_SELECT} where ${VISIBLE_CONTACT} and c.account_id = $3 order by c.is_primary desc, c.name, c.id`,
    [ctx.tenantId, ctx.userId, id])).rows.map((c) => contactDto(ctx, c, { includeAnonymized: Boolean(opts.includeAnonymized) }));
  return {
    id: row.id, name: row.name, industry: row.industry, website: row.website,
    phone: row.phone, address: row.address, description: row.description,
    account_code: row.account_code ?? '', corporate_number: row.corporate_number ?? '',
    customer_type: row.customer_type ?? 'prospect', account_status: row.account_status ?? 'active',
    billing_address: row.billing_address ?? '', payment_terms: row.payment_terms ?? '',
    parent_account_id: row.parent_account_id ?? null, custom: row.custom ?? {},
    owner_id: row.owner_id, owner_name: row.owner_name, version: Number(row.version),
    can_edit: Boolean(row.can_edit), created_at: row.created_at, updated_at: row.updated_at,
    open_count: Number(row.open_count), open_amount: Number(row.open_amount), stalled_count: Number(row.stalled_count),
    contacts,
  };
  }),
);

export const archiveAccount = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'account.archive', objectType: 'account', objectId: id }, async (q) => {
  const cur = (await q(
    `select a.*, (${ownerVisiblePredicate('a.owner_id', '$1', '$2')}) as can_edit
       from rock.account a where a.id = $3 and a.tenant_id = $1 and a.archived_at is null for update`,
    [ctx.tenantId, ctx.userId, id])).rows[0];
  if (!cur) throw new HttpError(404, ACCOUNT_NOT_FOUND);
  if (!cur.can_edit) throw new HttpError(403, ACCOUNT_READONLY);
  const b = only(body, ['version']);
  if (b.version !== cur.version) throw new HttpError(409, STALE_VERSION);
  assertAllowed(ctx, 'Account', 'archive', cur);
  const openDeal = (await q(
    `select 1 from rock.deal d where d.tenant_id = $1 and d.account_id = $2 and d.archived_at is null and d.stage in ${OPEN} limit 1`,
    [ctx.tenantId, id])).rowCount;
  if (openDeal) throw new HttpError(409, '進行中の商談がある取引先はアーカイブできません。');
  await q(
    'update rock.account set archived_at = now(), updated_at = now(), version = version + 1 where id = $1 and tenant_id = $2',
    [id, ctx.tenantId]);
  await recordAudit(q, ctx, { action: 'account.archive', objectType: 'account', objectId: id, detail: { name: cur.name } });
  await emitEvent(q, ctx, { type: 'account.archived', aggregateType: 'account', aggregateId: id, payload: { name: cur.name } });
  return { id, archived: true };
});

export const restoreContact = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'contact.restore', objectType: 'contact', objectId: id }, async (q) => {
  const cur = (await q(
    `select c.* from rock.contact c where c.id = $3 and c.tenant_id = $1 and c.archived_at is not null and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')} for update`,
    [ctx.tenantId, ctx.userId, id])).rows[0];
  if (!cur) throw new HttpError(404, CONTACT_NOT_FOUND);
  const b = only(body, ['version']);
  if (b.version !== cur.version) throw new HttpError(409, STALE_VERSION);
  assertAllowed(ctx, 'Contact', 'archive', cur);
  const mergedContact = (await q(
    `select 1 from rock.audit_event e
      where e.tenant_id = $1 and e.action = 'contact.merge' and e.outcome = 'success'
        and exists (
          select 1 from jsonb_array_elements_text(
            case when jsonb_typeof(e.detail->'mergedIds') = 'array' then e.detail->'mergedIds' else '[]'::jsonb end
          ) as m(val)
           where lower(m.val) = ($2::uuid)::text
        )
      limit 1`,
    [ctx.tenantId, id],
  )).rowCount;
  if (mergedContact) throw new HttpError(409, 'この担当者は重複統合済みのため復元できません。統合先の担当者を利用してください。');
  const parent = (await q('select 1 from rock.account where id = $1 and tenant_id = $2 and archived_at is null for key share', [cur.account_id, ctx.tenantId])).rowCount;
  if (!parent) throw new HttpError(409, '取引先がアーカイブされています。先に取引先を復元してください。');
  await q('update rock.contact set archived_at = null, updated_at = now(), version = version + 1 where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
  await recordAudit(q, ctx, { action: 'contact.restore', objectType: 'contact', objectId: id, detail: { accountId: cur.account_id } });
  await emitEvent(q, ctx, { type: 'contact.restored', aggregateType: 'contact', aggregateId: id, payload: { accountId: cur.account_id } });
  return { id, restored: true };
});

export const restoreAccount = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'account.restore', objectType: 'account', objectId: id }, async (q) => {
  const cur = (await q(
    `select a.*, (${ownerVisiblePredicate('a.owner_id', '$1', '$2')}) as can_edit
       from rock.account a where a.id = $3 and a.tenant_id = $1 and a.archived_at is not null for update`,
    [ctx.tenantId, ctx.userId, id])).rows[0];
  if (!cur) throw new HttpError(404, ACCOUNT_NOT_FOUND);
  if (!cur.can_edit) throw new HttpError(403, ACCOUNT_READONLY);
  const b = only(body, ['version']);
  if (b.version !== cur.version) throw new HttpError(409, STALE_VERSION);
  assertAllowed(ctx, 'Account', 'archive', cur);
  const mergedAccount = (await q(
    `select 1 from rock.audit_event e
      where e.tenant_id = $1 and e.action = 'account.merge' and e.outcome = 'success'
        and exists (
          select 1 from jsonb_array_elements_text(
            case when jsonb_typeof(e.detail->'mergedIds') = 'array' then e.detail->'mergedIds' else '[]'::jsonb end
          ) as m(val)
           where lower(m.val) = ($2::uuid)::text
        )
      limit 1`,
    [ctx.tenantId, id],
  )).rowCount;
  if (mergedAccount) throw new HttpError(409, 'この取引先は重複統合済みのため復元できません。統合先の取引先を利用してください。');
  let updated;
  try {
    updated = await q('update rock.account set archived_at = null, updated_at = now(), version = version + 1 where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (e?.code === '23505') {
      if (e.constraint === 'idx_account_tenant_code_unique') {
        throw new HttpError(409, '同じ顧客コードの取引先が既に有効なため復元できません。', 'DUPLICATE_ACCOUNT_CODE');
      }
      if (e.constraint === 'idx_account_tenant_corporate_number_unique') {
        throw new HttpError(409, '同じ法人番号の取引先が既に有効なため復元できません。', 'DUPLICATE_CORPORATE_NUMBER');
      }
    }
    throw err;
  }
  if (!updated.rowCount) throw new HttpError(404, ACCOUNT_NOT_FOUND);
  await recordAudit(q, ctx, { action: 'account.restore', objectType: 'account', objectId: id, detail: { name: cur.name } });
  await emitEvent(q, ctx, { type: 'account.restored', aggregateType: 'account', aggregateId: id, payload: { name: cur.name } });
  return { id, restored: true };
});

export function mountContacts(app: Hono<AppEnv>, db: Db): void {
  app.get('/contacts', async (c) => c.json(await listContacts(db, c.var.ctx, { accountId: c.req.query('accountId'), q: c.req.query('q'), archived: c.req.query('archived') === '1', includeAnonymized: true })));
  app.post('/contacts', async (c) => c.json(await createContact(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, await readJson(c), { includeAnonymized: true }), 201));
  app.get('/contacts/:id', async (c) => c.json(await getContact(db, c.var.ctx, requireId(c.req.param('id'), CONTACT_NOT_FOUND), { includeAnonymized: true })));
  app.patch('/contacts/:id', async (c) => c.json(await updateContact(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, requireId(c.req.param('id'), CONTACT_NOT_FOUND), await readJson(c), { includeAnonymized: true })));
  app.post('/contacts/:id/archive', async (c) => c.json(await archiveContact(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, requireId(c.req.param('id'), CONTACT_NOT_FOUND), await readJson(c))));
  app.post('/contacts/:id/restore', async (c) => c.json(await restoreContact(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, requireId(c.req.param('id'), CONTACT_NOT_FOUND), await readJson(c))));
  app.get('/accounts/:id', async (c) => c.json(await getAccountDetail(db, c.var.ctx, requireId(c.req.param('id'), ACCOUNT_NOT_FOUND), { includeAnonymized: true })));
  app.post('/accounts/:id/archive', async (c) => c.json(await archiveAccount(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, requireId(c.req.param('id'), ACCOUNT_NOT_FOUND), await readJson(c))));
  app.post('/accounts/:id/restore', async (c) => c.json(await restoreAccount(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, requireId(c.req.param('id'), ACCOUNT_NOT_FOUND), await readJson(c))));
}
