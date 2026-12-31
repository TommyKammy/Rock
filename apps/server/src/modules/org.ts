import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, assertAdmin, visibleUserIds } from '../access.ts';
import { emitEvent, recordAudit, recordDenied } from '../audit.ts';
import { readJson, requireId } from '../http.ts';
import { bool, email, only, text, uuid } from '../validation.ts';

// Phase 1: administrator user lifecycle and transactional ownership handover.
// These routes are admin-only; denials are audited in a separate transaction like the other admin endpoints.
const USER_NOT_FOUND = '利用者が見つかりません。';
const RESOURCES = ['deals', 'accounts', 'contacts', 'leads', 'tasks'] as const;
type HandoverResource = (typeof RESOURCES)[number];
const USER_SELECT = `select u.id, u.name, u.email, u.title, u.active, u.role_id, r.name as role, r.is_admin,
    u.sort, u.created_at
  from rock.app_user u join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id`;

async function denyNonAdmin(db: Db, ctx: Ctx, action: string, objectId = ''): Promise<void> {
  if (ctx.isAdmin) return;
  await recordDenied(db, ctx, action, 'org', objectId, { reason: 'NOT_ADMIN' });
  const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
  err.denialAudited = true;
  throw err;
}

function roleDto(row: any) {
  return {
    id: row.id, name: row.name, parent_id: row.parent_id ?? null, is_admin: Boolean(row.is_admin),
    sort: Number(row.sort), user_count: Number(row.user_count),
  };
}

function orgUserDto(row: any) {
  return {
    id: row.id, name: row.name, email: row.email ?? null, title: row.title ?? '',
    active: Boolean(row.active), role_id: row.role_id, role: row.role, is_admin: Boolean(row.is_admin),
    sort: Number(row.sort), created_at: row.created_at,
  };
}

async function readOrgUser(q: Q, ctx: Ctx, id: string) {
  const row = (await q(`${USER_SELECT} where u.id = $1 and u.tenant_id = $2`, [id, ctx.tenantId])).rows[0];
  if (!row) throw new HttpError(404, USER_NOT_FOUND);
  return orgUserDto(row);
}

async function validateRole(q: Q, ctx: Ctx, roleId: string) {
  const role = (await q('select id, name, is_admin from rock.sales_role where id = $1 and tenant_id = $2', [roleId, ctx.tenantId])).rows[0];
  if (!role) throw new HttpError(422, 'そのロールは使用できません。');
  return role as { id: string; name: string; is_admin: boolean };
}

function parseResources(v: unknown): HandoverResource[] {
  if (v === undefined || v === null) return [...RESOURCES];
  if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== 'string' || !(RESOURCES as readonly string[]).includes(x))) {
    throw new HttpError(422, '移管する対象は deals / accounts / contacts / leads / tasks から指定してください。');
  }
  return [...new Set(v)] as HandoverResource[];
}

async function assertTaskLinksVisible(q: Q, ctx: Ctx, from: string, to: string, resources: HandoverResource[], includeClosed: boolean, movedTasks?: Record<string, any>[]) {
  const tasks = movedTasks ?? (await q("select id, deal_id, contact_id, lead_id, account_id from rock.task where tenant_id = $1 and assignee_id = $2 and status = 'open' and archived_at is null", [ctx.tenantId, from])).rows;
  if (!tasks.length) return;
  const visible = await visibleUserIds(q, ctx.tenantId, to);
  const bad = () => new HttpError(422, '移管先が参照できないレコードに紐づく未完了タスクがあります。関連する商談・担当者・リードも一緒に移管するか、タスクの割当を外してください。');
  for (const t of tasks) {
    for (const [table, id, resource] of [['deal', t.deal_id, 'deals'], ['contact', t.contact_id, 'contacts'], ['lead', t.lead_id, 'leads']] as const) {
      if (!id) continue;
      const extra = table === 'deal' ? 'stage' : "'x' as stage";
      const row = (await q(`select owner_id, archived_at, ${extra} from rock.${table} where id = $1 and tenant_id = $2`, [id, ctx.tenantId])).rows[0];
      let ok = false;
      if (row && !row.archived_at) {
        if (visible.has(String(row.owner_id))) ok = true;
        else if (resources.includes(resource) && row.owner_id === from) ok = table !== 'deal' || includeClosed || ['contact', 'discovery', 'proposal', 'negotiation'].includes(row.stage);
      }
      if (!ok) throw bad();
    }
    if (t.account_id) {
      const acc = (await q('select archived_at from rock.account where id = $1 and tenant_id = $2', [t.account_id, ctx.tenantId])).rows[0];
      if (!acc || acc.archived_at) throw bad();
    }
  }
}

async function countHandover(q: Q, ctx: Ctx, from: string, to: string, resources: HandoverResource[], includeClosed: boolean) {
  const counts: Record<HandoverResource, number> = { deals: 0, accounts: 0, contacts: 0, leads: 0, tasks: 0 };
  if (resources.includes('deals')) counts.deals = (await q(`select count(*)::int as n from rock.deal where tenant_id = $1 and owner_id = $2 and archived_at is null${includeClosed ? '' : " and stage in ('contact', 'discovery', 'proposal', 'negotiation')"}`, [ctx.tenantId, from])).rows[0].n;
  if (resources.includes('accounts')) counts.accounts = (await q('select count(*)::int as n from rock.account where tenant_id = $1 and owner_id = $2 and archived_at is null', [ctx.tenantId, from])).rows[0].n;
  if (resources.includes('contacts')) counts.contacts = (await q('select count(*)::int as n from rock.contact where tenant_id = $1 and owner_id = $2 and archived_at is null', [ctx.tenantId, from])).rows[0].n;
  if (resources.includes('leads')) counts.leads = (await q('select count(*)::int as n from rock.lead where tenant_id = $1 and owner_id = $2 and archived_at is null', [ctx.tenantId, from])).rows[0].n;
  if (resources.includes('tasks')) counts.tasks = (await q("select count(*)::int as n from rock.task where tenant_id = $1 and assignee_id = $2 and status = 'open' and archived_at is null", [ctx.tenantId, from])).rows[0].n;
  return counts;
}

async function parseHandover(db: Db, ctx: Ctx, body: unknown) {
  const b = only(body, ['fromUserId', 'toUserId', 'resources', 'includeClosed']);
  const fromUserId = uuid(b.fromUserId, '移管元の担当者');
  const toUserId = uuid(b.toUserId, '移管先の担当者');
  if (fromUserId === toUserId) throw new HttpError(422, '移管元と移管先は別の人を選んでください。');
  const resources = parseResources(b.resources);
  const includeClosed = b.includeClosed === undefined ? false : bool(b.includeClosed, '完了済み商談の移管');
  return { fromUserId, toUserId, resources, includeClosed };
}

export function mountOrg(app: Hono<AppEnv>, db: Db): void {
  app.get('/admin/roles', async (c) => {
    const ctx = c.var.ctx; await denyNonAdmin(db, ctx, 'role.list');
    const roles = await db.read(async (q) => (await q(
      `select r.id, r.name, r.parent_id, r.is_admin, r.sort, count(u.id)::int as user_count
         from rock.sales_role r left join rock.app_user u on u.role_id = r.id and u.tenant_id = r.tenant_id
        where r.tenant_id = $1 group by r.id order by r.sort, r.id`, [ctx.tenantId])).rows.map(roleDto));
    return c.json(roles);
  });

  app.get('/admin/org/users', async (c) => {
    const ctx = c.var.ctx; await denyNonAdmin(db, ctx, 'org.users');
    const orgUsers = await db.read(async (q) => (await q(`${USER_SELECT} where u.tenant_id = $1 order by u.sort, u.id`, [ctx.tenantId])).rows.map(orgUserDto));
    return c.json(orgUsers);
  });

  app.post('/admin/org/users', async (c) => {
    const ctx = c.var.ctx; await denyNonAdmin(db, ctx, 'user.create');
    const b = only(await readJson(c), ['name', 'email', 'title', 'roleId']);
    const name = text(b.name, '氏名', 100);
    const mail = email(b.email, 'メールアドレス', true);
    const title = text(b.title ?? '', '役職', 100, false);
    const roleId = uuid(b.roleId, 'ロール');
    const createdUser = await db.write(async (q) => {
      const role = await validateRole(q, ctx, roleId);
      const dup = await q('select 1 from rock.app_user where tenant_id = $1 and lower(email) = lower($2)', [ctx.tenantId, mail]);
      if (dup.rowCount) throw new HttpError(409, '同じメールアドレスの利用者がすでにいます。');
      const sort = (await q('select coalesce(max(sort), -1)::int + 1 as n from rock.app_user where tenant_id = $1', [ctx.tenantId])).rows[0].n;
      const id = randomUUID();
      await q('insert into rock.app_user (id, tenant_id, role_id, name, sort, email, title, active) values ($1,$2,$3,$4,$5,$6,$7,true)', [id, ctx.tenantId, role.id, name, sort, mail, title]);
      await recordAudit(q, ctx, { action: 'user.create', objectType: 'user', objectId: id, detail: { roleId: role.id, email: mail } });
      await emitEvent(q, ctx, { type: 'user.created', aggregateType: 'user', aggregateId: id, payload: { roleId: role.id } });
      return readOrgUser(q, ctx, id);
    });
    return c.json(createdUser, 201);
  });

  app.patch('/admin/users/:id', async (c) => {
    const ctx = c.var.ctx; const id = requireId(c.req.param('id'), USER_NOT_FOUND);
    await denyNonAdmin(db, ctx, 'user.update', id);
    const b = only(await readJson(c), ['name', 'title', 'roleId', 'active']);
    if (!Object.keys(b).length) throw new HttpError(422, '変更する項目を指定してください。');
    const patch: Record<string, unknown> = {};
    if (b.name !== undefined) patch.name = text(b.name, '氏名', 100);
    if (b.title !== undefined) patch.title = text(b.title ?? '', '役職', 100, false);
    if (b.roleId !== undefined) patch.role_id = uuid(b.roleId, 'ロール');
    if (b.active !== undefined) patch.active = bool(b.active, '有効');
    const updatedUser = await db.write(async (q) => {
      // Serialise role/active changes per tenant so two admins cannot concurrently remove the last active admin.
      // FOR NO KEY UPDATE avoids conflicting with PostgreSQL FK FOR KEY SHARE checks on rock.tenant (ADR-0008 P1-01).
      await q('select id from rock.tenant where id = $1 for no key update', [ctx.tenantId]);
      const cur = (await q(`${USER_SELECT} where u.id = $1 and u.tenant_id = $2 for update of u`, [id, ctx.tenantId])).rows[0];
      if (!cur) throw new HttpError(404, USER_NOT_FOUND);
      let nextRoleId = cur.role_id as string; let nextIsAdmin = Boolean(cur.is_admin);
      if (patch.role_id !== undefined) { const role = await validateRole(q, ctx, String(patch.role_id)); nextRoleId = role.id; nextIsAdmin = Boolean(role.is_admin); }
      const nextActive = patch.active !== undefined ? Boolean(patch.active) : Boolean(cur.active);
      const roleChanged = nextRoleId !== cur.role_id;
      if (id === ctx.userId && (!nextActive || roleChanged || !nextIsAdmin)) throw new HttpError(422, '自分自身は無効化・ロール変更できません。');
      const removesActiveAdmin = Boolean(cur.active) && Boolean(cur.is_admin) && (!nextActive || roleChanged || !nextIsAdmin);
      if (removesActiveAdmin) {
        const others = (await q('select count(*)::int as n from rock.app_user u join rock.sales_role r on r.id = u.role_id where u.tenant_id = $1 and u.active and r.is_admin and u.id <> $2', [ctx.tenantId, id])).rows[0].n;
        if (others === 0) throw new HttpError(422, '組織には有効な管理者が少なくとも1人必要です。');
      }
      const next = { name: patch.name ?? cur.name, title: patch.title ?? cur.title, roleId: nextRoleId, active: nextActive };
      await q('update rock.app_user set name = $3, title = $4, role_id = $5, active = $6, scim_role_synced = case when role_id is distinct from $5 then false else scim_role_synced end, scim_role_override = case when role_id is distinct from $5 then true else scim_role_override end where id = $1 and tenant_id = $2', [id, ctx.tenantId, next.name, next.title, next.roleId, next.active]);
      const sessionsRevoked = (!next.active || roleChanged) && Boolean(cur.active || roleChanged);
      if (sessionsRevoked) await q('update rock.user_session set revoked_at = now() where tenant_id = $1 and user_id = $2 and revoked_at is null', [ctx.tenantId, id]);
      const fields: string[] = [];
      if (patch.name !== undefined && patch.name !== cur.name) fields.push('name');
      if (patch.title !== undefined && patch.title !== cur.title) fields.push('title');
      if (roleChanged) fields.push('role');
      if (nextActive !== Boolean(cur.active)) fields.push('active');
      await recordAudit(q, ctx, { action: 'user.update', objectType: 'user', objectId: id, detail: { fields, sessionsRevoked } });
      await emitEvent(q, ctx, { type: 'user.updated', aggregateType: 'user', aggregateId: id, payload: { fields, sessionsRevoked } });
      return readOrgUser(q, ctx, id);
    });
    return c.json(updatedUser);
  });

  app.post('/admin/handover/preview', async (c) => {
    const ctx = c.var.ctx; await denyNonAdmin(db, ctx, 'org.handover.preview');
    const req = await parseHandover(db, ctx, await readJson(c));
    const counts = await db.read(async (q) => {
      const target = (await q('select id, active from rock.app_user where id = $1 and tenant_id = $2', [req.toUserId, ctx.tenantId])).rows[0];
      if (!target || !target.active) throw new HttpError(422, '移管先は有効な利用者を選んでください。');
      const source = (await q('select id from rock.app_user where id = $1 and tenant_id = $2', [req.fromUserId, ctx.tenantId])).rows[0];
      if (!source) throw new HttpError(404, '移管元の利用者が見つかりません。');
      if (req.resources.includes('tasks')) await assertTaskLinksVisible(q, ctx, req.fromUserId, req.toUserId, req.resources, req.includeClosed);
      return countHandover(q, ctx, req.fromUserId, req.toUserId, req.resources, req.includeClosed);
    });
    return c.json({ ...req, counts });
  });

  app.post('/admin/handover', async (c) => {
    const ctx = c.var.ctx; await denyNonAdmin(db, ctx, 'org.handover');
    const req = await parseHandover(db, ctx, await readJson(c));
    const result = await db.write(async (q) => {
      // Not "for update": it blocks foreign key checks, and a record change waiting to check its updated_by can be what an account merge ahead of this handover waits for.
      const users = (await q('select id, name, active from rock.app_user where tenant_id = $1 and id in ($2, $3) for no key update', [ctx.tenantId, req.fromUserId, req.toUserId])).rows;
      const source = users.find((u) => u.id === req.fromUserId); const target = users.find((u) => u.id === req.toUserId);
      if (!source) throw new HttpError(404, '移管元の利用者が見つかりません。');
      if (!target || !target.active) throw new HttpError(422, '移管先は有効な利用者を選んでください。');
      if (req.resources.includes('tasks')) await assertTaskLinksVisible(q, ctx, req.fromUserId, req.toUserId, req.resources, req.includeClosed);
      const moved: Record<HandoverResource, number> = { deals: 0, accounts: 0, contacts: 0, leads: 0, tasks: 0 };
      if (req.resources.includes('deals')) {
        const deals = (await q(`update rock.deal set owner_id = $3, version = version + 1, touched_at = now(), updated_at = now() where tenant_id = $1 and owner_id = $2 and archived_at is null${req.includeClosed ? '' : " and stage in ('contact', 'discovery', 'proposal', 'negotiation')"} returning id`, [ctx.tenantId, req.fromUserId, req.toUserId])).rows;
        for (const d of deals) await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value) values ($1,$2,$3,'owner','担当を一括変更',$4,$5)", [ctx.tenantId, d.id, ctx.userId, source.name, target.name]);
        moved.deals = deals.length;
      }
      if (req.resources.includes('accounts')) moved.accounts = (await q('update rock.account set owner_id = $3, version = version + 1, updated_at = now() where tenant_id = $1 and owner_id = $2 and archived_at is null', [ctx.tenantId, req.fromUserId, req.toUserId])).rowCount ?? 0;
      if (req.resources.includes('contacts')) moved.contacts = (await q('update rock.contact set owner_id = $3, version = version + 1, updated_at = now() where tenant_id = $1 and owner_id = $2 and archived_at is null', [ctx.tenantId, req.fromUserId, req.toUserId])).rowCount ?? 0;
      if (req.resources.includes('leads')) moved.leads = (await q('update rock.lead set owner_id = $3, version = version + 1, touched_at = now(), updated_at = now() where tenant_id = $1 and owner_id = $2 and archived_at is null', [ctx.tenantId, req.fromUserId, req.toUserId])).rowCount ?? 0;
      if (req.resources.includes('tasks')) {
        const tasks = (await q("update rock.task set assignee_id = $3, version = version + 1, updated_at = now() where tenant_id = $1 and assignee_id = $2 and status = 'open' and archived_at is null returning id, deal_id, contact_id, lead_id, account_id", [ctx.tenantId, req.fromUserId, req.toUserId])).rows;
        // Tasks and linked records can still be added for the previous owner after the check above, so check the tasks that moved; a violation rolls the
        // handover back. Everything else has moved by now, so no resources are passed: a link still owned by the previous owner stays there.
        await assertTaskLinksVisible(q, ctx, req.fromUserId, req.toUserId, [], req.includeClosed, tasks);
        moved.tasks = tasks.length;
      }
      await recordAudit(q, ctx, { action: 'org.handover', objectType: 'user', objectId: req.fromUserId, detail: { ...req, counts: moved } });
      await emitEvent(q, ctx, { type: 'org.handover', aggregateType: 'user', aggregateId: req.fromUserId, payload: { toUserId: req.toUserId, resources: req.resources, counts: moved } });
      return { ...req, counts: moved };
    });
    return c.json(result);
  });
}
