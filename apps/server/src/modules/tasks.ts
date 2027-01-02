import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, assertAssignable, dealReadablePredicate, dealSharedReadPredicate, dealSharedWritePredicate, dealWritablePredicate, ownerVisiblePredicate } from '../access.ts';
import { assertAllowed, validatePatch } from '../authz.ts';
import { emitEvent, readWithDeniedAudit, recordAudit, writeWithDeniedAudit } from '../audit.ts';
import { day, isUuid, oneOf, only, optionalDay, optionalUuid, text, uuid } from '../validation.ts';
import { readJson } from '../http.ts';
import { convertLockConflictError, withLockConflictDb } from '../lock-conflict.ts';
import { lockContactHierarchy } from './relations.ts';

// Activities (ToDo / call / meeting / email) in the Activities tab.
// Layer 1 (what a role may do) is AccessKit via authz.ts. Layer 2 (which rows exist for the caller) is the
// VISIBLE_TASK predicate below: a task is visible only when it is assigned to a user the caller can see AND
// every linked record is still alive and visible to the caller. Anything else looks exactly like a missing id (404).

const TASK_KINDS = ['todo', 'call', 'meeting', 'email'] as const;
const TASK_PRIORITIES = ['low', 'normal', 'high'] as const;
const TASK_STATUSES = ['open', 'done'] as const;
const DUE_FILTERS = ['overdue', 'today', 'upcoming'] as const;
const TASK_NOT_FOUND = 'タスクが見つかりません。';
const TASK_STALE = 'ほかの人が先に更新しました。最新の内容を読み直してください。';

/** Layer 2: tasks this caller may read. Shared deal members may read tasks linked to a shared deal. $1 = tenant, $2 = caller. */
export const VISIBLE_TASK = `t.tenant_id = $1 and t.archived_at is null
  and (
    (${ownerVisiblePredicate('t.assignee_id', '$1', '$2')}
      and (t.deal_id is null or exists (
        select 1 from rock.deal vd where vd.id = t.deal_id and vd.tenant_id = $1 and vd.archived_at is null
          and ${dealReadablePredicate('vd', '$1', '$2')}))
      and (t.contact_id is null or exists (
        select 1 from rock.contact vc where vc.id = t.contact_id and vc.tenant_id = $1 and vc.archived_at is null
          and ${ownerVisiblePredicate('vc.owner_id', '$1', '$2')}))
      and (t.lead_id is null or exists (
        select 1 from rock.lead vl where vl.id = t.lead_id and vl.tenant_id = $1 and vl.archived_at is null
          and ${ownerVisiblePredicate('vl.owner_id', '$1', '$2')}))
      and (t.account_id is null or exists (
        select 1 from rock.account va where va.id = t.account_id and va.tenant_id = $1 and va.archived_at is null)))
    or (t.deal_id is not null and not (${ownerVisiblePredicate('t.assignee_id', '$1', '$2')}) and exists (
      select 1 from rock.deal sd where sd.id = t.deal_id and sd.tenant_id = $1 and sd.archived_at is null
        and ${dealSharedReadPredicate('sd', '$1', '$2')})
      and (t.account_id is null or exists (
        select 1 from rock.account sa where sa.id = t.account_id and sa.tenant_id = $1 and sa.archived_at is null))
      and (t.contact_id is null or exists (
        select 1 from rock.contact sc where sc.id = t.contact_id and sc.tenant_id = $1 and sc.archived_at is null))
      and (t.lead_id is null or exists (
        select 1 from rock.lead sl where sl.id = t.lead_id and sl.tenant_id = $1 and sl.archived_at is null)))
  )`;

/** Layer 2 for writes: assignee hierarchy-visible (with readable links) OR write-shared on the linked deal. */
const WRITABLE_TASK = `t.tenant_id = $1 and t.archived_at is null
  and (
    (${ownerVisiblePredicate('t.assignee_id', '$1', '$2')}
      and (t.deal_id is null or exists (
        select 1 from rock.deal vd where vd.id = t.deal_id and vd.tenant_id = $1 and vd.archived_at is null
          and ${dealReadablePredicate('vd', '$1', '$2')}))
      and (t.contact_id is null or exists (
        select 1 from rock.contact vc where vc.id = t.contact_id and vc.tenant_id = $1 and vc.archived_at is null
          and ${ownerVisiblePredicate('vc.owner_id', '$1', '$2')}))
      and (t.lead_id is null or exists (
        select 1 from rock.lead vl where vl.id = t.lead_id and vl.tenant_id = $1 and vl.archived_at is null
          and ${ownerVisiblePredicate('vl.owner_id', '$1', '$2')}))
      and (t.account_id is null or exists (
        select 1 from rock.account va where va.id = t.account_id and va.tenant_id = $1 and va.archived_at is null)))
    or (t.deal_id is not null and not (${ownerVisiblePredicate('t.assignee_id', '$1', '$2')}) and exists (
      select 1 from rock.deal sd where sd.id = t.deal_id and sd.tenant_id = $1 and sd.archived_at is null
        and ${dealSharedWritePredicate('sd', '$1', '$2')})
      and (t.account_id is null or exists (
        select 1 from rock.account sa where sa.id = t.account_id and sa.tenant_id = $1 and sa.archived_at is null))
      and (t.contact_id is null or exists (
        select 1 from rock.contact sc where sc.id = t.contact_id and sc.tenant_id = $1 and sc.archived_at is null))
      and (t.lead_id is null or exists (
        select 1 from rock.lead sl where sl.id = t.lead_id and sl.tenant_id = $1 and sl.archived_at is null)))
  )`;

/** Layer 2 for archived tasks: the assignee must be visible to the caller. Linked records may be archived; restore checks them first. */
const VISIBLE_ARCHIVED_TASK = `t.tenant_id = $1 and t.archived_at is not null
  and ${ownerVisiblePredicate('t.assignee_id', '$1', '$2')}`;

// Names are joined only while the linked record is alive and visible to the caller; otherwise they come back null.
const TASK_SELECT = `select t.id, t.title, t.kind, t.status, t.priority, t.due_date, t.notes,
    t.assignee_id, au.name as assignee_name, t.created_by,
    t.deal_id, d.name as deal_name,
    t.account_id, a.name as account_name,
    t.contact_id, c.name as contact_name,
    t.lead_id, l.company_name as lead_company,
    t.completed_at, t.version, t.created_at, t.updated_at
  from rock.task t
  join rock.app_user au on au.id = t.assignee_id and au.tenant_id = t.tenant_id
  left join rock.deal d on d.id = t.deal_id and d.tenant_id = t.tenant_id and d.archived_at is null
    and ${dealReadablePredicate('d', '$1', '$2')}
  left join rock.account a on a.id = t.account_id and a.tenant_id = t.tenant_id and a.archived_at is null
  left join rock.contact c on c.id = t.contact_id and c.tenant_id = t.tenant_id and c.archived_at is null
    and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')}
  left join rock.lead l on l.id = t.lead_id and l.tenant_id = t.tenant_id and l.archived_at is null
    and ${ownerVisiblePredicate('l.owner_id', '$1', '$2')}`;

const TASK_ORDER = `order by (t.status = 'open') desc, t.due_date asc nulls last, t.id`;

type TaskLinks = { dealId: string | null; accountId: string | null; contactId: string | null; leadId: string | null };

const LINK_MESSAGES = {
  deal: 'この商談は担当者が参照できないため、リンクできません。',
  account: '指定した取引先は選べません。',
  contact: 'この先方担当者は担当者が参照できないため、リンクできません。',
  lead: 'このリードは担当者が参照できないため、リンクできません。',
} as const;

/** A link is valid only when it is alive in this tenant and visible to the assignee who is going to work on the task.
 * When a contact link is newly set (isNewContact), the caller must also be able to see it and it must not be anonymized. */
async function assertLinkVisibleToAssignee(
  q: Q,
  ctx: Ctx,
  assigneeId: string,
  kind: keyof typeof LINK_MESSAGES,
  id: string,
  isNewContact = false,
): Promise<void> {
  if (kind === 'account') {
    const ok = Boolean((await q('select 1 from rock.account where id = $1 and tenant_id = $2 and archived_at is null for key share', [id, ctx.tenantId])).rowCount);
    if (!ok) throw new HttpError(422, LINK_MESSAGES.account);
    return;
  }
  if (kind === 'deal') {
    const ok = Boolean((await q(
      `select 1 from rock.deal d where d.id = $1 and d.tenant_id = $2 and d.archived_at is null
         and ${dealReadablePredicate('d', '$2', '$3')} for key share of d`, [id, ctx.tenantId, assigneeId])).rowCount);
    if (!ok) throw new HttpError(422, LINK_MESSAGES.deal);
    return;
  }
  if (kind === 'contact') {
    if (isNewContact) {
      const r = await q(
        `select anonymized_at from rock.contact
          where id = $1 and tenant_id = $2 and archived_at is null
            and ${ownerVisiblePredicate('owner_id', '$2', '$3')}
            and ${ownerVisiblePredicate('owner_id', '$2', '$4')}
          for key share`,
        [id, ctx.tenantId, assigneeId, ctx.userId],
      );
      if (!r.rowCount) throw new HttpError(422, LINK_MESSAGES.contact);
      if (r.rows[0].anonymized_at !== null && r.rows[0].anonymized_at !== undefined) {
        throw new HttpError(422, '匿名化済みの担当者は変更・関連付けできません。新しく担当者を登録してください。', 'CONTACT_ANONYMIZED');
      }
      return;
    }
    const ok = Boolean((await q(
      `select 1 from rock.contact where id = $1 and tenant_id = $2 and archived_at is null
         and ${ownerVisiblePredicate('owner_id', '$2', '$3')} for key share`,
      [id, ctx.tenantId, assigneeId],
    )).rowCount);
    if (!ok) throw new HttpError(422, LINK_MESSAGES.contact);
    return;
  }
  const ok = Boolean((await q(
    `select 1 from rock.lead where id = $1 and tenant_id = $2 and archived_at is null
       and ${ownerVisiblePredicate('owner_id', '$2', '$3')}`, [id, ctx.tenantId, assigneeId])).rowCount);
  if (!ok) throw new HttpError(422, LINK_MESSAGES.lead);
}

async function assertLinksForAssignee(
  q: Q,
  ctx: Ctx,
  assigneeId: string,
  links: TaskLinks,
  opts: { isNewContact?: boolean } = {},
): Promise<void> {
  if (links.dealId) await assertLinkVisibleToAssignee(q, ctx, assigneeId, 'deal', links.dealId);
  if (links.accountId) await assertLinkVisibleToAssignee(q, ctx, assigneeId, 'account', links.accountId);
  if (links.contactId) await assertLinkVisibleToAssignee(q, ctx, assigneeId, 'contact', links.contactId, Boolean(opts.isNewContact));
  if (links.leadId) await assertLinkVisibleToAssignee(q, ctx, assigneeId, 'lead', links.leadId);
}

function taskDto(row: Record<string, any>, includeArchived = false): Record<string, any> {
  return {
    id: row.id, title: row.title, kind: row.kind, status: row.status, priority: row.priority,
    due_date: row.due_date ?? null, notes: row.notes, assignee_id: row.assignee_id, assignee_name: row.assignee_name,
    created_by: row.created_by, deal_id: row.deal_id ?? null, deal_name: row.deal_name ?? null,
    account_id: row.account_id ?? null, account_name: row.account_name ?? null,
    contact_id: row.contact_id ?? null, contact_name: row.contact_name ?? null,
    lead_id: row.lead_id ?? null, lead_company: row.lead_company ?? null,
    completed_at: row.completed_at ?? null, version: Number(row.version),
    created_at: row.created_at, updated_at: row.updated_at,
    ...(includeArchived ? { archived_at: row.archived_at ?? null } : {}),
  };
}

async function readTask(q: Q, ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new HttpError(404, TASK_NOT_FOUND);
  const row = (await q(`${TASK_SELECT} where ${VISIBLE_TASK} and t.id = $3`, [ctx.tenantId, ctx.userId, id])).rows[0];
  if (!row) throw new HttpError(404, TASK_NOT_FOUND);
  return taskDto(row);
}

/** Locks one writable task for writing. Invisible, read-only shared, archived and missing tasks give the same 404. */
async function lockVisibleTask(q: Q, ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new HttpError(404, TASK_NOT_FOUND);
  const row = (await q(`select t.* from rock.task t where ${WRITABLE_TASK} and t.id = $3 for update`, [ctx.tenantId, ctx.userId, id])).rows[0];
  if (!row) throw new HttpError(404, TASK_NOT_FOUND);
  return row;
}

// ---- reads
export type TaskQuery = Record<string, string | undefined>;

export const listTasks = (db: Db, ctx: Ctx, query: TaskQuery = {}) => db.read(async (q) => {
  const params: unknown[] = [ctx.tenantId, ctx.userId];
  const bind = (value: unknown) => { params.push(value); return `$${params.length}`; };
  const archived = query.archived === '1' || query.archived === 'true';
  const where: string[] = [archived ? VISIBLE_ARCHIVED_TASK : VISIBLE_TASK];

  const status = (query.status ?? '').trim();
  if (status) where.push(`t.status = ${bind(oneOf(status, TASK_STATUSES, '状態'))}`);

  const assigneeId = (query.assigneeId ?? '').trim();
  if (assigneeId) where.push(`t.assignee_id = ${bind(uuid(assigneeId, '担当者'))}`);
  const dealId = (query.dealId ?? '').trim();
  if (dealId) where.push(`t.deal_id = ${bind(uuid(dealId, '商談'))}`);
  const accountId = (query.accountId ?? '').trim();
  if (accountId) where.push(`t.account_id = ${bind(uuid(accountId, '取引先'))}`);
  const contactId = (query.contactId ?? '').trim();
  if (contactId) where.push(`t.contact_id = ${bind(uuid(contactId, '先方担当者'))}`);
  const leadId = (query.leadId ?? '').trim();
  if (leadId) where.push(`t.lead_id = ${bind(uuid(leadId, 'リード'))}`);

  const due = (query.due ?? '').trim();
  if (due) {
    const kind = oneOf(due, DUE_FILTERS, '期限');
    if (kind === 'overdue') where.push("t.status = 'open' and t.due_date < current_date");
    else if (kind === 'today') where.push('t.due_date = current_date');
    else where.push("t.status = 'open' and t.due_date > current_date");
  }

  const keyword = (query.q ?? '').trim();
  if (keyword) {
    const pattern = bind('%' + keyword.replace(/[!%_]/g, (ch) => '!' + ch) + '%');
    where.push(`(t.title ilike ${pattern} escape '!' or t.notes ilike ${pattern} escape '!')`);
  }

  const select = archived ? TASK_SELECT.replace('t.version, t.created_at', 't.version, t.archived_at, t.created_at') : TASK_SELECT;
  const order = archived ? 'order by t.archived_at desc, t.id' : TASK_ORDER;
  const rows = (await q(`${select} where ${where.join(' and ')} ${order}`, params)).rows;
  return rows.map((row) => taskDto(row, archived));
});

export const getTask = (db: Db, ctx: Ctx, id: string) => readWithDeniedAudit(
  db, ctx,
  { action: 'task.read', objectType: 'task', objectId: id, operation: 'read', existenceCheck: { table: 'task', id } },
  () => db.read((q) => readTask(q, ctx, id)),
);

// ---- create
const CREATE_API_TO_DB: Record<string, string> = {
  title: 'title', kind: 'kind', priority: 'priority', dueDate: 'due_date', notes: 'notes',
  assigneeId: 'assignee_id', dealId: 'deal_id', accountId: 'account_id', contactId: 'contact_id', leadId: 'lead_id',
};
const CREATE_KEYS = Object.keys(CREATE_API_TO_DB);

/** WP5 internal entry: runs inside the caller's transaction so proposal apply can share validation, audit and outbox atomically. */
export async function createTaskInTx(q: Q, ctx: Ctx, body: unknown) {
  const b = only(body, CREATE_KEYS);
  const allowed = new Set(assertAllowed(ctx, 'Task', 'create'));
  for (const [apiKey, dbKey] of Object.entries(CREATE_API_TO_DB)) {
    if (b[apiKey] !== undefined && !allowed.has(dbKey)) throw new HttpError(422, 'この項目を指定する権限がありません。', 'FIELD_NOT_ALLOWED');
  }
  const title = text(b.title, 'タイトル', 150);
  const kind = b.kind === undefined ? 'todo' : oneOf(b.kind, TASK_KINDS, '種類');
  const priority = b.priority === undefined ? 'normal' : oneOf(b.priority, TASK_PRIORITIES, '優先度');
  const dueDate = optionalDay(b.dueDate, '期限');
  const notes = text(b.notes === undefined ? '' : b.notes, 'メモ', 2000, false);
  const assigneeId = b.assigneeId === undefined ? ctx.userId : uuid(b.assigneeId, '担当者');
  const links: TaskLinks = {
    dealId: optionalUuid(b.dealId, '商談'), accountId: optionalUuid(b.accountId, '取引先'),
    contactId: optionalUuid(b.contactId, '先方担当者'), leadId: optionalUuid(b.leadId, 'リード'),
  };
  if (links.contactId) {
    // Acquire contact hierarchy lock before checking/inserting contact-linked tasks to avoid deadlocks with account merge.
    // Convert only this lock acquisition's 40P01/55P03 so keyless Public API task creation also returns 409 LOCK_CONFLICT
    // without changing the existing 500 contract on other keyless lock paths.
    try {
      await lockContactHierarchy(q, ctx.tenantId);
    } catch (err) {
      convertLockConflictError(err, 'createTaskInTx:contact_hierarchy');
    }
  }
  await assertAssignable(q, ctx, assigneeId);
  await assertLinksForAssignee(q, ctx, assigneeId, links, { isNewContact: Boolean(links.contactId) });
  const id = (await q(
    `insert into rock.task (tenant_id, title, kind, priority, due_date, notes, assignee_id, created_by, deal_id, account_id, contact_id, lead_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [ctx.tenantId, title, kind, priority, dueDate, notes, assigneeId, ctx.userId, links.dealId, links.accountId, links.contactId, links.leadId],
  )).rows[0].id;
  const dto = await readTask(q, ctx, id);
  await recordAudit(q, ctx, { action: 'task.create', objectType: 'task', objectId: id, detail: { kind, priority, assigneeId, dealId: links.dealId } });
  await emitEvent(q, ctx, { type: 'task.created', aggregateType: 'task', aggregateId: id, payload: { kind, priority, assigneeId, dealId: links.dealId, dueDate } });
  return dto;
}

export const createTask = (db: Db, ctx: Ctx, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'task.create', objectType: 'task' }, (q) => createTaskInTx(q, ctx, body));

// ---- update
const PATCH_API_TO_DB: Record<string, string> = {
  title: 'title', kind: 'kind', priority: 'priority', dueDate: 'due_date', notes: 'notes',
  assigneeId: 'assignee_id', dealId: 'deal_id', accountId: 'account_id', contactId: 'contact_id', leadId: 'lead_id',
};
const PATCH_KEYS = ['version', ...Object.keys(PATCH_API_TO_DB)];
// Canonical (column) names used in audit details and outbox payloads.
const TASK_MUTABLE = ['title', 'kind', 'priority', 'due_date', 'notes', 'assignee_id', 'deal_id', 'account_id', 'contact_id', 'lead_id'] as const;
const LINK_COLUMNS = ['deal_id', 'account_id', 'contact_id', 'lead_id'] as const;
const NULLABLE_COLUMNS = new Set<string>(['due_date', 'deal_id', 'account_id', 'contact_id', 'lead_id']);
const asLink = (v: unknown) => (v === null || v === undefined ? null : String(v));
const toLinks = (row: Record<string, any>): TaskLinks => ({ dealId: asLink(row.deal_id), accountId: asLink(row.account_id), contactId: asLink(row.contact_id), leadId: asLink(row.lead_id) });

export const updateTask = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'task.update', objectType: 'task', objectId: id, operation: 'update', existenceCheck: { table: 'task', id } }, async (q) => {
  if (!isUuid(id)) throw new HttpError(404, TASK_NOT_FOUND);
  // status, completed_at and every other unknown key are refused here (422), so completion only goes through /complete.
  const b = only(body, PATCH_KEYS);
  if (b.assigneeId !== undefined || b.dealId !== undefined || b.accountId !== undefined || b.contactId !== undefined || b.leadId !== undefined) {
    // Acquire contact hierarchy lock before locking task row to prevent deadlocks with account merge updating contact.account_id.
    await lockContactHierarchy(q, ctx.tenantId);
  }
  const cur = await lockVisibleTask(q, ctx, id);
  if (b.version !== cur.version) throw new HttpError(409, TASK_STALE);

  // Domain validation and API -> column mapping. Nullable columns use '' as the "clear" sentinel because AccessKit
  // Task scalars are strings; the sentinel is turned back into SQL NULL after validatePatch has accepted it.
  const raw: Record<string, unknown> = {};
  if (b.title !== undefined) raw.title = text(b.title, 'タイトル', 150);
  if (b.kind !== undefined) raw.kind = oneOf(b.kind, TASK_KINDS, '種類');
  if (b.priority !== undefined) raw.priority = oneOf(b.priority, TASK_PRIORITIES, '優先度');
  if (b.dueDate !== undefined) raw.due_date = b.dueDate === null || b.dueDate === '' ? '' : day(b.dueDate, '期限');
  if (b.notes !== undefined) raw.notes = text(b.notes, 'メモ', 2000, false);
  if (b.assigneeId !== undefined) raw.assignee_id = uuid(b.assigneeId, '担当者'); // never nullable
  if (b.dealId !== undefined) raw.deal_id = b.dealId === null || b.dealId === '' ? '' : uuid(b.dealId, '商談');
  if (b.accountId !== undefined) raw.account_id = b.accountId === null || b.accountId === '' ? '' : uuid(b.accountId, '取引先');
  if (b.contactId !== undefined) raw.contact_id = b.contactId === null || b.contactId === '' ? '' : uuid(b.contactId, '先方担当者');
  if (b.leadId !== undefined) raw.lead_id = b.leadId === null || b.leadId === '' ? '' : uuid(b.leadId, 'リード');

  let checked: Record<string, unknown> = {};
  if (Object.keys(raw).length) checked = validatePatch(ctx, 'Task', cur, raw);
  else assertAllowed(ctx, 'Task', 'update', cur); // version-only / no-op update: action check only (validatePatch refuses an empty patch)

  const normId = (v: unknown) => (v === null || v === undefined || v === '' ? null : String(v).toLowerCase());
  const next: Record<string, any> = { ...cur };
  for (const [k, v] of Object.entries(checked)) next[k] = NULLABLE_COLUMNS.has(k) && v === '' ? null : v;
  const changed = TASK_MUTABLE.filter((k) => (k === 'contact_id' ? normId(next[k]) !== normId(cur[k]) : next[k] !== cur[k]));

  const assigneeChanged = next.assignee_id !== cur.assignee_id;
  if (assigneeChanged) await assertAssignable(q, ctx, next.assignee_id);
  const contactChanged = normId(next.contact_id) !== normId(cur.contact_id);
  const links = toLinks(next);
  if (assigneeChanged || LINK_COLUMNS.some((k) => (k === 'contact_id' ? contactChanged : next[k] !== cur[k]))) {
    await assertLinksForAssignee(q, ctx, next.assignee_id, links, { isNewContact: contactChanged && Boolean(links.contactId) });
  }

  const updated = await q(
    `update rock.task set title = $2, kind = $3, priority = $4, due_date = $5, notes = $6, assignee_id = $7,
        deal_id = $8, account_id = $9, contact_id = $10, lead_id = $11, version = version + 1, updated_at = now()
      where id = $1 and version = $12`,
    [cur.id, next.title, next.kind, next.priority, next.due_date, next.notes, next.assignee_id, links.dealId, links.accountId, links.contactId, links.leadId, cur.version],
  );
  if (!updated.rowCount) throw new HttpError(409, TASK_STALE);
  const dto = await readTask(q, ctx, id);
  await recordAudit(q, ctx, { action: 'task.update', objectType: 'task', objectId: id, detail: { fields: changed } });
  await emitEvent(q, ctx, { type: 'task.updated', aggregateType: 'task', aggregateId: id, payload: { fields: changed } });
  return dto;
});

// ---- complete
const DEAL_EVENT_KIND: Record<string, string> = { todo: 'task', call: 'call', meeting: 'meeting', email: 'email' };

export const completeTask = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'task.complete', objectType: 'task', objectId: id, operation: 'update', existenceCheck: { table: 'task', id } }, async (q) => {
  if (!isUuid(id)) throw new HttpError(404, TASK_NOT_FOUND);
  const b = only(body, ['version']);
  // Acquire contact hierarchy lock before task/deal locks to prevent 3-way deadlocks with account merge and cross-account deal contact roles.
  await lockContactHierarchy(q, ctx.tenantId);
  const cur = await lockVisibleTask(q, ctx, id);
  if (b.version !== cur.version) throw new HttpError(409, TASK_STALE);
  assertAllowed(ctx, 'Task', 'complete', cur);
  // Already done: honour the retry, but do not bump the version, touch the deal or write another event/audit.
  if (cur.status === 'done') return readTask(q, ctx, id);

  await q("update rock.task set status = 'done', completed_at = now(), version = version + 1, updated_at = now() where id = $1 and version = $2", [cur.id, cur.version]);
  let eventDealId: string | null = null;
  if (cur.deal_id) {
    // Completing an activity adds history and touches the record. Only call/meeting/email tasks count as customer contact
    // and reset the stall clock; completing an internal todo does not. The deal version is deliberately left alone.
    const deal = (await q(
      `select d.id from rock.deal d where d.id = $3 and d.tenant_id = $1 and d.archived_at is null
         and ${dealWritablePredicate('d', '$1', '$2')} for update`, [ctx.tenantId, ctx.userId, cur.deal_id])).rows[0];
    if (deal) {
      await q('insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body) values ($1, $2, $3, $4, $5)',
        [ctx.tenantId, deal.id, ctx.userId, DEAL_EVENT_KIND[cur.kind] ?? 'task', `${cur.title} を完了`]);
      const isCustomerContact = cur.kind === 'call' || cur.kind === 'meeting' || cur.kind === 'email';
      await q(
        `update rock.deal set touched_at = now(), updated_at = now()${isCustomerContact ? ', last_contact_at = now()' : ''} where id = $1`,
        [deal.id],
      );
      eventDealId = deal.id;
    }
  }
  const dto = await readTask(q, ctx, id);
  await recordAudit(q, ctx, { action: 'task.complete', objectType: 'task', objectId: id, detail: eventDealId ? { dealId: eventDealId } : {} });
  await emitEvent(q, ctx, {
    type: 'task.completed', aggregateType: 'task', aggregateId: id,
    payload: { kind: cur.kind, assigneeId: cur.assignee_id, ...(eventDealId ? { dealId: eventDealId } : {}) },
  });
  return dto;
});

// ---- archive
export const archiveTask = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'task.archive', objectType: 'task', objectId: id, operation: 'delete', existenceCheck: { table: 'task', id } }, async (q) => {
  if (!isUuid(id)) throw new HttpError(404, TASK_NOT_FOUND);
  const b = only(body, ['version']);
  const cur = await lockVisibleTask(q, ctx, id);
  if (b.version !== cur.version) throw new HttpError(409, TASK_STALE);
  assertAllowed(ctx, 'Task', 'archive', cur);
  const updated = await q('update rock.task set archived_at = now(), version = version + 1, updated_at = now() where id = $1 and version = $2', [cur.id, cur.version]);
  if (!updated.rowCount) throw new HttpError(409, TASK_STALE);
  await recordAudit(q, ctx, { action: 'task.archive', objectType: 'task', objectId: id, detail: {} });
  await emitEvent(q, ctx, { type: 'task.archived', aggregateType: 'task', aggregateId: id, payload: { assigneeId: cur.assignee_id, dealId: cur.deal_id } });
  return { id: cur.id, archived: true };
});

// ---- restore
export const restoreTask = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'task.restore', objectType: 'task', objectId: id }, async (q) => {
  if (!isUuid(id)) throw new HttpError(404, TASK_NOT_FOUND);
  const b = only(body, ['version']);
  await lockContactHierarchy(q, ctx.tenantId);
  const cur = (await q(
    `select t.* from rock.task t where t.id = $3 and t.tenant_id = $1 and t.archived_at is not null and ${ownerVisiblePredicate('t.assignee_id', '$1', '$2')} for update`,
    [ctx.tenantId, ctx.userId, id])).rows[0];
  if (!cur) throw new HttpError(404, TASK_NOT_FOUND);
  if (b.version !== cur.version) throw new HttpError(409, TASK_STALE);
  assertAllowed(ctx, 'Task', 'archive', cur);
  // Restoring a task whose linked record is archived or no longer visible would produce a task hidden by VISIBLE_TASK.
  try {
    await assertLinksForAssignee(q, ctx, cur.assignee_id, { dealId: cur.deal_id, accountId: cur.account_id, contactId: cur.contact_id, leadId: cur.lead_id });
  } catch (e) {
    if (e instanceof HttpError) throw new HttpError(409, 'リンク先のレコードがアーカイブまたは参照できないため、このタスクは復元できません。');
    throw e;
  }
  const updated = await q('update rock.task set archived_at = null, version = version + 1, updated_at = now() where id = $1 and version = $2', [cur.id, cur.version]);
  if (!updated.rowCount) throw new HttpError(409, TASK_STALE);
  await recordAudit(q, ctx, { action: 'task.restore', objectType: 'task', objectId: id, detail: {} });
  await emitEvent(q, ctx, { type: 'task.restored', aggregateType: 'task', aggregateId: id, payload: { assigneeId: cur.assignee_id, dealId: cur.deal_id } });
  return { id: cur.id, restored: true };
});

export function mountTasks(app: Hono<AppEnv>, db: Db): void {
  app.get('/tasks', async (c) => c.json(await listTasks(db, c.var.ctx, c.req.query())));
  app.post('/tasks', async (c) => c.json(await createTask(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, await readJson(c)), 201));
  app.get('/tasks/:id', async (c) => c.json(await getTask(db, c.var.ctx, c.req.param('id'))));
  app.patch('/tasks/:id', async (c) => c.json(await updateTask(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, c.req.param('id'), await readJson(c))));
  app.post('/tasks/:id/complete', async (c) => c.json(await completeTask(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, c.req.param('id'), await readJson(c))));
  app.post('/tasks/:id/archive', async (c) => c.json(await archiveTask(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, c.req.param('id'), await readJson(c))));
  app.post('/tasks/:id/restore', async (c) => c.json(await restoreTask(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, c.req.param('id'), await readJson(c))));
}
