import { type Ctx, HttpError, VISIBLE_DEALS, STALL_DAYS, assertAssignable, dealForUpdate, ownerVisiblePredicate } from './access.ts';
import { emitEvent, readWithDeniedAudit, recordAudit, writeWithDeniedAudit } from './audit.ts';
import { assertAllowed, capabilitiesFor, check, dealAccessValues, projectRow, validatePatch } from './authz.ts';
import { customFieldDefs, normalizeCustomValues } from './modules/admin.ts';
import { lockAccountHierarchy, validateParentAccount } from './modules/relations.ts';
import { assertStageExitCriteria } from './modules/pipelines.ts';
import { amount, bad, day, oneOf, only, optionalDay, text, uuid, validateCorporateNumber } from './validation.ts';
import type { Db, Q } from '@rock/db';

export const STAGES = ['contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost'] as const;
const NOTE_KINDS = ['note', 'call', 'meeting', 'email'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const dealId = (v: string) => { if (!UUID.test(v)) throw new HttpError(404, '商談が見つかりません。'); return v; };

const P = (ctx: Ctx, ...rest: unknown[]) => [ctx.tenantId, ctx.userId, ...rest];
export const DEAL_COLS = `id, name, account_id, account_name, owner_id, owner_name, stage, amount, close_date, next_step, next_step_due_date,
  primary_contact_id, lost_reason, management_note, custom, pipeline_id, stage_since, touched_at, last_contact_at,
  version, is_open, is_stalled, is_overdue, is_next_step_overdue, quiet_days`;

/** Layer-1 projection of a deal row: fields the caller's roles may not read disappear from the DTO. */
export function readDealDto(ctx: Ctx, row: Record<string, any>): Record<string, any> {
  const dto = projectRow(ctx, 'Deal', { id: row.id, version: row.version, tenant_id: row.tenant_id ?? ctx.tenantId } as { id: string; version: number; tenant_id: string }, dealAccessValues(row));
  if (!dto) throw new HttpError(403, 'この商談を読む権限がありません。', 'NO_GRANT');
  const out: Record<string, any> = {
    account_name: row.account_name,
    owner_name: row.owner_name,
    next_step_due_date: row.next_step_due_date ?? null,
    pipeline_id: row.pipeline_id ?? null,
    custom: row.custom ?? {},
    stage_since: row.stage_since,
    touched_at: row.touched_at,
    last_contact_at: row.last_contact_at ?? null,
    version: Number(row.version),
    is_open: Boolean(row.is_open),
    is_stalled: Boolean(row.is_stalled),
    is_overdue: Boolean(row.is_overdue),
    is_next_step_overdue: Boolean(row.is_next_step_overdue),
    quiet_days: Number(row.quiet_days),
  };
  Object.assign(out, dto);
  if (out.primary_contact_id === '') out.primary_contact_id = null;
  return out;
}

// ---- people
// The dev sign-in picker has no request context and lists every active synthetic user.
// In SSO mode a session always supplies ctx, and the directory must stay inside that tenant.
export const listUsers = (db: Db, ctx?: Ctx) => db.read(async (q) => ctx
  ? (await q('select u.id, u.tenant_id, u.name, r.name as role from rock.app_user u join rock.sales_role r on r.id = u.role_id where u.active and u.tenant_id = $1 order by u.sort', [ctx.tenantId])).rows
  : (await q('select u.id, u.tenant_id, u.name, r.name as role from rock.app_user u join rock.sales_role r on r.id = u.role_id where u.active order by u.sort')).rows);

/** Resolves an authenticated user id to the full request context (role and admin flag included). */
export const resolveUser = (db: Db, id: string): Promise<Ctx | undefined> => db.read(async (q) => {
  const row = (await q(
    `select u.id, u.tenant_id, u.name, u.email, u.role_id, r.name as role_name, r.is_admin,
       exists (select 1 from rock.sales_role c where c.parent_id = u.role_id) as manages
       from rock.app_user u join rock.sales_role r on r.id = u.role_id
      where u.id = $1 and u.active`, [id])).rows[0];
  if (!row) return undefined;
  const roles = ['rep', ...(row.manages ? ['manager'] : []), ...(row.is_admin ? ['admin'] : [])];
  return { tenantId: row.tenant_id, userId: row.id, name: row.name, roleId: row.role_id, roleName: row.role_name, isAdmin: row.is_admin, roles, authMethod: 'dev' as const };
});

export const me = (db: Db, ctx: Ctx) => db.read(async (q) => {
  const team = (await q(
    `select u.id, u.name, r.name as role from rock.app_user u join rock.sales_role r on r.id = u.role_id
      where ${ownerVisiblePredicate('u.id', '$1', '$2')} order by u.sort`, P(ctx))).rows;
  return {
    user: team.find((u) => u.id === ctx.userId), team, isManager: team.length > 1, isAdmin: ctx.isAdmin ?? false,
    stallDays: Number((await q('select coalesce((select stall_days from rock.sales_process where tenant_id = $1), 14) as n', [ctx.tenantId])).rows[0].n),
    capabilities: capabilitiesFor(ctx),
    dealCreateFields: check(ctx, 'Deal', 'create').fields,
    dealUpdateFields: check(ctx, 'Deal', 'update').fields,
    contactCreateFields: check(ctx, 'Contact', 'create').fields,
    contactUpdateFields: check(ctx, 'Contact', 'update').fields,
  };
});

// ---- deals
/** Read-only sales member profile scoped to the caller's visible_users. Admin/SCIM/session fields are never exposed here. */
export const getMemberProfile = (db: Db, ctx: Ctx, rawId: string) => {
  if (!UUID.test(rawId)) throw new HttpError(404, '担当者が見つかりません。');
  return readWithDeniedAudit(db, ctx, { action: 'member.read', objectType: 'app_user', objectId: rawId, operation: 'read', existenceCheck: { table: 'app_user', id: rawId } }, () => db.read(async (q) => {
    const row = (await q(
      `select u.id, u.name, coalesce(u.title, '') as title, coalesce(u.email, '') as email, r.name as role
         from rock.app_user u join rock.sales_role r on r.id = u.role_id
        where u.id = $3 and u.tenant_id = $1 and u.active
          and ${ownerVisiblePredicate('u.id', '$1', '$2')}`,
      [ctx.tenantId, ctx.userId, rawId])).rows[0];
    if (!row) throw new HttpError(404, '担当者が見つかりません。');
    return row;
  }));
};

export const listDeals = (db: Db, ctx: Ctx) => db.read(async (q) => (await q(
  `with ${VISIBLE_DEALS} select ${DEAL_COLS} from v
    where is_open or stage_since > now() - interval '90 days' order by close_date, id`, P(ctx))).rows.map((r) => readDealDto(ctx, r)));

async function contactName(q: Q, ctx: Ctx, id: string | null): Promise<string> {
  if (!id) return '';
  const r = await q('select name from rock.contact where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
  return r.rows[0]?.name ?? '';
}

const EVENT_FIELD: Record<string, string> = {
  name: 'name', stage: 'stage', amount: 'amount', close_date: 'close_date', next_step: 'next_step',
  owner: 'owner_id', contact: 'primary_contact_id', lost_reason: 'lost_reason', management_note: 'management_note',
};
const DEAL_EVENT_KINDS = ['created', 'stage', 'amount', 'close_date', 'next_step', 'owner', 'name', 'note', 'call', 'meeting', 'email', 'task', 'contact', 'lost_reason', 'management_note', 'custom', 'quote', 'document', 'ai_draft'] as const;

/** Event kinds whose payload/body are visible under the given readable Deal fields.
 *  Manager-only history such as management_note must be filtered in SQL before LIMIT everywhere deal events are exposed. */
export function readableDealEventKindsForFields(fields: Iterable<string>): string[] {
  const readable = new Set(fields);
  return DEAL_EVENT_KINDS.filter((kind) => !(EVENT_FIELD[kind] && !readable.has(EVENT_FIELD[kind])));
}

/** Event kinds whose payload/body the caller may see under the current Deal.read field grants.
 *  Manager-only history such as management_note must be filtered in SQL/JS everywhere deal events are exposed. */
export function readableDealEventKinds(ctx: Ctx): string[] {
  const decision = check(ctx, 'Deal', 'read');
  if (!decision.allow) return [];
  return readableDealEventKindsForFields(decision.fields);
}

export const AI_EXCLUDED_DEAL_EVENT_KINDS = ['contact', 'custom', 'management_note'] as const;
export type ReadDealOptions = { excludeEventKinds?: readonly string[] };

export async function readDeal(q: Q, ctx: Ctx, id: string, options?: ReadDealOptions) {
  const raw = (await q(`with ${VISIBLE_DEALS} select ${DEAL_COLS} from v where id = $3`, P(ctx, id))).rows[0];
  if (!raw) throw new HttpError(404, '商談が見つかりません。');
  const deal = readDealDto(ctx, raw);
  const decision = check(ctx, 'Deal', 'read', raw);
  const baseAllowedKinds = decision.allow ? readableDealEventKindsForFields(decision.fields) : [];
  const excludedKinds = options?.excludeEventKinds?.length ? new Set(options.excludeEventKinds) : null;
  const allowedKinds = excludedKinds ? baseAllowedKinds.filter((k) => !excludedKinds.has(k)) : baseAllowedKinds;
  // Filter hidden field-history kinds in SQL before LIMIT 200 so hidden entries never crowd out visible history.
  const events = allowedKinds.length === 0 ? [] : (await q(
    `select e.id, e.kind, e.body, e.created_at, u.name as actor,
        case when e.kind = 'owner' then (select au.name from rock.app_user au where au.id::text = e.old_value and au.tenant_id = e.tenant_id) else e.old_value end as old_value,
        case when e.kind = 'owner' then (select au.name from rock.app_user au where au.id::text = e.new_value and au.tenant_id = e.tenant_id) else e.new_value end as new_value
      from rock.deal_event e join rock.app_user u on u.id = e.actor_id and u.tenant_id = e.tenant_id
      where e.tenant_id = $1 and e.deal_id = $2 and e.kind = any($3::text[])
      order by e.created_at desc, e.id desc limit 200`, [ctx.tenantId, id, allowedKinds])).rows.map((e) => ({
        id: e.id, kind: e.kind, body: e.body, created_at: e.created_at, actor: e.actor,
        old_value: e.old_value, new_value: e.new_value,
      }));
  return { ...deal, events };
}
export const getDeal = (db: Db, ctx: Ctx, id: string, options?: ReadDealOptions) => readWithDeniedAudit(
  db, ctx,
  { action: 'deal.read', objectType: 'deal', objectId: id, operation: 'read', existenceCheck: { table: 'deal', id } },
  () => db.read((q) => readDeal(q, ctx, id, options)),
);

const addEvent = (q: Q, ctx: Ctx, deal: string, kind: string, body: string, a: string | null = null, b: string | null = null) => q(
  'insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value) values ($1, $3, $2, $4, $5, $6, $7)', P(ctx, deal, kind, body, a, b));

async function primaryContact(q: Q, ctx: Ctx, accountId: string, value: unknown): Promise<string | null> {
  if (value === null || value === undefined || value === '') return null;
  const id = uuid(value, '主な担当者');
  const r = await q(
    `select c.anonymized_at from rock.contact c where c.id = $1 and c.tenant_id = $2 and c.account_id = $3 and c.archived_at is null
       and ${ownerVisiblePredicate('c.owner_id', '$2', '$4')} for key share of c`, [id, ctx.tenantId, accountId, ctx.userId]);
  if (!r.rowCount) throw bad('その担当者は、この取引先の商談に付けられません。');
  if (r.rows[0].anonymized_at !== null && r.rows[0].anonymized_at !== undefined) {
    throw new HttpError(422, '匿名化済みの担当者は変更・関連付けできません。新しく担当者を登録してください。', 'CONTACT_ANONYMIZED');
  }
  return id;
}

const DEAL_API_TO_DB: Record<string, string> = {
  name: 'name', stage: 'stage', amount: 'amount', closeDate: 'close_date', nextStep: 'next_step',
  ownerId: 'owner_id', primaryContactId: 'primary_contact_id', lostReason: 'lost_reason', managementNote: 'management_note',
};

export const createDeal = (db: Db, ctx: Ctx, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'deal.create', objectType: 'deal', operation: 'create' }, async (q) => {
  const b = only(body, ['name', 'accountId', 'amount', 'closeDate', 'stage', 'ownerId', 'nextStep', 'nextStepDueDate', 'primaryContactId', 'lostReason', 'managementNote', 'pipelineId', 'custom']);
  const fields = assertAllowed(ctx, 'Deal', 'create');
  const allowed = new Set(fields);
  for (const apiKey of Object.keys(DEAL_API_TO_DB)) {
    if (b[apiKey] !== undefined && !allowed.has(DEAL_API_TO_DB[apiKey])) throw new HttpError(422, 'この項目を指定する権限がありません。', 'FIELD_NOT_ALLOWED');
  }
  const accountId = uuid(b.accountId, '取引先');
  const ownerId = b.ownerId === undefined ? ctx.userId : uuid(b.ownerId, '担当者');
  let pipelineId = b.pipelineId === undefined || b.pipelineId === null || b.pipelineId === '' ? null : uuid(b.pipelineId, 'パイプライン');
  if (pipelineId && !(await q('select 1 from rock.pipeline where id = $1 and tenant_id = $2 and archived_at is null for share', [pipelineId, ctx.tenantId])).rowCount) {
    throw bad('指定されたパイプラインが見つかりません。');
  }
  if (!pipelineId) {
    const defPipeline = (await q('select id from rock.pipeline where tenant_id = $1 and is_default = true and archived_at is null order by created_at asc limit 1 for share', [ctx.tenantId])).rows[0];
    if (defPipeline?.id) pipelineId = String(defPipeline.id);
  }
  const stage = oneOf(b.stage ?? 'contact', STAGES, 'ステージ');
  const lostReason = text(b.lostReason ?? '', '失注理由', 500, false);
  if (stage === 'lost' && !lostReason) throw bad('失注のときは失注理由を入力してください。');
  const name = text(b.name, '商談名', 100);
  const amt = amount(b.amount);
  const closeDate = day(b.closeDate);
  const nextStep = text(b.nextStep ?? '', '次の一手', 500, false);
  const nextStepDueDate = optionalDay(b.nextStepDueDate, '次の一手の期限');
  const managementNote = text(b.managementNote ?? '', '上長メモ', 1000, false);
  const customJson = JSON.stringify(normalizeCustomValues(await customFieldDefs(q, ctx.tenantId, 'deal'), b.custom ?? {}, {}, { partial: false }));
  await assertAssignable(q, ctx, ownerId);
  if (!(await q('select 1 from rock.account where id = $1 and tenant_id = $2 and archived_at is null for key share', [accountId, ctx.tenantId])).rowCount) throw bad('取引先を選んでください。');
  const contactId = await primaryContact(q, ctx, accountId, b.primaryContactId);
  if (pipelineId) {
    await assertStageExitCriteria(q, ctx.tenantId, pipelineId, stage, {
      amount: amt, close_date: closeDate, next_step: nextStep, next_step_due_date: nextStepDueDate,
      primary_contact_id: contactId, lost_reason: lostReason, custom: JSON.parse(customJson),
    });
  }
  const id = (await q(
    `insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, next_step, primary_contact_id, lost_reason, management_note, custom, next_step_due_date, pipeline_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::date, $14) returning id`,
    [ctx.tenantId, accountId, ownerId, name, stage, amt, closeDate, nextStep, contactId, lostReason, managementNote, customJson, nextStepDueDate, pipelineId])).rows[0].id;
  await addEvent(q, ctx, id, 'created', '');
  await recordAudit(q, ctx, { action: 'deal.create', objectType: 'deal', objectId: id, detail: { stage } });
  await emitEvent(q, ctx, { type: 'deal.created', aggregateType: 'deal', aggregateId: id, payload: { stage, ownerId } });
  return readDeal(q, ctx, id);
});

/** Every change to a deal: stage moves on the board, edits in the drawer, handing over to someone else. */
/** WP5 internal entry: runs inside the caller's transaction so proposal apply can share validation, events, audit and outbox atomically. */
export async function updateDealInTx(q: Q, ctx: Ctx, id: string, body: unknown) {
  const b = only(body, ['version', 'name', 'stage', 'amount', 'closeDate', 'nextStep', 'nextStepDueDate', 'ownerId', 'primaryContactId', 'lostReason', 'managementNote', 'custom']);
  const cur = await dealForUpdate(q, ctx, id);
  if (b.version !== cur.version) throw new HttpError(409, 'ほかの人が先に更新しました。最新の内容を読み直してください。', 'STALE_DEAL_VERSION');
  // Domain validation first: AccessKit's validateWrite checks allowed fields and scalar types, not enums/ranges.
  const raw: Record<string, unknown> = {};
  if (b.name !== undefined) raw.name = text(b.name, '商談名', 100);
  if (b.stage !== undefined) raw.stage = oneOf(b.stage, STAGES, 'ステージ');
  if (b.amount !== undefined) raw.amount = amount(b.amount);
  if (b.closeDate !== undefined) raw.close_date = day(b.closeDate);
  if (b.nextStep !== undefined) raw.next_step = text(b.nextStep, '次の一手', 500, false);
  // Structured next step due date: host metadata like custom values, not part of AccessKit's static Deal contract.
  const nextDue = b.nextStepDueDate === undefined ? (cur.next_step_due_date ?? null) : optionalDay(b.nextStepDueDate, '次の一手の期限');
  const nextDueChanged = b.nextStepDueDate !== undefined && (nextDue ?? null) !== (cur.next_step_due_date ?? null);
  if (b.ownerId !== undefined) raw.owner_id = uuid(b.ownerId, '担当者');
  if (b.primaryContactId !== undefined) raw.primary_contact_id = b.primaryContactId === null || b.primaryContactId === '' ? '' : uuid(b.primaryContactId, '主な担当者');
  if (b.lostReason !== undefined) raw.lost_reason = text(b.lostReason, '失注理由', 500, false);
  if (b.managementNote !== undefined) raw.management_note = text(b.managementNote, '上長メモ', 1000, false);
  // Custom fields are dynamic keys (not in the static AccessKit catalog): validate them against the tenant's definitions.
  let nextCustomJson = JSON.stringify(cur.custom ?? {});
  let customChanged = false;
  if (b.custom !== undefined) {
    const normalized = normalizeCustomValues(await customFieldDefs(q, ctx.tenantId, 'deal'), b.custom, cur.custom ?? {}, { partial: true });
    nextCustomJson = JSON.stringify(normalized);
    customChanged = nextCustomJson !== JSON.stringify(cur.custom ?? {});
  }
  let checked: Record<string, unknown> = {};
  if (Object.keys(raw).length) checked = validatePatch(ctx, 'Deal', cur, raw);
  else assertAllowed(ctx, 'Deal', 'update', cur);
  const next: Record<string, any> = { ...cur };
  for (const [k, val] of Object.entries(checked)) next[k] = val;
  next.primary_contact_id = next.primary_contact_id === '' ? null : next.primary_contact_id;
  next.next_step_due_date = nextDue;
  const kinds = {
    name: 'name', stage: 'stage', amount: 'amount', close_date: 'close_date', next_step: 'next_step',
    owner_id: 'owner', primary_contact_id: 'contact', lost_reason: 'lost_reason', management_note: 'management_note',
  } as const;
  const curPrimaryNorm = cur.primary_contact_id ? String(cur.primary_contact_id).toLowerCase() : null;
  const nextPrimaryNorm = next.primary_contact_id ? String(next.primary_contact_id).toLowerCase() : null;
  const changed = (Object.keys(kinds) as (keyof typeof kinds)[]).filter((k) => (
    k === 'primary_contact_id' ? nextPrimaryNorm !== curPrimaryNorm : next[k] !== cur[k]
  ));
  if (next.stage === 'lost' && !next.lost_reason) throw bad('失注のときは失注理由を入力してください。');
  if (changed.includes('stage') && cur.pipeline_id) {
    await assertStageExitCriteria(q, ctx.tenantId, String(cur.pipeline_id), String(next.stage), {
      ...next,
      custom: JSON.parse(nextCustomJson),
    });
  }
  if (changed.includes('primary_contact_id')) {
    next.primary_contact_id = await primaryContact(q, ctx, cur.account_id, next.primary_contact_id);
  } else if (changed.includes('stage') && curPrimaryNorm) {
    // Stage changes update stage_since (the contact retention clock); lock the unchanged primary contact
    // FOR KEY SHARE without rejecting invisible, archived, or anonymized contacts.
    await q('select 1 from rock.contact where id = $1 and tenant_id = $2 for key share', [curPrimaryNorm, ctx.tenantId]);
  }
  if (changed.length || customChanged || nextDueChanged) {
    if (changed.includes('owner_id')) await assertAssignable(q, ctx, next.owner_id);
    await q(
      `update rock.deal set name = $2, stage = $3, amount = $4, close_date = $5, next_step = $6, owner_id = $7,
         primary_contact_id = $8, lost_reason = $9, management_note = $10, custom = $11::jsonb, next_step_due_date = $12::date, version = version + 1, touched_at = now(), updated_at = now(),
        stage_since = case when stage <> $3 then now() else stage_since end where id = $1`,
      [id, next.name, next.stage, next.amount, next.close_date, next.next_step, next.owner_id, next.primary_contact_id, next.lost_reason, next.management_note, nextCustomJson, nextDue]);
    for (const k of changed) {
      let before = cur[k] === null || cur[k] === undefined ? '' : String(cur[k]);
      let after = next[k] === null || next[k] === undefined ? '' : String(next[k]);
      if (k === 'primary_contact_id') { before = await contactName(q, ctx, cur[k]); after = await contactName(q, ctx, next[k]); }
      await addEvent(q, ctx, id, kinds[k], '', before, after);
    }
    if (customChanged) await addEvent(q, ctx, id, 'custom', 'カスタム項目を更新', JSON.stringify(cur.custom ?? {}), nextCustomJson);
    if (nextDueChanged) await addEvent(q, ctx, id, 'next_step', '次の一手の期限', cur.next_step_due_date ?? '', nextDue ?? '');
    const allFields = [...changed.map((k) => kinds[k]), ...(customChanged ? ['custom'] : []), ...(nextDueChanged ? ['next_step_due_date'] : [])];
    await recordAudit(q, ctx, { action: 'deal.update', objectType: 'deal', objectId: id, detail: { fields: allFields } });
    if (changed.includes('stage')) await emitEvent(q, ctx, { type: next.stage === 'won' ? 'opportunity.closed_won' : 'deal.stage_changed', aggregateType: 'deal', aggregateId: id, payload: { from: cur.stage, to: next.stage, ownerId: next.owner_id } });
    else await emitEvent(q, ctx, { type: 'deal.updated', aggregateType: 'deal', aggregateId: id, payload: { fields: allFields } });
  }
  return readDeal(q, ctx, id);
}

export const updateDeal = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'deal.update', objectType: 'deal', objectId: id, operation: 'update', existenceCheck: { table: 'deal', id } }, (q) => updateDealInTx(q, ctx, id, body));

export const addNote = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'activity.logged', objectType: 'deal', objectId: id, operation: 'update', existenceCheck: { table: 'deal', id } }, async (q) => {
  const b = only(body, ['kind', 'body']);
  const kind = oneOf(b.kind, NOTE_KINDS, '種類'); const t = text(b.body, 'メモ', 2000);
  const cur = await dealForUpdate(q, ctx, id);
  assertAllowed(ctx, 'Deal', 'update', cur);
  await addEvent(q, ctx, id, kind, t);
  // No version bump: a note never conflicts with an edit. Only customer-facing contact kinds move the stall clock;
  // internal memos (note) still appear in history and touch the record, but do not make a silent deal look active.
  await q(
    `update rock.deal set touched_at = now(),
       last_contact_at = case when $2::text in ('call', 'meeting', 'email') then now() else last_contact_at end
     where id = $1`,
    [id, kind],
  );
  await recordAudit(q, ctx, { action: 'activity.logged', objectType: 'deal', objectId: id, detail: { kind } });
  await emitEvent(q, ctx, { type: 'activity.logged', aggregateType: 'deal', aggregateId: id, payload: { kind } });
  return readDeal(q, ctx, id);
});

// ---- accounts: names are shared by the whole tenant; the deal figures on them are only the caller's visible deals
export const listAccounts = (db: Db, ctx: Ctx, options: { archived?: boolean } = {}) => db.read(async (q) => {
  const archived = options.archived === true;
  return (await q(
  `with ${VISIBLE_DEALS}
   select a.id, a.name, a.industry, a.website, a.phone, a.address, a.description,
     a.account_code, a.corporate_number, a.customer_type, a.account_status, a.billing_address, a.payment_terms,
     a.parent_account_id, a.owner_id, u.name as owner_name, a.version, ${archived ? 'a.archived_at,' : ''}
     ${ownerVisiblePredicate('a.owner_id', '$1', '$2')} as can_edit,
     count(v.id) filter (where v.is_open)::int as open_count, coalesce(sum(v.amount) filter (where v.is_open), 0)::bigint as open_amount,
     count(v.id) filter (where v.is_stalled)::int as stalled_count, coalesce(sum(v.amount) filter (where v.is_stalled), 0)::bigint as stalled_amount,
     max(v.touched_at) as last_touched
   from rock.account a join rock.app_user u on u.id = a.owner_id left join v on v.account_id = a.id
   where a.tenant_id = $1 and a.archived_at is ${archived ? 'not null' : 'null'}
   group by a.id, u.name order by ${archived ? 'a.archived_at desc, a.name' : 'open_amount desc, a.name'}`, P(ctx))).rows;
});

const CUSTOMER_TYPES = ['prospect', 'customer', 'partner', 'vendor', 'other'] as const;
const ACCOUNT_STATUSES = ['active', 'inactive', 'suspended'] as const;
const ACCOUNT_API_TO_DB: Record<string, string> = {
  name: 'name', industry: 'industry', website: 'website', phone: 'phone', address: 'address', description: 'description',
  accountCode: 'account_code', corporateNumber: 'corporate_number', customerType: 'customer_type', accountStatus: 'account_status',
  billingAddress: 'billing_address', paymentTerms: 'payment_terms', ownerId: 'owner_id',
};
const ACCOUNT_LIMITS = {
  industry: 40, website: 300, phone: 40, address: 300, description: 4000,
  account_code: 40, billing_address: 300, payment_terms: 120,
} as const;
const ACCOUNT_LABELS = {
  industry: '業種', website: 'Webサイト', phone: '電話番号', address: '所在地', description: '説明',
  account_code: '顧客コード', billing_address: '請求先住所', payment_terms: '支払条件',
} as const;
const accountText = (k: keyof typeof ACCOUNT_LIMITS, v: unknown) => text(v ?? '', ACCOUNT_LABELS[k], ACCOUNT_LIMITS[k], false);
function mapAccountUniqueError(err: unknown): never {
  const e = err as { code?: string; constraint?: string };
  if (e?.code === '23505') {
    if (e.constraint === 'idx_account_tenant_code_unique') throw new HttpError(409, 'この顧客コードは既に使われています。', 'DUPLICATE_ACCOUNT_CODE');
    if (e.constraint === 'idx_account_tenant_corporate_number_unique') throw new HttpError(409, 'この法人番号は既に登録されています。', 'DUPLICATE_CORPORATE_NUMBER');
  }
  throw err;
}

export const createAccount = (db: Db, ctx: Ctx, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'account.create', objectType: 'account' }, async (q) => {
  const b = only(body, ['name', 'industry', 'website', 'phone', 'address', 'description', 'accountCode', 'corporateNumber', 'customerType', 'accountStatus', 'billingAddress', 'paymentTerms', 'ownerId', 'parentAccountId', 'custom']);
  const allowed = new Set(assertAllowed(ctx, 'Account', 'create'));
  for (const apiKey of Object.keys(ACCOUNT_API_TO_DB)) {
    if (b[apiKey] !== undefined && !allowed.has(ACCOUNT_API_TO_DB[apiKey])) throw new HttpError(422, 'この項目を指定する権限がありません。', 'FIELD_NOT_ALLOWED');
  }
  const ownerId = b.ownerId === undefined ? ctx.userId : uuid(b.ownerId, '担当者');
  const parentAccountId = b.parentAccountId === undefined || b.parentAccountId === null || b.parentAccountId === '' ? null : uuid(b.parentAccountId, '親取引先');
  const corporateNumber = b.corporateNumber === undefined ? '' : validateCorporateNumber(b.corporateNumber);
  const customerType = b.customerType === undefined || b.customerType === '' ? 'prospect' : oneOf(b.customerType, CUSTOMER_TYPES, '顧客区分');
  const accountStatus = b.accountStatus === undefined || b.accountStatus === '' ? 'active' : oneOf(b.accountStatus, ACCOUNT_STATUSES, '取引ステータス');
  await assertAssignable(q, ctx, ownerId);
  await validateParentAccount(q, ctx.tenantId, null, parentAccountId);
  const customJson = JSON.stringify(normalizeCustomValues(await customFieldDefs(q, ctx.tenantId, 'account'), b.custom ?? {}, {}, { partial: false }));
  let row: Record<string, any>;
  try {
    row = (await q(
      `insert into rock.account (tenant_id, owner_id, parent_account_id, name, industry, website, phone, address, description, account_code, corporate_number, customer_type, account_status, billing_address, payment_terms, custom)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)
       returning id, name, industry, website, phone, address, description, account_code, corporate_number, customer_type, account_status, billing_address, payment_terms, parent_account_id, owner_id, custom, version, created_at`,
      [
        ctx.tenantId, ownerId, parentAccountId,
        text(b.name, '取引先名', 100), accountText('industry', b.industry), accountText('website', b.website),
        accountText('phone', b.phone), accountText('address', b.address), accountText('description', b.description),
        accountText('account_code', b.accountCode), corporateNumber, customerType, accountStatus,
        accountText('billing_address', b.billingAddress), accountText('payment_terms', b.paymentTerms),
        customJson,
      ])).rows[0];
  } catch (err) {
    mapAccountUniqueError(err);
  }
  await recordAudit(q, ctx, { action: 'account.create', objectType: 'account', objectId: row.id });
  await emitEvent(q, ctx, { type: 'account.created', aggregateType: 'account', aggregateId: row.id, payload: { name: row.name } });
  return row;
});

export const updateAccount = (db: Db, ctx: Ctx, id: string, body: unknown) => writeWithDeniedAudit(db, ctx, { action: 'account.update', objectType: 'account', objectId: id, operation: 'update', existenceCheck: { table: 'account', id } }, async (q) => {
  const b = only(body, ['version', 'name', 'industry', 'website', 'phone', 'address', 'description', 'accountCode', 'corporateNumber', 'customerType', 'accountStatus', 'billingAddress', 'paymentTerms', 'ownerId', 'parentAccountId', 'custom']);
  if (!UUID.test(id)) throw new HttpError(404, '取引先が見つかりません。');
  // Acquire hierarchy advisory lock BEFORE row lock whenever parentAccountId is changing to keep lock order deadlock-free.
  if (b.parentAccountId !== undefined) await lockAccountHierarchy(q, ctx.tenantId);
  const cur = (await q(`select *, ${ownerVisiblePredicate('owner_id', '$1', '$2')} as can_edit from rock.account where id = $3 and tenant_id = $1 and archived_at is null for update`, P(ctx, id))).rows[0];
  if (!cur) throw new HttpError(404, '取引先が見つかりません。');
  if (!cur.can_edit) throw new HttpError(403, 'この取引先は、担当者とその上長だけが編集できます。');
  if (b.version !== cur.version) throw new HttpError(409, '古い版です。ほかの人が先に更新しました。最新の内容を読み直してください。');
  const raw: Record<string, unknown> = {};
  if (b.name !== undefined) raw.name = text(b.name, '取引先名', 100);
  if (b.industry !== undefined) raw.industry = accountText('industry', b.industry);
  if (b.website !== undefined) raw.website = accountText('website', b.website);
  if (b.phone !== undefined) raw.phone = accountText('phone', b.phone);
  if (b.address !== undefined) raw.address = accountText('address', b.address);
  if (b.description !== undefined) raw.description = accountText('description', b.description);
  if (b.accountCode !== undefined) raw.account_code = accountText('account_code', b.accountCode);
  if (b.corporateNumber !== undefined) raw.corporate_number = validateCorporateNumber(b.corporateNumber);
  if (b.customerType !== undefined) raw.customer_type = oneOf(b.customerType, CUSTOMER_TYPES, '顧客区分');
  if (b.accountStatus !== undefined) raw.account_status = oneOf(b.accountStatus, ACCOUNT_STATUSES, '取引ステータス');
  if (b.billingAddress !== undefined) raw.billing_address = accountText('billing_address', b.billingAddress);
  if (b.paymentTerms !== undefined) raw.payment_terms = accountText('payment_terms', b.paymentTerms);
  if (b.ownerId !== undefined) raw.owner_id = uuid(b.ownerId, '担当者');
  const parentChanged = b.parentAccountId !== undefined;
  const nextParentId = !parentChanged ? (cur.parent_account_id ?? null) : (b.parentAccountId === null || b.parentAccountId === '' ? null : uuid(b.parentAccountId, '親取引先'));
  if (parentChanged) await validateParentAccount(q, ctx.tenantId, id, nextParentId);
  let nextCustomJson = JSON.stringify(cur.custom ?? {});
  let customChanged = false;
  if (b.custom !== undefined) {
    const normalized = normalizeCustomValues(await customFieldDefs(q, ctx.tenantId, 'account'), b.custom, cur.custom ?? {}, { partial: true });
    nextCustomJson = JSON.stringify(normalized);
    customChanged = nextCustomJson !== JSON.stringify(cur.custom ?? {});
  }
  let checked: Record<string, unknown> = {};
  if (Object.keys(raw).length) checked = validatePatch(ctx, 'Account', cur, raw);
  else assertAllowed(ctx, 'Account', 'update', cur);
  const next: Record<string, any> = { ...cur };
  for (const [k, val] of Object.entries(checked)) next[k] = val;
  if (next.owner_id !== cur.owner_id) await assertAssignable(q, ctx, next.owner_id);
  const changed = [...Object.keys(checked).filter((k) => next[k] !== cur[k]), ...(customChanged ? ['custom'] : []), ...(parentChanged && nextParentId !== cur.parent_account_id ? ['parent_account_id'] : [])];
  let row: Record<string, any> | undefined;
  try {
    row = (await q(
      `update rock.account set name = $2, industry = $3, website = $4, phone = $5, address = $6, description = $7,
         account_code = $8, corporate_number = $9, customer_type = $10, account_status = $11, billing_address = $12, payment_terms = $13,
         owner_id = $14, parent_account_id = $15, custom = $16::jsonb, version = version + 1, updated_at = now()
        where id = $1 returning id, name, industry, website, phone, address, description, account_code, corporate_number, customer_type, account_status, billing_address, payment_terms, parent_account_id, owner_id, custom, version, updated_at`,
      [
        id, next.name, next.industry, next.website, next.phone, next.address, next.description,
        next.account_code, next.corporate_number, next.customer_type, next.account_status, next.billing_address, next.payment_terms,
        next.owner_id, nextParentId, nextCustomJson,
      ])).rowCount
      ? (await q('select id, name, industry, website, phone, address, description, account_code, corporate_number, customer_type, account_status, billing_address, payment_terms, parent_account_id, owner_id, custom, version, updated_at from rock.account where id = $1', [id])).rows[0]
      : undefined;
  } catch (err) {
    mapAccountUniqueError(err);
  }
  await recordAudit(q, ctx, { action: 'account.update', objectType: 'account', objectId: id, detail: { fields: changed } });
  await emitEvent(q, ctx, { type: 'account.updated', aggregateType: 'account', aggregateId: id, payload: { fields: changed } });
  return row;
});

// ---- the overview: what a manager needs before the weekly review, without asking anyone
export const overview = (db: Db, ctx: Ctx) => db.read(async (q) => {
  const kpi = (await q(
    `with ${VISIBLE_DEALS} select
       count(*) filter (where is_open)::int as open_count, coalesce(sum(amount) filter (where is_open), 0)::bigint as open_amount,
       count(*) filter (where is_stalled)::int as stalled_count, coalesce(sum(amount) filter (where is_stalled), 0)::bigint as stalled_amount,
       count(*) filter (where is_overdue)::int as overdue_count, coalesce(sum(amount) filter (where is_overdue), 0)::bigint as overdue_amount,
       count(*) filter (where is_open and date_trunc('month', close_date) = date_trunc('month', current_date))::int as closing_count,
       coalesce(sum(amount) filter (where is_open and date_trunc('month', close_date) = date_trunc('month', current_date)), 0)::bigint as closing_amount,
       count(*) filter (where stage = 'won' and stage_since >= date_trunc('month', now()))::int as won_count,
       coalesce(sum(amount) filter (where stage = 'won' and stage_since >= date_trunc('month', now())), 0)::bigint as won_amount
     from v`, P(ctx))).rows[0];
  const stages = (await q(
    `with ${VISIBLE_DEALS} select stage, count(*)::int as count, sum(amount)::bigint as amount,
       count(*) filter (where is_stalled)::int as stalled_count, coalesce(sum(amount) filter (where is_stalled), 0)::bigint as stalled_amount
     from v where is_open group by stage`, P(ctx))).rows;
  const members = (await q(
    `with ${VISIBLE_DEALS} select owner_id, owner_name, stage, count(*)::int as count, sum(amount)::bigint as amount,
       count(*) filter (where is_stalled)::int as stalled_count, max(touched_at) as last_touched
     from v where is_open group by owner_id, owner_name, stage`, P(ctx))).rows;
  const attention = (await q(
    `with ${VISIBLE_DEALS} select ${DEAL_COLS} from v where is_stalled or is_overdue or is_next_step_overdue
      order by is_stalled desc, quiet_days desc, amount desc, id limit 50`, P(ctx))).rows.map((r) => readDealDto(ctx, r));
  const allowedKinds = readableDealEventKinds(ctx);
  const moveKinds = ['stage', 'amount', 'close_date', 'created'].filter((k) => allowedKinds.includes(k));
  const moves = moveKinds.length === 0 ? [] : (await q(
    `with ${VISIBLE_DEALS} select e.id, e.kind, e.old_value, e.new_value, e.created_at, v.id as deal_id, v.name, v.account_name, v.owner_name, v.amount
      from rock.deal_event e join v on v.id = e.deal_id
      where e.tenant_id = $1 and e.created_at > now() - interval '7 days' and e.kind = any($3::text[])
      order by e.created_at desc, e.id desc limit 30`, P(ctx, moveKinds))).rows;
  return { kpi, stages, members, attention, moves };
});
