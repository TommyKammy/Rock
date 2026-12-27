// Phase D1: Dynamic sharing (deal teams & cross-team sharing rules) with optional OpenFGA (@openfga/sdk, Apache-2.0) tuple sync.
// PostgreSQL RLS and AccessKit field-level redaction remain strictly authoritative on every query and mutation.
import { OpenFgaClient } from '@openfga/sdk';
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, type Ctx } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { logServerError, newErrorId } from '../error-response.ts';
import { readJson, requireId } from '../http.ts';
import { isProduction } from '../runtime-config.ts';
import { bool, oneOf, only, text, uuid } from '../validation.ts';

const TEAM_ROLES = ['co_owner', 'support', 'viewer'] as const;
const ACCESS_LEVELS = ['read', 'write'] as const;
const RULE_NOT_FOUND = '共有ルールが見つかりません。';
const DEAL_NOT_FOUND = '商談が見つかりません。';

function isManagerOrAdmin(ctx: Ctx): boolean {
  return Boolean(ctx.isAdmin || (ctx.roles ?? []).includes('manager'));
}

type OpenFgaLike = {
  write: (body: { writes?: Array<{ user: string; relation: string; object: string }>; deletes?: Array<{ user: string; relation: string; object: string }> }) => Promise<unknown>;
};
let testOpenFgaClient: OpenFgaLike | null | undefined = undefined;

/** Test seam for deterministic OpenFGA tuple reconciliation tests. */
export function setOpenFgaClientForTest(client: OpenFgaLike | null | undefined): void {
  if (isProduction()) throw new Error('setOpenFgaClientForTest is forbidden in production');
  testOpenFgaClient = client;
}

function getOpenFgaClient(): OpenFgaLike | null {
  if (testOpenFgaClient !== undefined) return testOpenFgaClient;
  const apiUrl = process.env.ROCK_OPENFGA_API_URL?.trim();
  const storeId = process.env.ROCK_OPENFGA_STORE_ID?.trim();
  if (!apiUrl || !storeId) return null;
  try {
    const parsed = new URL(apiUrl);
    if (isProduction() && parsed.protocol !== 'https:') return null;
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  } catch {
    return null;
  }
  return new OpenFgaClient({
    apiUrl,
    storeId,
    authorizationModelId: process.env.ROCK_OPENFGA_MODEL_ID?.trim() || undefined,
  });
}

async function reconcileOpenFgaTuple(dealId: string, userId: string, desiredAccess: 'read' | 'write' | null): Promise<void> {
  try {
    const client = getOpenFgaClient();
    if (!client) return;
    const obj = `deal:${dealId}`;
    const usr = `user:${userId}`;
    const writes: Array<{ user: string; relation: string; object: string }> = [];
    const deletes: Array<{ user: string; relation: string; object: string }> = [];
    if (desiredAccess === 'write') {
      writes.push({ user: usr, relation: 'editor', object: obj });
      deletes.push({ user: usr, relation: 'viewer', object: obj });
    } else if (desiredAccess === 'read') {
      writes.push({ user: usr, relation: 'viewer', object: obj });
      deletes.push({ user: usr, relation: 'editor', object: obj });
    } else {
      deletes.push({ user: usr, relation: 'viewer', object: obj });
      deletes.push({ user: usr, relation: 'editor', object: obj });
    }
    if (writes.length) await client.write({ writes });
    for (const del of deletes) {
      await client.write({ deletes: [del] }).catch((e) => {
        logServerError(newErrorId(), 'openfga.tuple.delete', e);
      });
    }
  } catch (e) {
    // OpenFGA sync is secondary to authoritative PostgreSQL RLS + deal_team_member.
    logServerError(newErrorId(), 'openfga.tuple.reconcile', e);
  }
}

function teamMemberDto(r: Record<string, any>, fallbackUserName?: string | null) {
  return {
    id: r.id,
    dealId: r.deal_id,
    userId: r.user_id,
    userName: r.user_name ?? fallbackUserName ?? null,
    role: r.role,
    accessLevel: r.access_level,
    createdBy: r.created_by,
    createdAt: r.created_at,
  };
}

function sharingRuleDto(r: Record<string, any>) {
  return {
    id: r.id,
    name: r.name,
    enabled: Boolean(r.enabled),
    sourceOwnerId: r.source_owner_id ?? null,
    targetUserId: r.target_user_id ?? null,
    targetRoleId: r.target_role_id ?? null,
    accessLevel: r.access_level,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function mountSharing(app: Hono<AppEnv>, db: Db): void {
  // List deal team members (visible to owner/hierarchy or team members on the deal).
  app.get('/deals/:id/team', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const items = await db.read(async (q) => {
      const canSee = await q(
        `select 1 from rock.deal d where d.id = $1 and d.tenant_id = $2 and d.archived_at is null
           and (d.owner_id in (select user_id from rock.visible_users($2, $3))
             or exists (select 1 from rock.deal_team_member tm where tm.tenant_id = $2 and tm.deal_id = d.id and tm.user_id = $3)
             or exists (select 1 from rock.sharing_rule sr where sr.tenant_id = $2 and sr.enabled = true
               and (sr.target_user_id = $3 or sr.target_role_id = (select role_id from rock.app_user where id = $3 and tenant_id = $2))
               and (sr.source_owner_id is null or sr.source_owner_id = d.owner_id)))`,
        [dealId, ctx.tenantId, ctx.userId],
      );
      if (!canSee.rowCount) throw new HttpError(404, DEAL_NOT_FOUND);
      return (await q(
        `select tm.id, tm.deal_id, tm.user_id, u.name as user_name, tm.role, tm.access_level, tm.created_by, tm.created_at
           from rock.deal_team_member tm
           join rock.app_user u on u.id = tm.user_id and u.tenant_id = tm.tenant_id
          where tm.tenant_id = $1 and tm.deal_id = $2
          order by tm.created_at asc, tm.id asc`,
        [ctx.tenantId, dealId],
      )).rows.map((r) => teamMemberDto(r));
    });
    return c.json({ items });
  });

  // Add/update deal team member: restricted strictly to hierarchy-visible owner/manager/admin (shared viewers cannot escalate).
  app.post('/deals/:id/team', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const b = only(await readJson(c), ['userId', 'role', 'accessLevel']);
    const targetUserId = uuid(b.userId, 'メンバー');
    const role = oneOf(b.role ?? 'support', TEAM_ROLES, 'チーム役割');
    const accessLevel = oneOf(b.accessLevel ?? 'read', ACCESS_LEVELS, 'アクセス権');

    const saved = await db.write(async (q) => {
      const deal = (await q(
        `select id, owner_id from rock.deal
          where id = $1 and tenant_id = $2 and archived_at is null
            and owner_id in (select user_id from rock.visible_users($2, $3))
          for update`,
        [dealId, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!deal) throw new HttpError(404, DEAL_NOT_FOUND);
      const targetUser = (await q(
        'select id, name from rock.app_user where id = $1 and tenant_id = $2 and active = true',
        [targetUserId, ctx.tenantId],
      )).rows[0];
      if (!targetUser) throw new HttpError(422, '指定された利用者が見つからないか無効です。', 'VALIDATION_ERROR');
      const row = (await q(
        `insert into rock.deal_team_member (tenant_id, deal_id, user_id, role, access_level, created_by)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (tenant_id, deal_id, user_id)
         do update set role = excluded.role, access_level = excluded.access_level
         returning id, deal_id, user_id, role, access_level, created_by, created_at`,
        [ctx.tenantId, dealId, targetUserId, role, accessLevel, ctx.userId],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'deal_team.upsert', objectType: 'deal', objectId: dealId, detail: { targetUserId, role, accessLevel } });
      return teamMemberDto(row, targetUser.name);
    });
    await reconcileOpenFgaTuple(dealId, targetUserId, accessLevel);
    return c.json(saved, 201);
  });

  app.delete('/deals/:id/team/:userId', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const targetUserId = requireId(c.req.param('userId'), 'メンバーが見つかりません。');
    await db.write(async (q) => {
      const deal = (await q(
        `select id from rock.deal
          where id = $1 and tenant_id = $2 and archived_at is null
            and owner_id in (select user_id from rock.visible_users($2, $3))
          for update`,
        [dealId, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!deal) throw new HttpError(404, DEAL_NOT_FOUND);
      const del = await q(
        'delete from rock.deal_team_member where tenant_id = $1 and deal_id = $2 and user_id = $3 returning id',
        [ctx.tenantId, dealId, targetUserId],
      );
      if (!del.rowCount) throw new HttpError(404, 'メンバーが見つかりません。');
      await recordAudit(q, ctx, { action: 'deal_team.delete', objectType: 'deal', objectId: dealId, detail: { targetUserId } });
    });
    await reconcileOpenFgaTuple(dealId, targetUserId, null);
    return c.json({ ok: true });
  });

  // Cross-team sharing rules (manager/admin only).
  app.get('/sharing-rules', async (c) => {
    const ctx = c.var.ctx;
    if (!isManagerOrAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'sharing_rule.list', objectType: 'sharing_rule', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '共有ルールの参照は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const items = await db.read(async (q) => (await q(
      'select id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level, created_by, created_at, updated_at from rock.sharing_rule where tenant_id = $1 order by created_at desc, id desc',
      [ctx.tenantId],
    )).rows.map((r) => sharingRuleDto(r)));
    return c.json({ items });
  });

  app.post('/sharing-rules', async (c) => {
    const ctx = c.var.ctx;
    if (!isManagerOrAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'sharing_rule.create', objectType: 'sharing_rule', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '共有ルールの作成は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const b = only(await readJson(c), ['name', 'enabled', 'sourceOwnerId', 'targetUserId', 'targetRoleId', 'accessLevel']);
    const name = text(b.name, 'ルール名', 80, true);
    const enabled = b.enabled === undefined ? true : bool(b.enabled, '有効');
    const sourceOwnerId = b.sourceOwnerId === undefined || b.sourceOwnerId === null || b.sourceOwnerId === '' ? null : uuid(b.sourceOwnerId, '対象元担当者');
    const targetUserId = b.targetUserId === undefined || b.targetUserId === null || b.targetUserId === '' ? null : uuid(b.targetUserId, '共有先利用者');
    const targetRoleId = b.targetRoleId === undefined || b.targetRoleId === null || b.targetRoleId === '' ? null : uuid(b.targetRoleId, '共有先ロール');
    if (!targetUserId && !targetRoleId) {
      throw new HttpError(422, 'targetUserId または targetRoleId のいずれかを指定してください。', 'VALIDATION_ERROR');
    }
    const accessLevel = oneOf(b.accessLevel ?? 'read', ACCESS_LEVELS, 'アクセス権');
    if (!ctx.isAdmin && !sourceOwnerId) {
      await throwDenied(db, ctx, { action: 'sharing_rule.create', objectType: 'sharing_rule', detail: { reason: 'ADMIN_REQUIRED_FOR_GLOBAL_RULE' } }, new HttpError(403, '全社対象の共有ルール作成は管理者権限が必要です。', 'NO_GRANT'));
    }

    const saved = await db.write(async (q) => {
      if (sourceOwnerId) {
        const srcRow = (await q('select 1 from rock.app_user where id = $1 and tenant_id = $2', [sourceOwnerId, ctx.tenantId])).rowCount;
        if (!srcRow) throw new HttpError(422, '指定された対象元担当者が見つかりません。', 'VALIDATION_ERROR');
        if (!ctx.isAdmin) {
          const canManageSrc = (await q('select 1 from rock.visible_users($1, $2) where user_id = $3', [ctx.tenantId, ctx.userId, sourceOwnerId])).rowCount;
          if (!canManageSrc) throw new HttpError(403, '管理対象外の担当者の共有ルールは作成できません。', 'NO_GRANT');
        }
      }
      if (targetUserId && !(await q('select 1 from rock.app_user where id = $1 and tenant_id = $2 and active = true', [targetUserId, ctx.tenantId])).rowCount) {
        throw new HttpError(422, '指定された共有先利用者が見つからないか無効です。', 'VALIDATION_ERROR');
      }
      if (targetRoleId && !(await q('select 1 from rock.sales_role where id = $1 and tenant_id = $2', [targetRoleId, ctx.tenantId])).rowCount) {
        throw new HttpError(422, '指定された共有先ロールが見つかりません。', 'VALIDATION_ERROR');
      }
      const inserted = (await q(
        `insert into rock.sharing_rule (tenant_id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         returning id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level, created_by, created_at, updated_at`,
        [ctx.tenantId, name, enabled, sourceOwnerId, targetUserId, targetRoleId, accessLevel, ctx.userId],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'sharing_rule.create',
        objectType: 'sharing_rule',
        objectId: inserted.id,
        detail: { name, enabled, sourceOwnerId, targetUserId, targetRoleId, accessLevel },
      });
      return sharingRuleDto(inserted);
    });
    return c.json(saved, 201);
  });

  app.patch('/sharing-rules/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), RULE_NOT_FOUND);
    if (!isManagerOrAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'sharing_rule.update', objectType: 'sharing_rule', objectId: id, detail: { reason: 'NO_GRANT' } }, new HttpError(403, '共有ルールの変更は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const b = only(await readJson(c), ['name', 'enabled', 'accessLevel']);
    const saved = await db.write(async (q) => {
      const cur = (await q('select id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level from rock.sharing_rule where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
      if (!cur) throw new HttpError(404, RULE_NOT_FOUND);
      if (!ctx.isAdmin) {
        if (!cur.source_owner_id) {
          throw new HttpError(403, '全社対象の共有ルールの変更は管理者権限が必要です。', 'NO_GRANT');
        }
        const canManage = (await q('select 1 from rock.visible_users($1, $2) where user_id = $3', [ctx.tenantId, ctx.userId, cur.source_owner_id])).rowCount;
        if (!canManage) throw new HttpError(403, '管理対象外の共有ルールは変更できません。', 'NO_GRANT');
      }
      const nextName = b.name === undefined ? String(cur.name) : text(b.name, 'ルール名', 80, true);
      const nextEnabled = b.enabled === undefined ? Boolean(cur.enabled) : bool(b.enabled, '有効');
      const nextAccess = b.accessLevel === undefined ? String(cur.access_level) : oneOf(b.accessLevel, ACCESS_LEVELS, 'アクセス権');
      const updated = (await q(
        `update rock.sharing_rule set name = $2, enabled = $3, access_level = $4, updated_at = now()
          where id = $1 and tenant_id = $5
          returning id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level, created_by, created_at, updated_at`,
        [id, nextName, nextEnabled, nextAccess, ctx.tenantId],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'sharing_rule.update',
        objectType: 'sharing_rule',
        objectId: id,
        detail: {
          before: { name: String(cur.name), enabled: Boolean(cur.enabled), accessLevel: String(cur.access_level) },
          after: { name: nextName, enabled: nextEnabled, accessLevel: nextAccess },
        },
      });
      return sharingRuleDto(updated);
    });
    return c.json(saved);
  });

  app.delete('/sharing-rules/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), RULE_NOT_FOUND);
    if (!isManagerOrAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'sharing_rule.delete', objectType: 'sharing_rule', objectId: id, detail: { reason: 'NO_GRANT' } }, new HttpError(403, '共有ルールの削除は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    await db.write(async (q) => {
      const cur = (await q('select id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level from rock.sharing_rule where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
      if (!cur) throw new HttpError(404, RULE_NOT_FOUND);
      if (!ctx.isAdmin) {
        if (!cur.source_owner_id) {
          throw new HttpError(403, '全社対象の共有ルールの削除は管理者権限が必要です。', 'NO_GRANT');
        }
        const canManage = (await q('select 1 from rock.visible_users($1, $2) where user_id = $3', [ctx.tenantId, ctx.userId, cur.source_owner_id])).rowCount;
        if (!canManage) throw new HttpError(403, '管理対象外の共有ルールは削除できません。', 'NO_GRANT');
      }
      const r = await q('delete from rock.sharing_rule where id = $1 and tenant_id = $2 returning id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level', [id, ctx.tenantId]);
      if (!r.rowCount) throw new HttpError(404, RULE_NOT_FOUND);
      const prev = r.rows[0];
      await recordAudit(q, ctx, {
        action: 'sharing_rule.delete',
        objectType: 'sharing_rule',
        objectId: id,
        detail: {
          before: {
            name: String(prev.name),
            enabled: Boolean(prev.enabled),
            sourceOwnerId: prev.source_owner_id ?? null,
            targetUserId: prev.target_user_id ?? null,
            targetRoleId: prev.target_role_id ?? null,
            accessLevel: String(prev.access_level),
          },
        },
      });
    });
    return c.json({ ok: true });
  });
}
