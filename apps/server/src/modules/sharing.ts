// Phase D1 / Step 0: Dynamic sharing (deal teams & cross-team sharing rules).
// PostgreSQL RLS, SQL sharing predicates (access.ts), and AccessKit field-level redaction are the single source of truth.
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, dealReadablePredicate, ownerVisiblePredicate, type Ctx } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { readJson, requireId } from '../http.ts';
import { bool, oneOf, only, text, uuid } from '../validation.ts';

const TEAM_ROLES = ['co_owner', 'support', 'viewer'] as const;
const ACCESS_LEVELS = ['read', 'write'] as const;
const RULE_NOT_FOUND = '共有ルールが見つかりません。';
const DEAL_NOT_FOUND = '商談が見つかりません。';

function isManagerOrAdmin(ctx: Ctx): boolean {
  return Boolean(ctx.isAdmin || (ctx.roles ?? []).includes('manager'));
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
    sourceOwnerName: r.source_owner_name ?? null,
    targetUserId: r.target_user_id ?? null,
    targetUserName: r.target_user_name ?? null,
    targetRoleId: r.target_role_id ?? null,
    targetRoleName: r.target_role_name ?? null,
    accessLevel: r.access_level,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const SHARING_RULE_SELECT = `
  select sr.id, sr.name, sr.enabled, sr.source_owner_id, sr.target_user_id, sr.target_role_id,
         sr.access_level, sr.created_by, sr.created_at, sr.updated_at,
         so.name as source_owner_name, tu.name as target_user_name, tr.name as target_role_name
    from rock.sharing_rule sr
    left join rock.app_user so on so.id = sr.source_owner_id and so.tenant_id = sr.tenant_id
    left join rock.app_user tu on tu.id = sr.target_user_id and tu.tenant_id = sr.tenant_id
    left join rock.sales_role tr on tr.id = sr.target_role_id and tr.tenant_id = sr.tenant_id
`;

export function mountSharing(app: Hono<AppEnv>, db: Db): void {
  // List deal team members (visible to owner/hierarchy or team members on the deal).
  app.get('/deals/:id/team', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const items = await db.read(async (q) => {
      const canSee = await q(
        `select 1 from rock.deal d where d.id = $1 and d.tenant_id = $2 and d.archived_at is null
           and ${dealReadablePredicate('d', '$2', '$3')}`,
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
      // Serialize sharing/team writes with authorization snapshot readers using the shared advisory lock.
      await q("select pg_advisory_xact_lock(hashtext('rock_authz_sync:' || lower($1::text)))", [ctx.tenantId]);
      const deal = (await q(
        `select id, owner_id from rock.deal
          where id = $1 and tenant_id = $2 and archived_at is null
            and ${ownerVisiblePredicate('owner_id', '$2', '$3')}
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
    return c.json(saved, 201);
  });

  app.delete('/deals/:id/team/:userId', async (c) => {
    const ctx = c.var.ctx;
    const dealId = requireId(c.req.param('id'), DEAL_NOT_FOUND);
    const targetUserId = requireId(c.req.param('userId'), 'メンバーが見つかりません。');
    await db.write(async (q) => {
      await q("select pg_advisory_xact_lock(hashtext('rock_authz_sync:' || lower($1::text)))", [ctx.tenantId]);
      const deal = (await q(
        `select id from rock.deal
          where id = $1 and tenant_id = $2 and archived_at is null
            and ${ownerVisiblePredicate('owner_id', '$2', '$3')}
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
    return c.json({ ok: true });
  });

  // Cross-team sharing rules (manager/admin only).
  app.get('/sharing-rules/options', async (c) => {
    const ctx = c.var.ctx;
    if (!isManagerOrAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'sharing_rule.options', objectType: 'sharing_rule', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '共有ルール設定候補の参照は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const data = await db.read(async (q) => {
      const sourceOwners = ctx.isAdmin
        ? (await q(
          `select u.id, u.name, sr.name as role
             from rock.app_user u
             left join rock.sales_role sr on sr.id = u.role_id and sr.tenant_id = u.tenant_id
            where u.tenant_id = $1 and u.active = true
            order by u.sort, u.name, u.id`,
          [ctx.tenantId],
        )).rows
        : (await q(
          `select u.id, u.name, sr.name as role
             from rock.app_user u
             left join rock.sales_role sr on sr.id = u.role_id and sr.tenant_id = u.tenant_id
            where u.tenant_id = $1 and u.active = true
              and ${ownerVisiblePredicate('u.id', '$1', '$2')}
            order by u.sort, u.name, u.id`,
          [ctx.tenantId, ctx.userId],
        )).rows;
      const targetUsers = (await q(
        `select u.id, u.name, sr.name as role
           from rock.app_user u
           left join rock.sales_role sr on sr.id = u.role_id and sr.tenant_id = u.tenant_id
          where u.tenant_id = $1 and u.active = true
          order by u.sort, u.name, u.id`,
        [ctx.tenantId],
      )).rows;
      const targetRoles = (await q(
        `select id, name from rock.sales_role where tenant_id = $1 order by sort, name, id`,
        [ctx.tenantId],
      )).rows;
      return {
        canCreateGlobal: Boolean(ctx.isAdmin),
        sourceOwners: sourceOwners.map((r) => ({ id: String(r.id), name: String(r.name), role: String(r.role ?? '') })),
        targetUsers: targetUsers.map((r) => ({ id: String(r.id), name: String(r.name), role: String(r.role ?? '') })),
        targetRoles: targetRoles.map((r) => ({ id: String(r.id), name: String(r.name) })),
      };
    });
    return c.json(data);
  });

  app.get('/sharing-rules', async (c) => {
    const ctx = c.var.ctx;
    if (!isManagerOrAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'sharing_rule.list', objectType: 'sharing_rule', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '共有ルールの参照は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const items = await db.read(async (q) => (ctx.isAdmin
      ? await q(
        `${SHARING_RULE_SELECT} where sr.tenant_id = $1 order by sr.created_at desc, sr.id desc`,
        [ctx.tenantId],
      )
      : await q(
        `${SHARING_RULE_SELECT}
          where sr.tenant_id = $1
            and sr.source_owner_id is not null
            and ${ownerVisiblePredicate('sr.source_owner_id', '$1', '$2')}
          order by sr.created_at desc, sr.id desc`,
        [ctx.tenantId, ctx.userId],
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
      await q("select pg_advisory_xact_lock(hashtext('rock_authz_sync:' || lower($1::text)))", [ctx.tenantId]);
      if (sourceOwnerId) {
        const srcRow = (await q('select 1 from rock.app_user where id = $1 and tenant_id = $2', [sourceOwnerId, ctx.tenantId])).rowCount;
        if (!srcRow) throw new HttpError(422, '指定された対象元担当者が見つかりません。', 'VALIDATION_ERROR');
        if (!ctx.isAdmin) {
          const canManageSrc = (await q(`select 1 where ${ownerVisiblePredicate('$3::uuid', '$1', '$2')}`, [ctx.tenantId, ctx.userId, sourceOwnerId])).rowCount;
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
         returning id`,
        [ctx.tenantId, name, enabled, sourceOwnerId, targetUserId, targetRoleId, accessLevel, ctx.userId],
      )).rows[0];
      const enriched = (await q(`${SHARING_RULE_SELECT} where sr.tenant_id = $1 and sr.id = $2`, [ctx.tenantId, inserted.id])).rows[0];
      await recordAudit(q, ctx, {
        action: 'sharing_rule.create',
        objectType: 'sharing_rule',
        objectId: inserted.id,
        detail: { name, enabled, sourceOwnerId, targetUserId, targetRoleId, accessLevel },
      });
      return sharingRuleDto(enriched);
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
      await q("select pg_advisory_xact_lock(hashtext('rock_authz_sync:' || lower($1::text)))", [ctx.tenantId]);
      const cur = (await q('select id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level from rock.sharing_rule where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
      if (!cur) throw new HttpError(404, RULE_NOT_FOUND);
      if (!ctx.isAdmin) {
        if (!cur.source_owner_id) {
          throw new HttpError(403, '全社対象の共有ルールの変更は管理者権限が必要です。', 'NO_GRANT');
        }
        const canManage = (await q(`select 1 where ${ownerVisiblePredicate('$3::uuid', '$1', '$2')}`, [ctx.tenantId, ctx.userId, cur.source_owner_id])).rowCount;
        if (!canManage) throw new HttpError(403, '管理対象外の共有ルールは変更できません。', 'NO_GRANT');
      }
      const nextName = b.name === undefined ? String(cur.name) : text(b.name, 'ルール名', 80, true);
      const nextEnabled = b.enabled === undefined ? Boolean(cur.enabled) : bool(b.enabled, '有効');
      const nextAccess = b.accessLevel === undefined ? String(cur.access_level) : oneOf(b.accessLevel, ACCESS_LEVELS, 'アクセス権');
      await q(
        `update rock.sharing_rule set name = $2, enabled = $3, access_level = $4, updated_at = now()
          where id = $1 and tenant_id = $5`,
        [id, nextName, nextEnabled, nextAccess, ctx.tenantId],
      );
      const enriched = (await q(`${SHARING_RULE_SELECT} where sr.tenant_id = $1 and sr.id = $2`, [ctx.tenantId, id])).rows[0];
      await recordAudit(q, ctx, {
        action: 'sharing_rule.update',
        objectType: 'sharing_rule',
        objectId: id,
        detail: {
          before: { name: String(cur.name), enabled: Boolean(cur.enabled), accessLevel: String(cur.access_level) },
          after: { name: nextName, enabled: nextEnabled, accessLevel: nextAccess },
        },
      });
      return sharingRuleDto(enriched);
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
      await q("select pg_advisory_xact_lock(hashtext('rock_authz_sync:' || lower($1::text)))", [ctx.tenantId]);
      const cur = (await q('select id, name, enabled, source_owner_id, target_user_id, target_role_id, access_level from rock.sharing_rule where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
      if (!cur) throw new HttpError(404, RULE_NOT_FOUND);
      if (!ctx.isAdmin) {
        if (!cur.source_owner_id) {
          throw new HttpError(403, '全社対象の共有ルールの削除は管理者権限が必要です。', 'NO_GRANT');
        }
        const canManage = (await q(`select 1 where ${ownerVisiblePredicate('$3::uuid', '$1', '$2')}`, [ctx.tenantId, ctx.userId, cur.source_owner_id])).rowCount;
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
