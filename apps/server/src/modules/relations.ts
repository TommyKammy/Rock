// Phase B2: Deal Contact Roles (Buying Committee) and Account Hierarchy (parent/children/rollup).
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, READABLE_DEAL_PREDICATE, VISIBLE_DEALS, WRITABLE_DEAL_PREDICATE, dealForUpdate, ownerVisiblePredicate } from '../access.ts';
import { emitEvent, recordAudit, writeWithDeniedAudit } from '../audit.ts';
import { assertAllowed, check } from '../authz.ts';
import { readJson, readOptionalJson, requireId } from '../http.ts';
import { withLockConflictDb } from '../lock-conflict.ts';
import { bool, oneOf, only, text, uuid } from '../validation.ts';

export const CONTACT_ROLES = ['decision_maker', 'champion', 'influencer', 'evaluator', 'procurement', 'other'] as const;
const DEAL_NOT_FOUND = '商談が見つかりません。';
const CONTACT_NOT_FOUND = '担当者が見つかりません。';
const ACCOUNT_NOT_FOUND = '取引先が見つかりません。';
const STALE_CONTACT_ROLES_MSG = 'ほかの人が先に関係者を更新しました。最新の一覧を読み直してからもう一度お試しください。';
const CONTACT_ROLE_EXISTS_MSG = 'この担当者はすでに登録されています。';
const VISIBLE_CONTACT = `c.tenant_id = $1 and c.archived_at is null and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')}`;

function assertContactRolesToken(deal: Record<string, any>, expectedToken: string): void {
  if (String(deal.contact_roles_token).toLowerCase() !== expectedToken) {
    throw new HttpError(409, STALE_CONTACT_ROLES_MSG, 'STALE_CONTACT_ROLES');
  }
}

async function rotateContactRolesToken(q: Q, tenantId: string, dealId: string): Promise<string> {
  const row = (await q(
    'update rock.deal set contact_roles_token = gen_random_uuid() where id = $1 and tenant_id = $2 returning contact_roles_token',
    [dealId, tenantId],
  )).rows[0];
  return String(row.contact_roles_token).toLowerCase();
}

function contactRoleDto(r: Record<string, any>, contactReadFields?: Set<string>) {
  const canRead = (f: string) => !contactReadFields || contactReadFields.has(f);
  return {
    id: r.id,
    dealId: r.deal_id,
    contactId: r.contact_id,
    contactName: r.contact_name,
    ...(canRead('title') ? { contactTitle: r.contact_title ?? '' } : {}),
    ...(canRead('department') ? { contactDepartment: r.contact_department ?? '' } : {}),
    ...(canRead('email') ? { contactEmail: r.contact_email ?? '' } : {}),
    role: r.role,
    isPrimary: Boolean(r.is_primary),
    note: r.note ?? '',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const MAX_HIERARCHY_DEPTH = 20;

/** Acquires the tenant-scoped hierarchy advisory lock. Must be called BEFORE locking account rows to avoid deadlocks. */
export async function lockAccountHierarchy(q: Q, tenantId: string): Promise<void> {
  await q("select pg_advisory_xact_lock(hashtext('rock.account_hierarchy'), hashtext($1))", [tenantId]);
}

/** Validates parent_account_id belongs to same tenant, is active, within depth limit (incl. moved subtree), and introduces no hierarchy cycle. */
export async function validateParentAccount(q: Q, tenantId: string, accountId: string | null, parentAccountId: string | null): Promise<void> {
  if (!parentAccountId) return;
  if (accountId && parentAccountId === accountId) {
    throw new HttpError(422, '自社を親取引先に設定できません。', 'ACCOUNT_HIERARCHY_CYCLE');
  }
  await lockAccountHierarchy(q, tenantId);
  const parent = (await q(
    'select id from rock.account where id = $1 and tenant_id = $2 and archived_at is null for key share',
    [parentAccountId, tenantId],
  )).rows[0];
  if (!parent) {
    throw new HttpError(422, '指定された親取引先が見つかりません。', 'VALIDATION_ERROR');
  }
  await assertHierarchyShape(q, tenantId, accountId, parentAccountId);
}

/** Rejects a parent link that closes a cycle or exceeds the depth limit (incl. the account's subtree). Caller must hold lockAccountHierarchy. */
export async function assertHierarchyShape(q: Q, tenantId: string, accountId: string | null, parentAccountId: string): Promise<void> {
  // Walk upward from parentAccountId tracking visited ids and computing ancestor depth.
  const ancestors = (await q(
    `with recursive anc as (
       select id, parent_account_id, 1 as depth, array[id] as path
         from rock.account
        where id = $1 and tenant_id = $2
       union all
       select a.id, a.parent_account_id, anc.depth + 1, anc.path || a.id
         from rock.account a
         join anc on a.id = anc.parent_account_id
        where a.tenant_id = $2 and anc.depth <= $3 and not (a.id = any(anc.path))
     )
     select max(depth)::int as max_depth,
            coalesce(bool_or(id = $4::uuid), false) as has_cycle
       from anc`,
    [parentAccountId, tenantId, MAX_HIERARCHY_DEPTH, accountId ?? '00000000-0000-0000-0000-000000000000'],
  )).rows[0];
  if (ancestors?.has_cycle) {
    throw new HttpError(422, '取引先の親子関係が循環するため設定できません。', 'ACCOUNT_HIERARCHY_CYCLE');
  }
  // Include the moved node's own subtree height so moving a branch never exceeds MAX_HIERARCHY_DEPTH.
  let subtreeHeight = 1;
  if (accountId) {
    const desc = (await q(
      `with recursive sub as (
         select id, 1 as depth, array[id] as path
           from rock.account
          where id = $1 and tenant_id = $2
         union all
         select a.id, sub.depth + 1, sub.path || a.id
           from rock.account a
           join sub on a.parent_account_id = sub.id
          where a.tenant_id = $2 and sub.depth <= $3 and not (a.id = any(sub.path))
       )
       select coalesce(max(depth), 1)::int as height from sub`,
      [accountId, tenantId, MAX_HIERARCHY_DEPTH],
    )).rows[0];
    subtreeHeight = Number(desc?.height ?? 1);
  }
  if (Number(ancestors?.max_depth ?? 0) + subtreeHeight > MAX_HIERARCHY_DEPTH) {
    throw new HttpError(422, `取引先の階層は最大 ${MAX_HIERARCHY_DEPTH} 段までです。`, 'ACCOUNT_HIERARCHY_TOO_DEEP');
  }
}

async function assertDealReadable(q: Q, ctx: Ctx, dealId: string): Promise<void> {
  const r = await q(`with ${VISIBLE_DEALS} select id from v where id = $3`, [ctx.tenantId, ctx.userId, dealId]);
  if (!r.rows[0]) throw new HttpError(404, DEAL_NOT_FOUND);
}

async function assertContactVisible(q: Q, ctx: Ctx, contactId: string, lock = false): Promise<{ id: string; name: string; anonymized: boolean }> {
  const r = await q(`select c.id, c.name, c.anonymized_at from rock.contact c where c.id = $3 and ${VISIBLE_CONTACT}${lock ? ' for key share of c' : ''}`, [ctx.tenantId, ctx.userId, contactId]);
  if (!r.rows[0]) throw new HttpError(404, CONTACT_NOT_FOUND);
  return { id: String(r.rows[0].id), name: String(r.rows[0].name), anonymized: r.rows[0].anonymized_at !== null && r.rows[0].anonymized_at !== undefined };
}

export function mountRelations(app: Hono<AppEnv>, db: Db): void {
  // Deal Buying Committee (Contact Roles)
  app.get('/deals/:id/contacts', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const payload = await db.read(async (q) => {
      assertAllowed(ctx, 'Deal', 'read');
      const contactReadFields = new Set(assertAllowed(ctx, 'Contact', 'read'));
      const deal = (await q(
        `select d.id, d.tenant_id, d.account_id, d.owner_id, d.stage, d.amount, d.pipeline_id, d.version, d.contact_roles_token,
                (${WRITABLE_DEAL_PREDICATE}) as can_write
           from rock.deal d
          where d.id = $3 and d.tenant_id = $1 and d.archived_at is null and ${READABLE_DEAL_PREDICATE}`,
        [ctx.tenantId, ctx.userId, dealId],
      )).rows[0];
      if (!deal) throw new HttpError(404, DEAL_NOT_FOUND);
      const canEdit = Boolean(deal.can_write && check(ctx, 'Deal', 'update', deal).allow);
      const records = (await q(
        `select r.id, r.deal_id, r.contact_id, c.name as contact_name, c.title as contact_title,
                c.department as contact_department, c.email as contact_email,
                r.role, r.is_primary, r.note, r.created_at, r.updated_at
           from rock.deal_contact_role r
           join rock.contact c on c.id = r.contact_id and c.tenant_id = r.tenant_id
          where r.tenant_id = $1
            and r.deal_id = $3
            and c.archived_at is null
            and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')}
          order by r.is_primary desc, c.name asc, r.id asc`,
        [ctx.tenantId, ctx.userId, dealId],
      )).rows;
      return {
        items: records.map((row) => contactRoleDto(row, contactReadFields)),
        ...(canEdit ? { contactRolesToken: String(deal.contact_roles_token).toLowerCase() } : {}),
      };
    });
    return c.json(payload);
  });

  app.post('/deals/:id/contacts', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const rawBody = await readJson(c);
    const saved = await writeWithDeniedAudit(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), ctx, { action: 'deal_contact_role.upsert', objectType: 'deal', objectId: dealId, operation: 'update' }, async (q) => {
      // 1. Deal visibility and update permission
      const cur = await dealForUpdate(q, ctx, dealId);
      assertAllowed(ctx, 'Deal', 'update', cur);
      // 2. Input shape, field format, and required token validation
      const b = only(rawBody, ['contactId', 'role', 'isPrimary', 'note', 'contactRolesToken']);
      const contactRolesToken = uuid(b.contactRolesToken, '関係者の確認トークン');
      const contactId = uuid(b.contactId, '担当者');
      const role = oneOf(b.role, CONTACT_ROLES, '役割');
      const isPrimary = b.isPrimary === undefined ? false : bool(b.isPrimary, '主担当');
      const note = text(b.note ?? '', 'メモ', 500, false);
      // 3. Contact visibility (incl. archived check) with FOR KEY SHARE lock
      const contact = await assertContactVisible(q, ctx, contactId, true);
      // 4. Concurrency token comparison after locking deal
      assertContactRolesToken(cur, contactRolesToken);
      // 5. Reject anonymized contact for new role registration
      if (contact.anonymized) throw new HttpError(422, '匿名化済みの担当者は変更・関連付けできません。新しく担当者を登録してください。', 'CONTACT_ANONYMIZED');
      // 6. Reject duplicate registration (POST is insert-only)
      const duplicate = await q(
        'select id from rock.deal_contact_role where tenant_id = $1 and deal_id = $2 and contact_id = $3 for update',
        [ctx.tenantId, dealId, contactId],
      );
      if (duplicate.rows[0]) throw new HttpError(409, CONTACT_ROLE_EXISTS_MSG, 'CONTACT_ROLE_EXISTS');

      if (isPrimary) {
        await q('update rock.deal_contact_role set is_primary = false, updated_at = now() where tenant_id = $1 and deal_id = $2 and is_primary = true', [ctx.tenantId, dealId]);
      }
      const inserted = (await q(
        `insert into rock.deal_contact_role (tenant_id, deal_id, contact_id, role, is_primary, note)
         values ($1, $2, $3, $4, $5, $6)
         returning id, deal_id, contact_id, role, is_primary, note, created_at, updated_at`,
        [ctx.tenantId, dealId, contactId, role, isPrimary, note],
      )).rows[0];
      const nextToken = await rotateContactRolesToken(q, ctx.tenantId, dealId);
      // Do not persist contact PII name in deal_event.body so timeline visibility matches contact visibility.
      await q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, new_value)
         values ($1, $2, $3, 'contact', $4, $5)`,
        [ctx.tenantId, dealId, ctx.userId, `関係者を登録 (${role})`, role],
      );
      await recordAudit(q, ctx, { action: 'deal_contact_role.upsert', objectType: 'deal', objectId: dealId, detail: { contactId, role, isPrimary } });
      await emitEvent(q, ctx, { type: 'deal.updated', aggregateType: 'deal', aggregateId: dealId, payload: { fields: ['contact_roles'] } });
      const joined = (await q(
        `select r.id, r.deal_id, r.contact_id, c.name as contact_name, c.title as contact_title,
                c.department as contact_department, c.email as contact_email,
                r.role, r.is_primary, r.note, r.created_at, r.updated_at
           from rock.deal_contact_role r
           join rock.contact c on c.id = r.contact_id and c.tenant_id = r.tenant_id
          where r.id = $1 and r.tenant_id = $2`,
        [inserted.id, ctx.tenantId],
      )).rows[0];
      const contactDecision = check(ctx, 'Contact', 'read');
      const contactReadFields = new Set(contactDecision.allow ? contactDecision.fields : []);
      return { ...contactRoleDto(joined, contactReadFields), contactRolesToken: nextToken };
    });
    return c.json(saved, 201);
  });

  app.patch('/deals/:id/contacts/:contactId', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const contactId = requireId(c.req.param('contactId'), CONTACT_NOT_FOUND);
    const rawBody = await readJson(c);
    const saved = await writeWithDeniedAudit(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), ctx, { action: 'deal_contact_role.update', objectType: 'deal', objectId: dealId, operation: 'update' }, async (q) => {
      // 1. Deal visibility and update permission
      const cur = await dealForUpdate(q, ctx, dealId);
      assertAllowed(ctx, 'Deal', 'update', cur);
      // 2. Input shape, field format, and required token validation
      const b = only(rawBody, ['role', 'isPrimary', 'note', 'contactRolesToken']);
      const contactRolesToken = uuid(b.contactRolesToken, '関係者の確認トークン');
      const requestedRole = b.role === undefined ? undefined : oneOf(b.role, CONTACT_ROLES, '役割');
      const requestedPrimary = b.isPrimary === undefined ? undefined : bool(b.isPrimary, '主担当');
      const requestedNote = b.note === undefined ? undefined : text(b.note ?? '', 'メモ', 500, false);
      // 3. Contact visibility (incl. archived check) with FOR KEY SHARE lock
      const contact = await assertContactVisible(q, ctx, contactId, true);
      // 4. Concurrency token comparison after locking deal
      assertContactRolesToken(cur, contactRolesToken);
      // 5. Reject anonymized contact for role update
      if (contact.anonymized) throw new HttpError(422, '匿名化済みの担当者は変更・関連付けできません。新しく担当者を登録してください。', 'CONTACT_ANONYMIZED');
      // 7. Existing row lookup
      const existing = (await q(
        'select id, role, is_primary, note from rock.deal_contact_role where tenant_id = $1 and deal_id = $2 and contact_id = $3 for update',
        [ctx.tenantId, dealId, contactId],
      )).rows[0];
      if (!existing) throw new HttpError(404, CONTACT_NOT_FOUND);

      const nextRole = requestedRole === undefined ? existing.role : requestedRole;
      const nextPrimary = requestedPrimary === undefined ? Boolean(existing.is_primary) : requestedPrimary;
      const nextNote = requestedNote === undefined ? existing.note : requestedNote;
      if (nextPrimary) {
        await q('update rock.deal_contact_role set is_primary = false, updated_at = now() where tenant_id = $1 and deal_id = $2 and contact_id <> $3 and is_primary = true', [ctx.tenantId, dealId, contactId]);
      }
      await q(
        'update rock.deal_contact_role set role = $2, is_primary = $3, note = $4, updated_at = now() where id = $1 and tenant_id = $5',
        [existing.id, nextRole, nextPrimary, nextNote, ctx.tenantId],
      );
      const nextToken = await rotateContactRolesToken(q, ctx.tenantId, dealId);
      await recordAudit(q, ctx, { action: 'deal_contact_role.update', objectType: 'deal', objectId: dealId, detail: { contactId, role: nextRole, isPrimary: nextPrimary } });
      await emitEvent(q, ctx, { type: 'deal.updated', aggregateType: 'deal', aggregateId: dealId, payload: { fields: ['contact_roles'] } });
      const joined = (await q(
        `select r.id, r.deal_id, r.contact_id, c.name as contact_name, c.title as contact_title,
                c.department as contact_department, c.email as contact_email,
                r.role, r.is_primary, r.note, r.created_at, r.updated_at
           from rock.deal_contact_role r
           join rock.contact c on c.id = r.contact_id and c.tenant_id = r.tenant_id
          where r.id = $1 and r.tenant_id = $2`,
        [existing.id, ctx.tenantId],
      )).rows[0];
      const contactDecision = check(ctx, 'Contact', 'read');
      const contactReadFields = new Set(contactDecision.allow ? contactDecision.fields : []);
      return { ...contactRoleDto(joined, contactReadFields), contactRolesToken: nextToken };
    });
    return c.json(saved);
  });

  app.delete('/deals/:id/contacts/:contactId', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const contactId = requireId(c.req.param('contactId'), CONTACT_NOT_FOUND);
    const rawBody = await readOptionalJson(c);
    const out = await writeWithDeniedAudit(withLockConflictDb(db, `${c.req.method} ${c.req.path}`), ctx, { action: 'deal_contact_role.delete', objectType: 'deal', objectId: dealId, operation: 'update' }, async (q) => {
      // 1. Deal visibility and update permission
      const cur = await dealForUpdate(q, ctx, dealId);
      assertAllowed(ctx, 'Deal', 'update', cur);
      // 2. Input shape and required token validation (empty body also fails with 422)
      const b = only(rawBody, ['contactRolesToken']);
      const contactRolesToken = uuid(b.contactRolesToken, '関係者の確認トークン');
      // 3. Contact visibility (incl. archived check)
      await assertContactVisible(q, ctx, contactId);
      // 4. Concurrency token comparison after locking deal
      assertContactRolesToken(cur, contactRolesToken);
      // 7. Delete existing row
      const del = await q(
        'delete from rock.deal_contact_role where tenant_id = $1 and deal_id = $2 and contact_id = $3 returning id',
        [ctx.tenantId, dealId, contactId],
      );
      if (!del.rowCount) throw new HttpError(404, CONTACT_NOT_FOUND);
      const nextToken = await rotateContactRolesToken(q, ctx.tenantId, dealId);
      await recordAudit(q, ctx, { action: 'deal_contact_role.delete', objectType: 'deal', objectId: dealId, detail: { contactId } });
      await emitEvent(q, ctx, { type: 'deal.updated', aggregateType: 'deal', aggregateId: dealId, payload: { fields: ['contact_roles'] } });
      return { ok: true, contactRolesToken: nextToken };
    });
    return c.json(out);
  });

  // Account Hierarchy (parent, direct children, and visible-deal rollup with amount redaction)
  app.get('/accounts/:id/hierarchy', async (c) => {
    const ctx = c.var.ctx;
    const accountId = requireId(c.req.param('id'), ACCOUNT_NOT_FOUND);
    const dealDecision = check(ctx, 'Deal', 'read');
    const canReadAmount = Boolean(dealDecision.allow && dealDecision.fields.includes('amount'));

    const data = await db.read(async (q) => {
      assertAllowed(ctx, 'Account', 'read');
      const acc = (await q(
        'select id, name, industry, parent_account_id from rock.account where id = $1 and tenant_id = $2 and archived_at is null',
        [accountId, ctx.tenantId],
      )).rows[0];
      if (!acc) throw new HttpError(404, ACCOUNT_NOT_FOUND);

      const parent = acc.parent_account_id
        ? (await q(
          'select id, name, industry from rock.account where id = $1 and tenant_id = $2 and archived_at is null',
          [acc.parent_account_id, ctx.tenantId],
        )).rows[0] ?? null
        : null;

      const children = (await q(
        'select id, name, industry from rock.account where tenant_id = $1 and parent_account_id = $2 and archived_at is null order by name asc, id asc',
        [ctx.tenantId, accountId],
      )).rows.map((r) => ({ id: r.id, name: r.name, industry: r.industry ?? '' }));

      // Bounded recursive descendant rollup over caller-visible deals only.
      const agg = (await q(
        `with recursive tree as (
           select id, 0 as depth from rock.account where id = $3 and tenant_id = $1 and archived_at is null
           union all
           select a.id, t.depth + 1
             from rock.account a
             join tree t on a.parent_account_id = t.id
            where a.tenant_id = $1 and a.archived_at is null and t.depth < 20
         ), ${VISIBLE_DEALS}
         select
           (select count(*)::int from tree where depth > 0) as descendant_count,
           count(v.id) filter (where v.is_open)::int as open_count,
           coalesce(sum(v.amount) filter (where v.is_open), 0)::bigint as open_amount,
           count(v.id) filter (where v.stage = 'won')::int as won_count,
           coalesce(sum(v.amount) filter (where v.stage = 'won'), 0)::bigint as won_amount
         from tree
         left join v on v.account_id = tree.id`,
        [ctx.tenantId, ctx.userId, accountId],
      )).rows[0];

      return {
        account: { id: acc.id, name: acc.name, industry: acc.industry ?? '', parentAccountId: acc.parent_account_id ?? null },
        parent: parent ? { id: parent.id, name: parent.name, industry: parent.industry ?? '' } : null,
        children,
        rollup: {
          descendantCount: Number(agg.descendant_count ?? 0),
          openCount: Number(agg.open_count ?? 0),
          openAmount: canReadAmount ? Number(agg.open_amount ?? 0) : null,
          wonCount: Number(agg.won_count ?? 0),
          wonAmount: canReadAmount ? Number(agg.won_amount ?? 0) : null,
        },
      };
    });
    return c.json(data);
  });
}
