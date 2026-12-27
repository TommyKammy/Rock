import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError } from '../access.ts';
import { emitEvent, recordAudit, recordDenied } from '../audit.ts';
import { readJson } from '../http.ts';
import { only } from '../validation.ts';

// Opt-in SCIM group -> Rock role sync. Disabled by default: SCIM groups only record role_id on the group until an admin enables sync.
// Mapping is by exact SCIM group displayName == non-admin Rock role name (same as the existing scim_group.role_id link).
async function syncEnabled(q: Q, tenantId: string): Promise<boolean> {
  const row = (await q('select role_sync_enabled from rock.scim_settings where tenant_id = $1', [tenantId])).rows[0];
  return Boolean(row?.role_sync_enabled);
}

async function defaultRole(q: Q, tenantId: string): Promise<string | null> {
  const configured = process.env.ROCK_SCIM_DEFAULT_ROLE_ID?.trim();
  if (configured) {
    const r = await q('select id from rock.sales_role where id = $1 and tenant_id = $2 and is_admin = false', [configured, tenantId]);
    if (r.rows[0]) return r.rows[0].id;
  }
  const leaf = await q("select r.id from rock.sales_role r where r.tenant_id = $1 and r.is_admin = false and not exists (select 1 from rock.sales_role c where c.parent_id = r.id and c.tenant_id = r.tenant_id) order by r.sort desc, r.id desc limit 1", [tenantId]);
  if (leaf.rows[0]) return leaf.rows[0].id;
  const any = await q('select id from rock.sales_role where tenant_id = $1 and is_admin = false order by sort desc, id desc limit 1', [tenantId]);
  return any.rows[0]?.id ?? null;
}

/** Recomputes roles for the given users from their current SCIM group memberships. No-op when sync is disabled. */
export async function syncUserRolesFromScimGroups(q: Q, tenantId: string, userIds: string[]): Promise<void> {
  const ids = [...new Set(userIds)];
  if (!ids.length || !(await syncEnabled(q, tenantId))) return;
  const actor = { tenantId, userId: null, actorLabel: 'scim-role-sync' };
  const users = (await q('select u.id, u.role_id, u.scim_role_synced, u.scim_role_override, r.is_admin as role_is_admin from rock.app_user u join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id where u.tenant_id = $1 and u.id = any($2::uuid[]) order by u.id for update of u', [tenantId, ids])).rows;
  const fallback = await defaultRole(q, tenantId);
  for (const u of users) {
    // SCIM never demotes admins and never overwrites a role explicitly chosen by an administrator.
    if (u.role_is_admin || u.scim_role_override) continue;
    const mapped = (await q(
      `select distinct g.role_id from rock.scim_group_member m join rock.scim_group g on g.id = m.group_id and g.tenant_id = m.tenant_id
         join rock.sales_role r on r.id = g.role_id and r.tenant_id = g.tenant_id and r.is_admin = false
        where m.tenant_id = $1 and m.user_id = $2 and g.role_id is not null`, [tenantId, u.id])).rows.map((r) => String(r.role_id));
    if (mapped.length > 1) {
      await recordAudit(q, actor, { action: 'scim.role_sync_conflict', objectType: 'user', objectId: u.id, outcome: 'failure', detail: { userId: u.id, roleIds: mapped, reason: 'multiple_mapped_groups' } });
      continue;
    }
    let target: string | null = mapped[0] ?? null;
    let reason = 'scim_group';
    if (!target) { if (!u.scim_role_synced) continue; target = fallback; reason = 'no_mapped_group'; if (!target) continue; }
    if (u.role_id === target) {
      if (!u.scim_role_synced) await q('update rock.app_user set scim_role_synced = true, scim_role_override = false where id = $1 and tenant_id = $2', [u.id, tenantId]);
      continue;
    }
    await q('update rock.app_user set role_id = $3, scim_role_synced = $4, scim_role_override = false where id = $1 and tenant_id = $2', [u.id, tenantId, target, Boolean(mapped[0])]);
    const revoked = (await q('update rock.user_session set revoked_at = now() where tenant_id = $1 and user_id = $2 and revoked_at is null returning id', [tenantId, u.id])).rowCount ?? 0;
    await recordAudit(q, actor, { action: 'scim.role_sync', objectType: 'user', objectId: u.id, outcome: 'success', detail: { userId: u.id, fromRoleId: u.role_id, toRoleId: target, reason, sessionsRevoked: revoked } });
    await emitEvent(q, actor, { type: 'user.updated', aggregateType: 'user', aggregateId: u.id, payload: { fields: ['roleId'], sessionsRevoked: revoked > 0, source: 'scim' } });
  }
}

export function mountScimSettings(app: Hono<AppEnv>, db: Db): void {
  async function requireAdmin(ctx: { isAdmin?: boolean; tenantId: string; userId: string }, action: string): Promise<void> {
    if (!ctx.isAdmin) {
      await recordDenied(db, ctx as any, action, 'scim_settings', '', { reason: 'NOT_ADMIN', operation: action.endsWith('.get') ? 'read' : 'update' });
      const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
      err.denialAudited = true;
      throw err;
    }
  }
  async function view(q: Q, tenantId: string) {
    const row = (await q('select s.role_sync_enabled, s.updated_at, s.updated_by, u.name as updated_by_name from rock.scim_settings s left join rock.app_user u on u.id = s.updated_by where s.tenant_id = $1', [tenantId])).rows[0];
    const roles = (await q('select id, name from rock.sales_role where tenant_id = $1 and is_admin = false order by sort, id', [tenantId])).rows;
    const links = (await q('select id, display_name, role_id from rock.scim_group where tenant_id = $1 and role_id is not null order by display_name, id', [tenantId])).rows;
    return { roleSyncEnabled: Boolean(row?.role_sync_enabled), updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by_name ?? null, roles, linkedGroups: links };
  }
  app.get('/admin/scim-settings', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(ctx, 'scim.settings.view');
    return c.json(await db.read((q) => view(q, ctx.tenantId)));
  });
  app.put('/admin/scim-settings', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(ctx, 'scim.settings.update');
    const b = only(await readJson(c), ['roleSyncEnabled']);
    if (typeof b.roleSyncEnabled !== 'boolean') throw new HttpError(422, 'roleSyncEnabledは true か false で指定してください。');
    const enabled = b.roleSyncEnabled;
    const result = await db.write(async (q) => {
      await q('insert into rock.scim_settings (tenant_id, role_sync_enabled, updated_by) values ($1,$2,$3) on conflict (tenant_id) do update set role_sync_enabled = excluded.role_sync_enabled, updated_by = excluded.updated_by, updated_at = now()', [ctx.tenantId, enabled, ctx.userId]);
      await recordAudit(q, ctx, { action: 'scim.settings.update', objectType: 'scim_settings', objectId: ctx.tenantId, detail: { roleSyncEnabled: enabled } });
      await emitEvent(q, ctx, { type: 'scim.settings.updated', aggregateType: 'scim_settings', aggregateId: ctx.tenantId, payload: { roleSyncEnabled: enabled } });
      if (enabled) {
        // Apply existing mapped group memberships now that sync was enabled.
        const members = (await q('select distinct m.user_id from rock.scim_group_member m join rock.scim_group g on g.id = m.group_id and g.tenant_id = m.tenant_id where m.tenant_id = $1 and g.role_id is not null', [ctx.tenantId])).rows.map((r) => String(r.user_id));
        if (members.length) await syncUserRolesFromScimGroups(q, ctx.tenantId, members);
      }
      return view(q, ctx.tenantId);
    });
    return c.json(result);
  });
}
