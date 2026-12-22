import type { Db } from '@rock/db';
import { TENANT } from '@rock/db/seed';
import { randomUUID } from 'node:crypto';

export async function roleIdByName(db: Db, name: string, tenantId = TENANT): Promise<string> {
  const row = (await db.read((q) => q('select id from rock.sales_role where tenant_id = $1 and name = $2', [tenantId, name]))).rows[0];
  if (!row) throw new Error('role not found: ' + name);
  return row.id;
}

export async function insertAppUser(db: Db, opts: { email: string; name?: string; active?: boolean; roleName?: string; tenantId?: string; userName?: string | null; externalId?: string | null }): Promise<string> {
  const tenantId = opts.tenantId ?? TENANT;
  const roleId = await roleIdByName(db, opts.roleName ?? '東日本担当', tenantId);
  const row = (await db.write((q) => q(
    `insert into rock.app_user (id, tenant_id, role_id, name, sort, email, title, active, external_id, user_name)
     values ($8, $1, $2, $3, (select coalesce(max(sort), 0) + 1 from rock.app_user where tenant_id = $1), $4, '', $5, $6, $7)
     returning id`,
    [tenantId, roleId, opts.name ?? 'Test User', opts.email, opts.active ?? true, opts.externalId ?? null, opts.userName ?? null, randomUUID()],
  ))).rows[0];
  return row.id;
}

export async function countRows(db: Db, table: string, where = 'true', params: unknown[] = []): Promise<number> {
  const allowed = new Set(['user_identity', 'user_session', 'auth_transaction', 'saml_replay', 'audit_event', 'outbox_event', 'app_user', 'scim_group', 'scim_group_member']);
  if (!allowed.has(table)) throw new Error('table not allowed in test helper: ' + table);
  return Number((await db.read((q) => q('select count(*)::int as n from rock.' + table + ' where ' + where, params))).rows[0].n);
}
