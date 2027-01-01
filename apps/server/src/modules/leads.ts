import type { Context, Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { type Ctx, HttpError, assertAssignable, ownerVisiblePredicate } from '../access.ts';
import { emitEvent, readWithDeniedAudit, recordAudit, writeWithDeniedAudit } from '../audit.ts';
import { assertAllowed, validatePatch } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { readJson, requireId } from '../http.ts';
import { withLockConflictDb } from '../lock-conflict.ts';
import { STAGES, readDeal } from '../usecases.ts';
import { readVisibleContact } from './contacts.ts';
import { amount, bad, email, oneOf, only, optionalDay, text, uuid } from '../validation.ts';
import { customFieldDefs, normalizeCustomValues } from './admin.ts';

// Leads (見込み客) and their idempotent conversion into an account, a contact and a deal.
// Layer 2 (which leads exist for this caller) is enforced by the owner predicate in every query.
// Layer 1 (which fields a role may read/write) is enforced by AccessKit through authz.ts.

const NOT_FOUND = 'リードが見つかりません。';
const CONFLICT = 'ほかの人が先に更新しました。最新の内容を読み直してください。';

export const LEAD_SOURCES = ['web', 'referral', 'event', 'outbound', 'phone', 'other'] as const;
export const LEAD_STATUSES = ['new', 'working', 'qualified', 'unqualified', 'converted'] as const;

const LEAD_SELECT = `l.id, l.company_name, l.contact_name, l.title, l.email, l.phone, l.source, l.status,
  l.estimated_amount, l.notes, l.custom, l.owner_id, u.name as owner_name, l.converted_at,
  l.converted_account_id, l.converted_contact_id, l.converted_deal_id,
  l.version, l.created_at, l.updated_at, l.touched_at`;
const LEAD_FROM = `rock.lead l
  join rock.app_user u on u.id = l.owner_id and u.tenant_id = l.tenant_id`;
const LEAD_VISIBLE = `l.tenant_id = $1 and ${ownerVisiblePredicate('l.owner_id', '$1', '$2')}`;

const CREATE_KEYS = ['companyName', 'contactName', 'title', 'email', 'phone', 'source', 'status', 'estimatedAmount', 'notes', 'ownerId', 'custom'];
const PATCH_KEYS = ['version', ...CREATE_KEYS];
const CONVERT_KEYS = ['dealName', 'amount', 'closeDate', 'stage', 'accountId', 'contactId'];

type LeadFilters = { status?: string; q?: string; ownerId?: string; archived?: boolean };
type LeadRow = { id: string; version: number; tenant_id: string } & Record<string, any>;

/** Escapes LIKE wildcards so q always means a literal substring. Uses '!' as the escape character. */
const likePattern = (term: string) => `%${term.replace(/[!%_]/g, '!$&')}%`;

function leadDto(row: Record<string, any>, includeArchived = false): Record<string, any> {
  return {
    id: row.id, company_name: row.company_name, contact_name: row.contact_name, title: row.title,
    email: row.email, phone: row.phone, source: row.source, status: row.status,
    estimated_amount: Number(row.estimated_amount), notes: row.notes, custom: row.custom ?? {},
    owner_id: row.owner_id, owner_name: row.owner_name, converted_at: row.converted_at ?? null,
    converted_account_id: row.converted_account_id ?? null, converted_contact_id: row.converted_contact_id ?? null,
    converted_deal_id: row.converted_deal_id ?? null, version: Number(row.version),
    created_at: row.created_at, updated_at: row.updated_at, touched_at: row.touched_at,
    ...(includeArchived ? { archived_at: row.archived_at ?? null } : {}),
  };
}

/** Reads one visible, non-archived lead as the public DTO. */
async function readLead(q: Q, ctx: Ctx, id: string): Promise<Record<string, any>> {
  const r = await q(
    `select ${LEAD_SELECT} from ${LEAD_FROM} where ${LEAD_VISIBLE} and l.archived_at is null and l.id = $3`,
    [ctx.tenantId, ctx.userId, id],
  );
  if (!r.rows[0]) throw new HttpError(404, NOT_FOUND);
  return leadDto(r.rows[0]);
}

/** Locks one visible, non-archived lead for writing. Invisible and missing leads look exactly the same. */
async function leadForUpdate(q: Q, ctx: Ctx, id: string): Promise<LeadRow> {
  const r = await q(
    `select l.* from rock.lead l
      where l.id = $3 and ${LEAD_VISIBLE} and l.archived_at is null for update`,
    [ctx.tenantId, ctx.userId, id],
  );
  if (!r.rows[0]) throw new HttpError(404, NOT_FOUND);
  return r.rows[0];
}

// ---- reads
export const listLeads = (db: Db, ctx: Ctx, filters: LeadFilters = {}) => db.read(async (q) => {
  const params: unknown[] = [ctx.tenantId, ctx.userId];
  const archived = filters.archived === true;
  const where = [LEAD_VISIBLE, archived ? 'l.archived_at is not null' : 'l.archived_at is null'];
  if (filters.status !== undefined && filters.status !== '') {
    params.push(oneOf(filters.status, LEAD_STATUSES, '状態'));
    where.push(`l.status = $${params.length}`);
  }
  if (filters.ownerId !== undefined && filters.ownerId !== '') {
    params.push(uuid(filters.ownerId, '担当者'));
    where.push(`l.owner_id = $${params.length}`);
  }
  const term = (filters.q ?? '').trim();
  if (term) {
    params.push(likePattern(term));
    const p = `$${params.length}`;
    where.push(`(l.company_name ILIKE ${p} ESCAPE '!' OR l.contact_name ILIKE ${p} ESCAPE '!'
      OR l.email ILIKE ${p} ESCAPE '!' OR l.notes ILIKE ${p} ESCAPE '!')`);
  }
  const rows = (await q(
    `select ${LEAD_SELECT}${archived ? ', l.archived_at' : ''} from ${LEAD_FROM} where ${where.join(' and ')}
      order by ${archived ? 'l.archived_at desc, ' : ''}l.touched_at desc, l.created_at desc, l.id`, params)).rows;
  return rows.map((row) => leadDto(row, archived));
});

export const getLead = (db: Db, ctx: Ctx, rawId: string) => {
  const id = requireId(rawId, NOT_FOUND);
  return readWithDeniedAudit(
    db, ctx,
    { action: 'lead.read', objectType: 'lead', objectId: id, operation: 'read', existenceCheck: { table: 'lead', id } },
    () => db.read((q) => readLead(q, ctx, id)),
  );
};

// ---- create / update / archive
export async function createLead(db: Db, ctx: Ctx, body: unknown): Promise<Record<string, any>> {
  return writeWithDeniedAudit(db, ctx, { action: 'lead.create', objectType: 'lead' }, async (q) => {
    const b = only(body, CREATE_KEYS);
    const allowed = new Set(assertAllowed(ctx, 'Lead', 'create'));
    if (b.ownerId !== undefined && !allowed.has('owner_id')) throw new HttpError(422, 'この項目を指定する権限がありません。', 'FIELD_NOT_ALLOWED');

    const companyName = text(b.companyName, '会社名', 120);
    const contactName = text(b.contactName ?? '', '担当者名', 100, false);
    const title = text(b.title ?? '', '役職', 100, false);
    const emailValue = email(b.email ?? '', 'メールアドレス', false);
    const phone = text(b.phone ?? '', '電話番号', 40, false);
    const source = oneOf(b.source ?? 'other', LEAD_SOURCES, '流入元');
    const status = oneOf(b.status ?? 'new', LEAD_STATUSES, '状態');
    if (status === 'converted') throw bad('「コンバート済み」の状態では作成できません。');
    const estimatedAmount = amount(b.estimatedAmount ?? 0);
    const notes = text(b.notes ?? '', 'メモ', 4000, false);
    const ownerId = b.ownerId === undefined ? ctx.userId : uuid(b.ownerId, '担当者');
    await assertAssignable(q, ctx, ownerId);
    const customJson = JSON.stringify(normalizeCustomValues(await customFieldDefs(q, ctx.tenantId, 'lead'), b.custom ?? {}, {}, { partial: false }));

    const inserted = await q(
      `insert into rock.lead (tenant_id, company_name, contact_name, title, email, phone, source, status, estimated_amount, notes, owner_id, custom)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb) returning id`,
      [ctx.tenantId, companyName, contactName, title, emailValue, phone, source, status, estimatedAmount, notes, ownerId, customJson],
    );
    const id = inserted.rows[0].id as string;
    await recordAudit(q, ctx, { action: 'lead.create', objectType: 'lead', objectId: id, detail: { source, status, ownerId } });
    await emitEvent(q, ctx, { type: 'lead.created', aggregateType: 'lead', aggregateId: id, payload: { source, status, ownerId } });
    return readLead(q, ctx, id);
  });
}

export async function updateLead(db: Db, ctx: Ctx, rawId: string, body: unknown): Promise<Record<string, any>> {
  const id = requireId(rawId, NOT_FOUND);
  return writeWithDeniedAudit(db, ctx, { action: 'lead.update', objectType: 'lead', objectId: id, operation: 'update', existenceCheck: { table: 'lead', id } }, async (q) => {
    const b = only(body, PATCH_KEYS);
    const cur = await leadForUpdate(q, ctx, id);
    if (b.version !== cur.version) throw new HttpError(409, CONFLICT);

    // Domain validation and API-to-column mapping. AccessKit's validatePatch then checks role, field and type permissions.
    const raw: Record<string, unknown> = {};
    if (b.companyName !== undefined) raw.company_name = text(b.companyName, '会社名', 120);
    if (b.contactName !== undefined) raw.contact_name = text(b.contactName, '担当者名', 100, false);
    if (b.title !== undefined) raw.title = text(b.title, '役職', 100, false);
    if (b.email !== undefined) raw.email = email(b.email, 'メールアドレス', false);
    if (b.phone !== undefined) raw.phone = text(b.phone, '電話番号', 40, false);
    if (b.source !== undefined) raw.source = oneOf(b.source, LEAD_SOURCES, '流入元');
    if (b.status !== undefined) raw.status = oneOf(b.status, LEAD_STATUSES, '状態');
    if (b.estimatedAmount !== undefined) raw.estimated_amount = amount(b.estimatedAmount);
    if (b.notes !== undefined) raw.notes = text(b.notes, 'メモ', 4000, false);
    if (b.ownerId !== undefined) raw.owner_id = uuid(b.ownerId, '担当者');
    let nextCustomJson = JSON.stringify(cur.custom ?? {});
    let customChanged = false;
    if (b.custom !== undefined) {
      const normalized = normalizeCustomValues(await customFieldDefs(q, ctx.tenantId, 'lead'), b.custom, cur.custom ?? {}, { partial: true });
      nextCustomJson = JSON.stringify(normalized);
      customChanged = nextCustomJson !== JSON.stringify(cur.custom ?? {});
    }

    // validatePatch refuses an empty raw object, so a version-only update only asks AccessKit to confirm the action.
    let checked: Record<string, unknown>;
    if (Object.keys(raw).length) checked = validatePatch(ctx, 'Lead', cur, raw);
    else { assertAllowed(ctx, 'Lead', 'update', cur); checked = {}; }

    const next: Record<string, any> = { ...cur };
    for (const [k, val] of Object.entries(checked)) next[k] = val;

    // Domain rules that AccessKit's type/enum schema cannot express.
    if (checked.status === 'converted') throw bad('リードの状態を直接「コンバート済み」に変更することはできません。');
    if (next.owner_id !== cur.owner_id) await assertAssignable(q, ctx, next.owner_id);

    const changed = [...Object.keys(checked).filter((k) => next[k] !== cur[k]), ...(customChanged ? ['custom'] : [])];
    await q(
      `update rock.lead
          set company_name = $2, contact_name = $3, title = $4, email = $5, phone = $6, source = $7, status = $8,
              estimated_amount = $9, notes = $10, owner_id = $11, custom = $13::jsonb, version = version + 1, updated_at = now(), touched_at = now()
        where id = $1 and tenant_id = $12`,
      [id, next.company_name, next.contact_name, next.title, next.email, next.phone, next.source, next.status,
        next.estimated_amount, next.notes, next.owner_id, ctx.tenantId, nextCustomJson],
    );
    await recordAudit(q, ctx, { action: 'lead.update', objectType: 'lead', objectId: id, detail: { fields: changed } });
    await emitEvent(q, ctx, { type: 'lead.updated', aggregateType: 'lead', aggregateId: id, payload: { fields: changed } });
    return readLead(q, ctx, id);
  });
}

export async function archiveLead(db: Db, ctx: Ctx, rawId: string, body: unknown): Promise<Record<string, any>> {
  const id = requireId(rawId, NOT_FOUND);
  return writeWithDeniedAudit(db, ctx, { action: 'lead.archive', objectType: 'lead', objectId: id, operation: 'delete', existenceCheck: { table: 'lead', id } }, async (q) => {
    const b = only(body, ['version']);
    const cur = await leadForUpdate(q, ctx, id);
    if (b.version !== cur.version) throw new HttpError(409, CONFLICT);
    assertAllowed(ctx, 'Lead', 'archive', cur);
    await q(
      `update rock.lead set archived_at = now(), version = version + 1, updated_at = now()
        where id = $1 and tenant_id = $2`,
      [id, ctx.tenantId],
    );
    await recordAudit(q, ctx, { action: 'lead.archive', objectType: 'lead', objectId: id, detail: { version: cur.version + 1 } });
    await emitEvent(q, ctx, { type: 'lead.archived', aggregateType: 'lead', aggregateId: id, payload: { version: cur.version + 1 } });
    // The archived row is gone from normal reads, so return the fresh DTO plus its archived_at as proof of the result.
    const row = (await q(
      `select ${LEAD_SELECT}, l.archived_at from ${LEAD_FROM} where ${LEAD_VISIBLE} and l.id = $3`,
      [ctx.tenantId, ctx.userId, id],
    )).rows[0];
    if (!row) throw new HttpError(404, NOT_FOUND);
    return row;
  });
}

export async function restoreLead(db: Db, ctx: Ctx, rawId: string, body: unknown): Promise<Record<string, any>> {
  const id = requireId(rawId, NOT_FOUND);
  return writeWithDeniedAudit(db, ctx, { action: 'lead.restore', objectType: 'lead', objectId: id }, async (q) => {
    const b = only(body, ['version']);
    const cur = (await q(
      `select l.* from rock.lead l where l.id = $3 and ${LEAD_VISIBLE} and l.archived_at is not null for update`,
      [ctx.tenantId, ctx.userId, id])).rows[0];
    if (!cur) throw new HttpError(404, NOT_FOUND);
    if (b.version !== cur.version) throw new HttpError(409, CONFLICT);
    assertAllowed(ctx, 'Lead', 'archive', cur);
    const mergedLead = (await q(
      `select 1 from rock.audit_event e
        where e.tenant_id = $1 and e.action = 'lead.merge' and e.outcome = 'success'
          and exists (
            select 1 from jsonb_array_elements_text(
              case when jsonb_typeof(e.detail->'mergedIds') = 'array' then e.detail->'mergedIds' else '[]'::jsonb end
            ) as m(val)
             where lower(m.val) = ($2::uuid)::text
          )
        limit 1`,
      [ctx.tenantId, id],
    )).rowCount;
    if (mergedLead) throw new HttpError(409, 'このリードは重複統合済みのため復元できません。統合先のリードを利用してください。');
    const updated = await q('update rock.lead set archived_at = null, version = version + 1, updated_at = now() where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
    if (!updated.rowCount) throw new HttpError(404, NOT_FOUND);
    await recordAudit(q, ctx, { action: 'lead.restore', objectType: 'lead', objectId: id, detail: { version: cur.version + 1 } });
    await emitEvent(q, ctx, { type: 'lead.restored', aggregateType: 'lead', aggregateId: id, payload: { version: cur.version + 1 } });
    return { id, restored: true };
  });
}

// ---- conversion: lead -> account + contact + deal, exactly once
const defaultDealName = (companyName: string) => `${companyName} 案件`.slice(0, 100);

async function conversionTargets(q: Q, ctx: Ctx, lead: Record<string, any>) {
  const account = (await q(
    `select a.id, a.name, a.industry, a.website, a.phone, a.address, a.description, a.owner_id,
        u.name as owner_name, a.version, a.created_at, a.updated_at
       from rock.account a join rock.app_user u on u.id = a.owner_id and u.tenant_id = a.tenant_id
      where a.id = $1 and a.tenant_id = $2`,
    [lead.converted_account_id, ctx.tenantId],
  )).rows[0];
  // Never return raw target rows here: a converted lead can be replayed by its owner, while the
  // linked deal/contact may since have been reassigned or carry manager-only fields (e.g. management_note).
  // The existing read paths apply layer-2 visibility and AccessKit read projections to the current caller.
  if (!account) throw new HttpError(409, 'このリードの変換先を読み込めませんでした。');
  let contact: Record<string, any>;
  let deal: Record<string, any>;
  try {
    contact = await readVisibleContact(q, ctx, lead.converted_contact_id);
    deal = await readDeal(q, ctx, lead.converted_deal_id);
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw e;
    throw e;
  }
  return { account, contact, deal };
}

export type ConvertResult = { status: 200 | 201; body: Record<string, any> };

export async function convertLead(db: Db, ctx: Ctx, rawId: string, body: unknown): Promise<ConvertResult> {
  const id = requireId(rawId, NOT_FOUND);
  return writeWithDeniedAudit(db, ctx, { action: 'lead.convert', objectType: 'lead', objectId: id, operation: 'update', existenceCheck: { table: 'lead', id } }, async (q) => {
    const raw = body ?? {};
    const b = only(raw, CONVERT_KEYS);
    const cur = await leadForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Lead', 'convert', cur);

    if (cur.status === 'unqualified') throw bad('失格としたリードはコンバートできません。');
    if (cur.status === 'converted') {
      // Idempotent replay: create nothing, change nothing, and return the records made by the first conversion.
      const lead = await readLead(q, ctx, id);
      const targets = await conversionTargets(q, ctx, cur);
      return { status: 200 as const, body: { lead, ...targets, converted: true as const, alreadyConverted: true as const } };
    }

    // Validate every optional override before writing anything.
    let dealName: string;
    if (b.dealName === undefined || b.dealName === null) dealName = defaultDealName(cur.company_name);
    else { const typedName = text(b.dealName, '商談名', 100, false); dealName = typedName || defaultDealName(cur.company_name); }
    const dealAmount = b.amount === undefined || b.amount === null ? cur.estimated_amount : amount(b.amount);
    const closeDate = optionalDay(b.closeDate, '完了予定日');
    const stage = b.stage === undefined || b.stage === null || b.stage === '' ? 'discovery' : oneOf(b.stage, STAGES, 'ステージ');

    // Optional existing-account / existing-contact links avoid duplicating a customer when a new lead arrives.
    const existingAccountId = b.accountId === undefined || b.accountId === null || b.accountId === '' ? null : uuid(b.accountId, '取引先');
    const existingContactId = b.contactId === undefined || b.contactId === null || b.contactId === '' ? null : uuid(b.contactId, '担当者');
    if (existingContactId && !existingAccountId) throw bad('既存の担当者を選ぶときは、取引先も指定してください。');
    const accountFields = !existingAccountId ? new Set(assertAllowed(ctx, 'Account', 'create')) : null;
    const contactFields = !existingContactId ? new Set(assertAllowed(ctx, 'Contact', 'create')) : null;
    const dealFields = new Set(assertAllowed(ctx, 'Deal', 'create'));
    const ensureAllowedField = (allowed: Set<string>, field: string, value: unknown, label: string) => {
      if (value !== null && value !== undefined && value !== '' && !allowed.has(field)) {
        throw new HttpError(403, `${label}を変更する権限がありません。`, 'FIELD_NOT_ALLOWED');
      }
    };
    if (accountFields) {
      ensureAllowedField(accountFields, 'name', cur.company_name, '取引先名');
    }
    if (contactFields) {
      ensureAllowedField(contactFields, 'title', cur.title, '役職');
      ensureAllowedField(contactFields, 'email', cur.email, 'メールアドレス');
      ensureAllowedField(contactFields, 'phone', cur.phone, '電話番号');
    }
    if (existingContactId && !dealFields.has('primary_contact_id')) {
      throw new HttpError(403, '主担当者を変更する権限がありません。', 'FIELD_NOT_ALLOWED');
    }
    let accountId: string;
    if (existingAccountId) {
      const existing = await q('select id from rock.account where id = $1 and tenant_id = $2 and archived_at is null for key share', [existingAccountId, ctx.tenantId]);
      if (!existing.rowCount) throw bad('その取引先は使用できません。');
      accountId = existingAccountId;
    } else {
      accountId = (await q(
        `insert into rock.account (tenant_id, name, industry, owner_id) values ($1, $2, '', $3) returning id`,
        [ctx.tenantId, cur.company_name, cur.owner_id],
      )).rows[0].id as string;
    }
    let contactId: string;
    if (existingContactId) {
      // PII-bearing contacts keep layer-2 visibility: only the owner or a role above them may attach one.
      const existing = await q(
        `select c.id, c.anonymized_at from rock.contact c
           where c.id = $3 and c.tenant_id = $1 and c.account_id = $4 and c.archived_at is null
             and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')}
           for key share of c`,
        [ctx.tenantId, ctx.userId, existingContactId, accountId],
      );
      if (!existing.rowCount) throw bad('その担当者は、この取引先の商談に付けられません。');
      if (existing.rows[0].anonymized_at !== null && existing.rows[0].anonymized_at !== undefined) {
        throw new HttpError(422, '匿名化済みの担当者は変更・関連付けできません。新しく担当者を登録してください。', 'CONTACT_ANONYMIZED');
      }
      contactId = existingContactId;
    } else {
      const contactName = cur.contact_name || `${cur.company_name} 担当者`;
      contactId = (await q(
        `insert into rock.contact (tenant_id, account_id, name, title, email, phone, owner_id, is_primary)
           values ($1, $2, $3, $4, $5, $6, $7, true) returning id`,
        [ctx.tenantId, accountId, contactName, cur.title, cur.email, cur.phone, cur.owner_id],
      )).rows[0].id as string;
    }
    const dealPrimaryContactId = dealFields.has('primary_contact_id') ? contactId : null;
    const dealId = (await q(
      `insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, primary_contact_id, next_step)
         values ($1, $2, $3, $4, $5, $6, coalesce($7::date, current_date + 30), $8, '') returning id`,
      [ctx.tenantId, accountId, cur.owner_id, dealName, stage, dealAmount, closeDate, dealPrimaryContactId],
    )).rows[0].id as string;
    await q(
      `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind) values ($1, $2, $3, 'created')`,
      [ctx.tenantId, dealId, ctx.userId],
    );
    await q(
      `update rock.lead
          set status = 'converted', converted_at = now(), converted_account_id = $2, converted_contact_id = $3,
              converted_deal_id = $4, version = version + 1, updated_at = now()
        where id = $1 and tenant_id = $5`,
      [id, accountId, contactId, dealId, ctx.tenantId],
    );

    const detail = { leadId: id, accountId, contactId, dealId, ...(existingAccountId ? { reusedAccount: true } : {}), ...(existingContactId ? { reusedContact: true } : {}) };
    await recordAudit(q, ctx, { action: 'lead.convert', objectType: 'lead', objectId: id, detail });
    await emitEvent(q, ctx, { type: 'lead.converted', aggregateType: 'lead', aggregateId: id, payload: detail });
    await emitEvent(q, ctx, {
      type: 'deal.created', aggregateType: 'deal', aggregateId: dealId,
      payload: { stage, ownerId: cur.owner_id, accountId, leadId: id },
    });

    const lead = await readLead(q, ctx, id);
    const targets = await conversionTargets(q, ctx, { converted_account_id: accountId, converted_contact_id: contactId, converted_deal_id: dealId });
    return { status: 201 as const, body: { lead, ...targets, converted: true as const } };
  });
}

// ---- routes
/** Convert accepts an empty body because every field is optional. */
async function readOptionalJson(c: Context): Promise<unknown> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { throw new HttpError(400, '入力を読み取れません。'); }
}

export function mountLeads(app: Hono<AppEnv>, db: Db): void {
  app.get('/leads', async (c) => c.json(await listLeads(db, c.var.ctx, {
    status: c.req.query('status'), q: c.req.query('q'), ownerId: c.req.query('ownerId'), archived: c.req.query('archived') === '1',
  })));
  app.post('/leads', async (c) => c.json(await createLead(db, c.var.ctx, await readJson(c)), 201));
  app.get('/leads/:id', async (c) => c.json(await getLead(db, c.var.ctx, c.req.param('id'))));
  app.patch('/leads/:id', async (c) => c.json(await updateLead(db, c.var.ctx, c.req.param('id'), await readJson(c))));
  app.post('/leads/:id/archive', async (c) => c.json(await archiveLead(db, c.var.ctx, c.req.param('id'), await readJson(c))));
  app.post('/leads/:id/restore', async (c) => c.json(await restoreLead(db, c.var.ctx, c.req.param('id'), await readJson(c))));
  app.post('/leads/:id/convert', async (c) => {
    const r = await convertLead(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, c.req.param('id'), await readOptionalJson(c));
    return c.json(r.body, r.status);
  });
}
