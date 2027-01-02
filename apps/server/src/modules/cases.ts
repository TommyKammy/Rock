// Step 3a: Standalone case / product complaint management (rock."case", rock.case_event).
// Fixed-table standard object registered in object-registry.ts, protected by AccessKit (Layer 1) + SQL predicates (Layer 2) + PG RLS.
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import {
  HttpError,
  assertAssignable,
  assetReadablePredicate,
  assetWritablePredicate,
  caseReadablePredicate,
  caseWritablePredicate,
  contractWritablePredicate,
  ownerVisiblePredicate,
  type Ctx,
} from '../access.ts';
import { recordAudit } from '../audit.ts';
import { assertAllowed, validatePatch } from '../authz.ts';
import { readJson, requireId } from '../http.ts';
import { lockContactHierarchy } from './relations.ts';
import { withLockConflictDb } from '../lock-conflict.ts';
import { bad, isUuid, oneOf, only, optionalDay, optionalUuid, text, uuid } from '../validation.ts';
import { createNotification } from './notifications.ts';

type Row = Record<string, any> & { id: string; version: number; tenant_id: string };
type Dto = Record<string, any>;

export const CASE_CATEGORIES = ['inquiry', 'complaint', 'defect', 'rma', 'billing', 'other'] as const;
export const CASE_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const CASE_STATUSES = ['new', 'triaging', 'in_progress', 'waiting_customer', 'resolved', 'closed'] as const;
export const CASE_NOTE_KINDS = ['comment', 'customer_reply', 'internal_note'] as const;

function todayJst(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function genCaseNumber(dateStr: string): string {
  return `CS-${dateStr.replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase()}`;
}

function dateText(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v);
  return s.length >= 10 ? s.slice(0, 10) : s;
}

const CASE_COLS = `cs.id, cs.tenant_id, cs.case_number, cs.account_id, cs.contact_id, cs.contract_id, cs.asset_id, cs.product_id,
  cs.subject, cs.description, cs.category, cs.priority, cs.status, cs.due_at, cs.resolved_at, cs.closed_at,
  cs.root_cause, cs.corrective_action, cs.action_due_date, cs.rma_number, cs.owner_id, cs.version,
  cs.created_by, cs.created_at, cs.updated_at, cs.archived_at`;

function caseDto(row: Row, today = todayJst()): Dto {
  const dueAt = dateText(row.due_at);
  const isOpen = row.status !== 'resolved' && row.status !== 'closed';
  return {
    id: row.id,
    case_number: row.case_number,
    account_id: row.account_id,
    account_name: row.account_name ?? null,
    contact_id: row.contact_id ?? null,
    contact_name: row.contact_name ?? null,
    contract_id: row.contract_id ?? null,
    contract_number: row.contract_number ?? null,
    asset_id: row.asset_id ?? null,
    asset_code: row.asset_code ?? null,
    product_id: row.product_id ?? null,
    product_code: row.product_code ?? null,
    subject: row.subject,
    description: row.description ?? '',
    category: row.category,
    priority: row.priority,
    status: row.status,
    due_at: dueAt,
    is_overdue: Boolean(isOpen && dueAt && dueAt < today),
    resolved_at: row.resolved_at ?? null,
    closed_at: row.closed_at ?? null,
    root_cause: row.root_cause ?? '',
    corrective_action: row.corrective_action ?? '',
    action_due_date: dateText(row.action_due_date),
    rma_number: row.rma_number ?? '',
    owner_id: row.owner_id,
    owner_name: row.owner_name ?? null,
    version: Number(row.version),
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at ?? null,
  };
}

function caseEventDto(row: Record<string, any>): Dto {
  return {
    id: Number(row.id),
    case_id: row.case_id,
    actor_id: row.actor_id,
    actor_name: row.actor_name ?? null,
    kind: row.kind,
    body: row.body ?? '',
    old_value: row.old_value ?? null,
    new_value: row.new_value ?? null,
    created_at: row.created_at,
  };
}

async function caseForUpdate(q: Q, ctx: Ctx, id: string): Promise<Row> {
  const row = (await q(
    `select ${CASE_COLS} from rock."case" cs
     where cs.id = $3 and cs.tenant_id = $1 and cs.archived_at is null
       and ${caseWritablePredicate('cs', '$1', '$2')}
     for update of cs`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, 'ケースが見つかりません。');
  return row;
}

async function readCaseDetail(q: Q, ctx: Ctx, id: string): Promise<Dto> {
  const row = (await q(
    `select ${CASE_COLS},
       a.name as account_name, ct.name as contact_name, c2.contract_number,
       ia.asset_code, p.code as product_code, u.name as owner_name
     from rock."case" cs
     join rock.account a on a.id = cs.account_id and a.tenant_id = cs.tenant_id
     join rock.app_user u on u.id = cs.owner_id and u.tenant_id = cs.tenant_id
     left join rock.contact ct on ct.id = cs.contact_id and ct.tenant_id = cs.tenant_id
       and ct.archived_at is null and ${ownerVisiblePredicate('ct.owner_id', '$1', '$2')}
     left join rock.contract c2 on c2.id = cs.contract_id and c2.tenant_id = cs.tenant_id
     left join rock.installed_asset ia on ia.id = cs.asset_id and ia.tenant_id = cs.tenant_id
     left join rock.product p on p.id = cs.product_id and p.tenant_id = cs.tenant_id
     where cs.id = $3 and cs.tenant_id = $1 and cs.archived_at is null
       and ${caseReadablePredicate('cs', '$1', '$2')}`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0];
  if (!row) throw new HttpError(404, 'ケースが見つかりません。');

  const events = (await q(
    `select ev.id, ev.case_id, ev.actor_id, u.name as actor_name, ev.kind, ev.body, ev.old_value, ev.new_value, ev.created_at
     from rock.case_event ev
     join rock.app_user u on u.id = ev.actor_id and u.tenant_id = ev.tenant_id
     where ev.tenant_id = $1 and ev.case_id = $2
     order by ev.created_at desc, ev.id desc`,
    [ctx.tenantId, id],
  )).rows.map(caseEventDto);

  const base = caseDto(row);
  return {
    id: base.id,
    case_number: base.case_number,
    account_id: base.account_id,
    account_name: base.account_name,
    contact_id: base.contact_id,
    contact_name: base.contact_name,
    contract_id: base.contract_id,
    contract_number: base.contract_number,
    asset_id: base.asset_id,
    asset_code: base.asset_code,
    product_id: base.product_id,
    product_code: base.product_code,
    subject: base.subject,
    description: base.description,
    category: base.category,
    priority: base.priority,
    status: base.status,
    due_at: base.due_at,
    is_overdue: base.is_overdue,
    resolved_at: base.resolved_at,
    closed_at: base.closed_at,
    root_cause: base.root_cause,
    corrective_action: base.corrective_action,
    action_due_date: base.action_due_date,
    rma_number: base.rma_number,
    owner_id: base.owner_id,
    owner_name: base.owner_name,
    version: base.version,
    created_by: base.created_by,
    created_at: base.created_at,
    updated_at: base.updated_at,
    archived_at: base.archived_at,
    events,
  };
}

async function validateCaseLinks(
  q: Q,
  ctx: Ctx,
  accountId: string,
  links: {
    contactId: string | null;
    contractId: string | null;
    assetId: string | null;
    productId: string | null;
  },
  changedFlags: { contact: boolean; contract: boolean; asset: boolean; product: boolean },
): Promise<void> {
  if (changedFlags.contact && links.contactId) {
    const r = await q(
      `select ct.id, ct.account_id, ct.anonymized_at from rock.contact ct
       where ct.id = $3 and ct.tenant_id = $1 and ct.archived_at is null
         and ${ownerVisiblePredicate('ct.owner_id', '$1', '$2')}
       for key share of ct`,
      [ctx.tenantId, ctx.userId, links.contactId],
    );
    if (!r.rowCount) throw bad('指定された担当者（コンタクト）が見つかりません。');
    if (String(r.rows[0].account_id) !== accountId) throw bad('担当者（コンタクト）と取引先が一致しません。');
    if (r.rows[0].anonymized_at !== null && r.rows[0].anonymized_at !== undefined) {
      throw new HttpError(422, '匿名化済みの担当者は変更・関連付けできません。新しく担当者を登録してください。', 'CONTACT_ANONYMIZED');
    }
  }
  if (changedFlags.contract && links.contractId) {
    const r = await q(
      `select c.id, c.account_id from rock.contract c
       where c.id = $3 and c.tenant_id = $1 and c.archived_at is null
         and ${contractWritablePredicate('c', '$1', '$2')}`,
      [ctx.tenantId, ctx.userId, links.contractId],
    );
    if (!r.rowCount) throw bad('指定された契約が見つかりません。');
    if (String(r.rows[0].account_id) !== accountId) throw bad('契約と取引先が一致しません。');
  }
  if (changedFlags.asset && links.assetId) {
    const r = await q(
      `select ia.id, ia.account_id from rock.installed_asset ia
       where ia.id = $3 and ia.tenant_id = $1 and ia.archived_at is null
         and (${assetWritablePredicate('ia', '$1', '$2')} or ${assetReadablePredicate('ia', '$1', '$2')})`,
      [ctx.tenantId, ctx.userId, links.assetId],
    );
    if (!r.rowCount) throw bad('指定された導入資産が見つかりません。');
    if (String(r.rows[0].account_id) !== accountId) throw bad('導入資産と取引先が一致しません。');
  }
  if (changedFlags.product && links.productId) {
    const r = await q('select id from rock.product where id = $1 and tenant_id = $2', [links.productId, ctx.tenantId]);
    if (!r.rowCount) throw bad('指定された製品が見つかりません。');
  }
}

async function listCases(db: Db, ctx: Ctx, query: Record<string, string | undefined>): Promise<Dto[]> {
  const archived = query.archived === '1' || query.archived === 'true';
  const where = ['cs.tenant_id = $1', archived ? 'cs.archived_at is not null' : 'cs.archived_at is null', caseReadablePredicate('cs', '$1', '$2')];
  const params: unknown[] = [ctx.tenantId, ctx.userId];
  const today = todayJst();

  if (query.status) {
    params.push(oneOf(query.status, CASE_STATUSES, 'ケースステータス'));
    where.push(`cs.status = $${params.length}`);
  }
  if (query.priority) {
    params.push(oneOf(query.priority, CASE_PRIORITIES, '優先度'));
    where.push(`cs.priority = $${params.length}`);
  }
  if (query.category) {
    params.push(oneOf(query.category, CASE_CATEGORIES, 'カテゴリ'));
    where.push(`cs.category = $${params.length}`);
  }
  if (query.accountId) {
    if (!isUuid(query.accountId)) throw bad('取引先の指定が正しくありません。');
    params.push(query.accountId);
    where.push(`cs.account_id = $${params.length}`);
  }
  if (query.contractId) {
    if (!isUuid(query.contractId)) throw bad('契約の指定が正しくありません。');
    params.push(query.contractId);
    where.push(`cs.contract_id = $${params.length}`);
  }
  if (query.assetId) {
    if (!isUuid(query.assetId)) throw bad('導入資産の指定が正しくありません。');
    params.push(query.assetId);
    where.push(`cs.asset_id = $${params.length}`);
  }
  if (query.overdue === '1' || query.overdue === 'true') {
    params.push(today);
    where.push(`cs.status not in ('resolved', 'closed') and cs.due_at is not null and cs.due_at < $${params.length}::date`);
  }

  return db.read(async (q) => {
    const rows = (await q(
      `select ${CASE_COLS},
         a.name as account_name, ct.name as contact_name, c2.contract_number,
         ia.asset_code, p.code as product_code, u.name as owner_name
       from rock."case" cs
       join rock.account a on a.id = cs.account_id and a.tenant_id = cs.tenant_id
       join rock.app_user u on u.id = cs.owner_id and u.tenant_id = cs.tenant_id
       left join rock.contact ct on ct.id = cs.contact_id and ct.tenant_id = cs.tenant_id
         and ct.archived_at is null and ${ownerVisiblePredicate('ct.owner_id', '$1', '$2')}
       left join rock.contract c2 on c2.id = cs.contract_id and c2.tenant_id = cs.tenant_id
       left join rock.installed_asset ia on ia.id = cs.asset_id and ia.tenant_id = cs.tenant_id
       left join rock.product p on p.id = cs.product_id and p.tenant_id = cs.tenant_id
       where ${where.join(' and ')}
       order by
         case when cs.status in ('resolved', 'closed') then 1 else 0 end asc,
         case cs.priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end asc,
         cs.due_at asc nulls last,
         cs.created_at desc, cs.id desc`,
      params,
    )).rows;
    return rows.map((r) => caseDto(r, today));
  });
}

async function createCase(db: Db, ctx: Ctx, body: unknown): Promise<Dto> {
  assertAllowed(ctx, 'Case', 'create');
  const b = only(body, [
    'accountId', 'contactId', 'contractId', 'assetId', 'productId',
    'subject', 'description', 'category', 'priority', 'status', 'dueAt',
    'rootCause', 'correctiveAction', 'actionDueDate', 'rmaNumber', 'ownerId',
  ]);
  const accountId = uuid(b.accountId, '取引先');
  const contactId = optionalUuid(b.contactId, '担当者（コンタクト）');
  const contractId = optionalUuid(b.contractId, '契約');
  const assetId = optionalUuid(b.assetId, '導入資産');
  const productId = optionalUuid(b.productId, '製品');
  const subject = text(b.subject, '件名', 200);
  const description = text(b.description ?? '', '内容', 4000, false);
  const category = b.category === undefined ? 'inquiry' : oneOf(b.category, CASE_CATEGORIES, 'カテゴリ');
  const priority = b.priority === undefined ? 'normal' : oneOf(b.priority, CASE_PRIORITIES, '優先度');
  const status = b.status === undefined ? 'new' : oneOf(b.status, CASE_STATUSES, 'ケースステータス');
  const dueAt = optionalDay(b.dueAt, '対応期限');
  const rootCause = text(b.rootCause ?? '', '原因', 2000, false);
  const correctiveAction = text(b.correctiveAction ?? '', '対策', 2000, false);
  const actionDueDate = optionalDay(b.actionDueDate, '対策期限');
  const rmaNumber = text(b.rmaNumber ?? '', '返品・RMA番号', 80, false);

  const requestedOwner = optionalUuid(b.ownerId, '担当者');
  if (requestedOwner && requestedOwner !== ctx.userId) {
    validatePatch(ctx, 'Case', { id: 'new', version: 1, tenant_id: ctx.tenantId }, { owner_id: requestedOwner });
  }
  const ownerId = requestedOwner ?? ctx.userId;

  return db.write(async (q) => {
    if (contactId) {
      // Acquire contact hierarchy lock before account/contact KEY SHARE locks to avoid deadlocks with account merge.
      await lockContactHierarchy(q, ctx.tenantId);
    }
    await assertAssignable(q, ctx, ownerId);
    const acc = await q('select id from rock.account where id = $1 and tenant_id = $2 and archived_at is null for key share', [accountId, ctx.tenantId]);
    if (!acc.rowCount) throw bad('指定された取引先が見つかりません。');
    await validateCaseLinks(
      q,
      ctx,
      accountId,
      { contactId, contractId, assetId, productId },
      { contact: true, contract: true, asset: true, product: true },
    );

    const caseNumber = genCaseNumber(todayJst());
    const resolvedAtSql = status === 'resolved' || status === 'closed' ? 'now()' : 'null';
    const closedAtSql = status === 'closed' ? 'now()' : 'null';
    const inserted = (await q(
      `insert into rock."case" (
         tenant_id, case_number, account_id, contact_id, contract_id, asset_id, product_id,
         subject, description, category, priority, status, due_at, resolved_at, closed_at,
         root_cause, corrective_action, action_due_date, rma_number, owner_id, created_by
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::date,${resolvedAtSql},${closedAtSql},$14,$15,$16::date,$17,$18,$19)
       returning id`,
      [
        ctx.tenantId, caseNumber, accountId, contactId, contractId, assetId, productId,
        subject, description, category, priority, status, dueAt,
        rootCause, correctiveAction, actionDueDate, rmaNumber, ownerId, ctx.userId,
      ],
    )).rows[0];
    const caseId = String(inserted.id);

    await q(
      `insert into rock.case_event (tenant_id, case_id, actor_id, kind, body, new_value)
       values ($1, $2, $3, 'created', $4, $5)`,
      [ctx.tenantId, caseId, ctx.userId, subject, status],
    );

    if (ownerId !== ctx.userId) {
      const ownerRow = (await q('select active from rock.app_user where id = $1 and tenant_id = $2', [ownerId, ctx.tenantId])).rows[0];
      if (ownerRow?.active) {
        await createNotification(q, ctx.tenantId, {
          userId: ownerId,
          kind: 'case_assigned',
          title: `ケースが割り当てられました: ${caseNumber} ${subject}`,
          body: 'ケース・クレーム画面で内容を確認してください。',
          linkType: 'case',
          linkId: caseId,
          dedupeKey: `case_assigned:${caseId}:${ownerId}:v1`,
        });
      }
    }

    await recordAudit(q, ctx, { action: 'case.create', objectType: 'case', objectId: caseId, detail: { caseNumber, category, priority } });
    return readCaseDetail(q, ctx, caseId);
  });
}

async function updateCase(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, [
    'version', 'contactId', 'contractId', 'assetId', 'productId',
    'subject', 'description', 'category', 'priority', 'status', 'dueAt',
    'rootCause', 'correctiveAction', 'actionDueDate', 'rmaNumber', 'ownerId',
  ]);
  return db.write(async (q) => {
    if (b.contactId !== undefined) {
      // Acquire contact hierarchy lock before locking case row to avoid deadlock cycles with account merge updating contact.account_id.
      await lockContactHierarchy(q, ctx.tenantId);
    }
    const cur = await caseForUpdate(q, ctx, id);
    if (b.version !== Number(cur.version)) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');

    const raw: Record<string, unknown> = {};
    if (b.contactId !== undefined) raw.contact_id = optionalUuid(b.contactId, '担当者（コンタクト）') ?? '';
    if (b.contractId !== undefined) raw.contract_id = optionalUuid(b.contractId, '契約') ?? '';
    if (b.assetId !== undefined) raw.asset_id = optionalUuid(b.assetId, '導入資産') ?? '';
    if (b.productId !== undefined) raw.product_id = optionalUuid(b.productId, '製品') ?? '';
    if (b.subject !== undefined) raw.subject = text(b.subject, '件名', 200);
    if (b.description !== undefined) raw.description = text(b.description, '内容', 4000, false);
    if (b.category !== undefined) raw.category = oneOf(b.category, CASE_CATEGORIES, 'カテゴリ');
    if (b.priority !== undefined) raw.priority = oneOf(b.priority, CASE_PRIORITIES, '優先度');
    if (b.status !== undefined) raw.status = oneOf(b.status, CASE_STATUSES, 'ケースステータス');
    if (b.dueAt !== undefined) raw.due_at = optionalDay(b.dueAt, '対応期限') ?? '';
    if (b.rootCause !== undefined) raw.root_cause = text(b.rootCause, '原因', 2000, false);
    if (b.correctiveAction !== undefined) raw.corrective_action = text(b.correctiveAction, '対策', 2000, false);
    if (b.actionDueDate !== undefined) raw.action_due_date = optionalDay(b.actionDueDate, '対策期限') ?? '';
    if (b.rmaNumber !== undefined) raw.rma_number = text(b.rmaNumber, '返品・RMA番号', 80, false);
    if (b.ownerId !== undefined) raw.owner_id = uuid(b.ownerId, '担当者');

    const checked = Object.keys(raw).length > 0 ? validatePatch(ctx, 'Case', cur, raw) : (assertAllowed(ctx, 'Case', 'update', cur), {});

    const nextContactId = checked.contact_id !== undefined ? (String(checked.contact_id) === '' ? null : String(checked.contact_id)) : (cur.contact_id ? String(cur.contact_id) : null);
    const nextContractId = checked.contract_id !== undefined ? (String(checked.contract_id) === '' ? null : String(checked.contract_id)) : (cur.contract_id ? String(cur.contract_id) : null);
    const nextAssetId = checked.asset_id !== undefined ? (String(checked.asset_id) === '' ? null : String(checked.asset_id)) : (cur.asset_id ? String(cur.asset_id) : null);
    const nextProductId = checked.product_id !== undefined ? (String(checked.product_id) === '' ? null : String(checked.product_id)) : (cur.product_id ? String(cur.product_id) : null);

    await validateCaseLinks(
      q,
      ctx,
      String(cur.account_id),
      { contactId: nextContactId, contractId: nextContractId, assetId: nextAssetId, productId: nextProductId },
      {
        contact: (nextContactId?.toLowerCase() ?? null) !== (cur.contact_id ? String(cur.contact_id).toLowerCase() : null),
        contract: nextContractId !== (cur.contract_id ? String(cur.contract_id) : null),
        asset: nextAssetId !== (cur.asset_id ? String(cur.asset_id) : null),
        product: nextProductId !== (cur.product_id ? String(cur.product_id) : null),
      },
    );

    const nextOwner = checked.owner_id !== undefined ? String(checked.owner_id) : String(cur.owner_id);
    const ownerChanged = nextOwner !== String(cur.owner_id);
    if (ownerChanged) await assertAssignable(q, ctx, nextOwner);

    const nextStatus = checked.status !== undefined ? String(checked.status) : String(cur.status);
    const statusChanged = nextStatus !== String(cur.status);
    const nextDue = checked.due_at !== undefined ? (String(checked.due_at) === '' ? null : String(checked.due_at)) : dateText(cur.due_at);
    const nextActionDue = checked.action_due_date !== undefined ? (String(checked.action_due_date) === '' ? null : String(checked.action_due_date)) : dateText(cur.action_due_date);

    let nextResolvedAt: unknown = cur.resolved_at ?? null;
    let nextClosedAt: unknown = cur.closed_at ?? null;
    if (statusChanged) {
      if (nextStatus === 'resolved') {
        nextResolvedAt = cur.resolved_at ?? new Date().toISOString();
        nextClosedAt = null;
      } else if (nextStatus === 'closed') {
        nextResolvedAt = cur.resolved_at ?? new Date().toISOString();
        nextClosedAt = new Date().toISOString();
      } else {
        nextResolvedAt = null;
        nextClosedAt = null;
      }
    }

    const nextVersion = Number(cur.version) + 1;
    await q(
      `update rock."case" set
         contact_id = $2, contract_id = $3, asset_id = $4, product_id = $5,
         subject = $6, description = $7, category = $8, priority = $9, status = $10,
         due_at = $11::date, resolved_at = $12::timestamptz, closed_at = $13::timestamptz,
         root_cause = $14, corrective_action = $15, action_due_date = $16::date, rma_number = $17,
         owner_id = $18, version = $19, updated_at = now()
       where id = $1 and tenant_id = $20`,
      [
        id,
        nextContactId,
        nextContractId,
        nextAssetId,
        nextProductId,
        checked.subject !== undefined ? String(checked.subject) : String(cur.subject),
        checked.description !== undefined ? String(checked.description) : String(cur.description ?? ''),
        checked.category !== undefined ? String(checked.category) : String(cur.category),
        checked.priority !== undefined ? String(checked.priority) : String(cur.priority),
        nextStatus,
        nextDue,
        nextResolvedAt,
        nextClosedAt,
        checked.root_cause !== undefined ? String(checked.root_cause) : String(cur.root_cause ?? ''),
        checked.corrective_action !== undefined ? String(checked.corrective_action) : String(cur.corrective_action ?? ''),
        nextActionDue,
        checked.rma_number !== undefined ? String(checked.rma_number) : String(cur.rma_number ?? ''),
        nextOwner,
        nextVersion,
        ctx.tenantId,
      ],
    );

    if (statusChanged) {
      await q(
        `insert into rock.case_event (tenant_id, case_id, actor_id, kind, body, old_value, new_value)
         values ($1, $2, $3, 'status_change', '', $4, $5)`,
        [ctx.tenantId, id, ctx.userId, String(cur.status), nextStatus],
      );
    }
    if (ownerChanged) {
      await q(
        `insert into rock.case_event (tenant_id, case_id, actor_id, kind, body, old_value, new_value)
         values ($1, $2, $3, 'owner_change', '', $4, $5)`,
        [ctx.tenantId, id, ctx.userId, String(cur.owner_id), nextOwner],
      );
      if (nextOwner !== ctx.userId) {
        const ownerRow = (await q('select active from rock.app_user where id = $1 and tenant_id = $2', [nextOwner, ctx.tenantId])).rows[0];
        if (ownerRow?.active) {
          const subjectStr = checked.subject !== undefined ? String(checked.subject) : String(cur.subject);
          await createNotification(q, ctx.tenantId, {
            userId: nextOwner,
            kind: 'case_assigned',
            title: `ケースが割り当てられました: ${cur.case_number} ${subjectStr}`,
            body: 'ケース・クレーム画面で内容を確認してください。',
            linkType: 'case',
            linkId: id,
            dedupeKey: `case_assigned:${id}:${nextOwner}:v${nextVersion}`,
          });
        }
      }
    }

    await recordAudit(q, ctx, { action: 'case.update', objectType: 'case', objectId: id, detail: { fields: Object.keys(checked) } });
    const stillVisible = await q(
      `select 1 from rock."case" cs where cs.id = $3 and cs.tenant_id = $1 and cs.archived_at is null and ${caseReadablePredicate('cs', '$1', '$2')}`,
      [ctx.tenantId, ctx.userId, id],
    );
    if (!stillVisible.rowCount) {
      return { id, version: nextVersion, visible: false };
    }
    return readCaseDetail(q, ctx, id);
  });
}

async function addCaseEvent(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['kind', 'body']);
  const kind = b.kind === undefined ? 'comment' : oneOf(b.kind, CASE_NOTE_KINDS, '記録種別');
  const noteBody = text(b.body, '本文', 4000);
  return db.write(async (q) => {
    const cur = await caseForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Case', 'update', cur);
    const inserted = (await q(
      `insert into rock.case_event (tenant_id, case_id, actor_id, kind, body)
       values ($1, $2, $3, $4, $5)
       returning id, case_id, actor_id, kind, body, old_value, new_value, created_at`,
      [ctx.tenantId, id, ctx.userId, kind, noteBody],
    )).rows[0];
    await q('update rock."case" set updated_at = now() where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
    const actorRow = (await q('select name from rock.app_user where id = $1 and tenant_id = $2', [ctx.userId, ctx.tenantId])).rows[0];
    await recordAudit(q, ctx, { action: 'case.event_add', objectType: 'case', objectId: id, detail: { kind } });
    return caseEventDto({
      id: inserted.id,
      case_id: inserted.case_id,
      actor_id: inserted.actor_id,
      actor_name: actorRow?.name ?? null,
      kind: inserted.kind,
      body: inserted.body,
      old_value: inserted.old_value,
      new_value: inserted.new_value,
      created_at: inserted.created_at,
    });
  });
}

async function archiveCase(db: Db, ctx: Ctx, id: string, body: unknown): Promise<Dto> {
  const b = only(body, ['version']);
  return db.write(async (q) => {
    const cur = await caseForUpdate(q, ctx, id);
    assertAllowed(ctx, 'Case', 'archive', cur);
    if (b.version !== Number(cur.version)) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。');
    await q(
      'update rock."case" set archived_at = now(), version = version + 1, updated_at = now() where id = $1 and tenant_id = $2',
      [id, ctx.tenantId],
    );
    await recordAudit(q, ctx, { action: 'case.archive', objectType: 'case', objectId: id, detail: {} });
    return { id, archived: true };
  });
}

export function mountCases(app: Hono<AppEnv>, db: Db): void {
  app.get('/cases', async (c) => c.json(await listCases(db, c.var.ctx, c.req.query())));
  app.post('/cases', async (c) => c.json(await createCase(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, await readJson(c)), 201));
  app.get('/cases/:id', async (c) => {
    const id = requireId(c.req.param('id'), 'ケースが見つかりません。');
    const ctx = c.var.ctx;
    return c.json(await db.read((q) => readCaseDetail(q, ctx, id)));
  });
  app.patch('/cases/:id', async (c) => c.json(await updateCase(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), c.var.ctx, requireId(c.req.param('id'), 'ケースが見つかりません。'), await readJson(c))));
  app.post('/cases/:id/events', async (c) => c.json(await addCaseEvent(db, c.var.ctx, requireId(c.req.param('id'), 'ケースが見つかりません。'), await readJson(c)), 201));
  app.post('/cases/:id/archive', async (c) => c.json(await archiveCase(db, c.var.ctx, requireId(c.req.param('id'), 'ケースが見つかりません。'), await readJson(c))));
}
