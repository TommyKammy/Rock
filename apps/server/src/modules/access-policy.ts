// Step 4b-1: Versioned dynamic access policy overrides (restrictive-only, admin-immutable, epoch-rotated).
import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import { type Ctx, HttpError } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import {
  LOCKED_SENSITIVE_FIELDS,
  OVERRIDABLE_ROLES,
  type PolicyOverrides,
  applyTenantPolicySnapshot,
  getBaselineActionMatrix,
  getTenantPolicyMeta,
  validatePolicyOverrides,
  verifyTenantPolicyCompiles,
} from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { only } from '../validation.ts';

function nextEpoch(revision: number): string {
  return `rock-access-v${revision}-${randomBytes(4).toString('hex')}`;
}

function parseExpectedRevision(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new HttpError(422, 'expectedRevision は 1 以上の整数で指定してください。', 'VALIDATION_ERROR');
  }
  return raw;
}

async function requireAdmin(db: Db, ctx: Ctx, action: string): Promise<void> {
  if (!ctx.isAdmin) {
    await throwDenied(
      db,
      ctx,
      { action, objectType: 'access_policy_override', objectId: ctx.tenantId, detail: { reason: 'NOT_ADMIN' } },
      new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN'),
    );
  }
}

/**
 * Loads the tenant's latest persisted access policy override into the in-process AccessKit cache.
 * Fails closed with 503 if the policy store cannot be read.
 */
export async function ensureTenantPolicyLoaded(db: Db, tenantId: string): Promise<void> {
  let row: { policy_revision?: number; access_epoch?: string; overrides?: unknown } | undefined;
  try {
    row = await db.read(async (q) => (await q(
      `select policy_revision, access_epoch, overrides
         from rock.access_policy_override
        where tenant_id = $1`,
      [tenantId],
    )).rows[0]) as { policy_revision?: number; access_epoch?: string; overrides?: unknown } | undefined;
  } catch {
    throw new HttpError(503, '権限設定を読み込めませんでした。', 'ACCESS_POLICY_UNAVAILABLE');
  }
  if (!row || row.policy_revision === undefined || !row.access_epoch) {
    return;
  }
  applyTenantPolicySnapshot(tenantId, {
    policyRevision: Number(row.policy_revision),
    accessEpoch: String(row.access_epoch),
    overrides: (row.overrides ?? {}) as PolicyOverrides,
  });
}

function policyDto(row: {
  policy_revision: number;
  access_epoch: string;
  overrides: PolicyOverrides;
  updated_at: string | Date | null;
}) {
  return {
    policyRevision: Number(row.policy_revision),
    accessEpoch: String(row.access_epoch),
    overrides: row.overrides ?? {},
    updatedAt: row.updated_at ?? null,
    overridableRoles: [...OVERRIDABLE_ROLES],
    lockedFields: LOCKED_SENSITIVE_FIELDS,
    adminImmutable: true,
    matrix: getBaselineActionMatrix(),
  };
}

export function mountAccessPolicy(app: Hono<AppEnv>, db: Db): void {
  app.get('/admin/access-policy', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(db, ctx, 'access_policy.read');
    const row = await db.read(async (q) => (await q(
      `select policy_revision, access_epoch, overrides, updated_at
         from rock.access_policy_override
        where tenant_id = $1`,
      [ctx.tenantId],
    )).rows[0]) as { policy_revision: number; access_epoch: string; overrides: PolicyOverrides; updated_at: string } | undefined;

    if (!row) {
      return c.json(policyDto({
        policy_revision: 1,
        access_epoch: 'rock-access-v1',
        overrides: {},
        updated_at: null,
      }));
    }
    return c.json(policyDto(row));
  });

  app.put('/admin/access-policy', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(db, ctx, 'access_policy.update');
    const b = only(await readJson(c), ['expectedRevision', 'overrides']);
    const expectedRevision = parseExpectedRevision(b.expectedRevision);
    const overrides = validatePolicyOverrides(b.overrides);

    const saved = await db.write(async (q) => {
      // Ensure a row exists before FOR UPDATE so concurrent first writes serialize strictly.
      await q(
        `insert into rock.access_policy_override (tenant_id, policy_revision, access_epoch, overrides)
         values ($1, 1, 'rock-access-v1', '{}'::jsonb)
         on conflict (tenant_id) do nothing`,
        [ctx.tenantId],
      );
      const cur = (await q(
        `select policy_revision, access_epoch, overrides
           from rock.access_policy_override
          where tenant_id = $1
          for update`,
        [ctx.tenantId],
      )).rows[0] as { policy_revision: number; access_epoch: string; overrides: PolicyOverrides };

      const currentRev = Number(cur.policy_revision);
      if (currentRev !== expectedRevision) {
        throw new HttpError(409, 'ほかの管理者が先に権限ポリシーを更新しました。最新の内容を読み直してください。', 'POLICY_CONFLICT');
      }
      const nextRev = currentRev + 1;
      const epoch = nextEpoch(nextRev);
      // Verify compilation BEFORE committing so an uncompilable policy can never be persisted.
      verifyTenantPolicyCompiles(ctx.tenantId, nextRev, epoch, overrides);

      const upserted = (await q(
        `update rock.access_policy_override
            set policy_revision = $2,
                access_epoch = $3,
                overrides = $4::jsonb,
                updated_by = $5,
                updated_at = now()
          where tenant_id = $1
          returning policy_revision, access_epoch, overrides, updated_at`,
        [ctx.tenantId, nextRev, epoch, JSON.stringify(overrides), ctx.userId],
      )).rows[0] as { policy_revision: number; access_epoch: string; overrides: PolicyOverrides; updated_at: string };

      await recordAudit(q, ctx, {
        action: 'access_policy.update',
        objectType: 'access_policy_override',
        objectId: ctx.tenantId,
        detail: {
          previousRevision: currentRev,
          policyRevision: nextRev,
          accessEpoch: epoch,
          roles: Object.keys(overrides),
        },
      });
      return upserted;
    });

    applyTenantPolicySnapshot(ctx.tenantId, {
      policyRevision: Number(saved.policy_revision),
      accessEpoch: String(saved.access_epoch),
      overrides: saved.overrides ?? {},
    });
    return c.json(policyDto(saved));
  });

  app.post('/admin/access-policy/reset', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(db, ctx, 'access_policy.reset');
    const b = only(await readJson(c), ['expectedRevision']);
    const expectedRevision = parseExpectedRevision(b.expectedRevision);

    const saved = await db.write(async (q) => {
      await q(
        `insert into rock.access_policy_override (tenant_id, policy_revision, access_epoch, overrides)
         values ($1, 1, 'rock-access-v1', '{}'::jsonb)
         on conflict (tenant_id) do nothing`,
        [ctx.tenantId],
      );
      const cur = (await q(
        `select policy_revision
           from rock.access_policy_override
          where tenant_id = $1
          for update`,
        [ctx.tenantId],
      )).rows[0] as { policy_revision: number };

      const currentRev = Number(cur.policy_revision);
      if (currentRev !== expectedRevision) {
        throw new HttpError(409, 'ほかの管理者が先に権限ポリシーを更新しました。最新の内容を読み直してください。', 'POLICY_CONFLICT');
      }
      const nextRev = currentRev + 1;
      const epoch = nextEpoch(nextRev);
      verifyTenantPolicyCompiles(ctx.tenantId, nextRev, epoch, {});

      const upserted = (await q(
        `update rock.access_policy_override
            set policy_revision = $2,
                access_epoch = $3,
                overrides = '{}'::jsonb,
                updated_by = $4,
                updated_at = now()
          where tenant_id = $1
          returning policy_revision, access_epoch, overrides, updated_at`,
        [ctx.tenantId, nextRev, epoch, ctx.userId],
      )).rows[0] as { policy_revision: number; access_epoch: string; overrides: PolicyOverrides; updated_at: string };

      await recordAudit(q, ctx, {
        action: 'access_policy.reset',
        objectType: 'access_policy_override',
        objectId: ctx.tenantId,
        detail: { previousRevision: currentRev, policyRevision: nextRev, accessEpoch: epoch },
      });
      return upserted;
    });

    applyTenantPolicySnapshot(ctx.tenantId, {
      policyRevision: Number(saved.policy_revision),
      accessEpoch: String(saved.access_epoch),
      overrides: {},
    });
    return c.json(policyDto(saved));
  });
}
