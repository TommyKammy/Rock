// Step 0: Admin-managed per-channel egress policy registry (P1-6).
// Decouples business Public API, Webhook, external mail/calendar sync, and future SURF integration
// from ADR-0006 AI/MCP gates.
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, type Ctx } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import type { EgressChannel } from '../data-policy.ts';
import { readJson } from '../http.ts';
import { bool, oneOf, only, text, uuid } from '../validation.ts';

export const EGRESS_CHANNELS: readonly EgressChannel[] = ['public_api', 'webhook', 'external_sync', 'surf'] as const;

type EgressPolicyDto = {
  id: string;
  channel: EgressChannel;
  enabled: boolean;
  allowedHosts: string[];
  allowedFields: string[];
  ownerUserId: string | null;
  purpose: string;
  expiresAt: string | null;
  updatedBy: string | null;
  updatedAt: string;
};

function toDto(r: Record<string, any>): EgressPolicyDto {
  return {
    id: String(r.id),
    channel: r.channel as EgressChannel,
    enabled: Boolean(r.enabled),
    allowedHosts: Array.isArray(r.allowed_hosts) ? r.allowed_hosts.map(String) : [],
    allowedFields: Array.isArray(r.allowed_fields) ? r.allowed_fields.map(String) : [],
    ownerUserId: r.owner_user_id ? String(r.owner_user_id) : null,
    purpose: String(r.purpose ?? ''),
    expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
    updatedBy: r.updated_by ? String(r.updated_by) : null,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

async function requireAdmin(db: Db, ctx: Ctx, action: string, channel?: string): Promise<void> {
  if (!ctx.isAdmin) {
    await throwDenied(
      db,
      ctx,
      { action, objectType: 'egress_channel_policy', objectId: channel ?? '', detail: { reason: 'NOT_ADMIN' } },
      new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN'),
    );
  }
}

export function mountEgressPolicies(app: Hono<AppEnv>, db: Db): void {
  app.get('/admin/egress-policies', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(db, ctx, 'egress_policy.list');
    const items = await db.read(async (q) => (await q(
      `select id, channel, enabled, allowed_hosts, allowed_fields, owner_user_id, purpose, expires_at, updated_by, updated_at
         from rock.egress_channel_policy where tenant_id = $1 order by channel asc`,
      [ctx.tenantId],
    )).rows.map((r) => toDto(r)));
    return c.json({ items });
  });

  app.put('/admin/egress-policies/:channel', async (c) => {
    const ctx = c.var.ctx;
    const channel = oneOf(c.req.param('channel'), EGRESS_CHANNELS, 'チャネル');
    await requireAdmin(db, ctx, 'egress_policy.upsert', channel);
    const b = only(await readJson(c), ['enabled', 'allowedHosts', 'allowedFields', 'ownerUserId', 'purpose', 'expiresAt']);
    const enabled = b.enabled === undefined ? false : bool(b.enabled, '有効');
    const parseStrArray = (raw: unknown, label: string, maxLen: number): string[] => {
      if (raw === undefined) return [];
      if (!Array.isArray(raw) || raw.length > 64) throw new HttpError(422, `${label}は64件以内の配列で指定してください。`, 'VALIDATION_ERROR');
      return [...new Set(raw.map((item) => text(item, label, maxLen, true)))];
    };
    const allowedHosts = parseStrArray(b.allowedHosts, '許可ホスト', 255);
    const allowedFields = parseStrArray(b.allowedFields, '許可項目', 64);
    const ownerUserId = b.ownerUserId === undefined || b.ownerUserId === null || b.ownerUserId === ''
      ? null
      : uuid(b.ownerUserId, '責任者');
    const purpose = text(b.purpose ?? '', '利用目的', 500, false);
    let expiresAt: string | null = null;
    if (b.expiresAt !== undefined && b.expiresAt !== null && b.expiresAt !== '') {
      const rawExp = text(b.expiresAt, '有効期限', 64, true);
      if (Number.isNaN(Date.parse(rawExp))) throw new HttpError(422, '有効期限の日時形式が正しくありません。', 'VALIDATION_ERROR');
      expiresAt = new Date(Date.parse(rawExp)).toISOString();
    }

    const saved = await db.write(async (q) => {
      if (ownerUserId) {
        const ok = (await q('select 1 from rock.app_user where id = $1 and tenant_id = $2 and active = true', [ownerUserId, ctx.tenantId])).rowCount;
        if (!ok) throw new HttpError(422, '指定された責任者が見つからないか無効です。', 'VALIDATION_ERROR');
      }
      const row = (await q(
        `insert into rock.egress_channel_policy (tenant_id, channel, enabled, allowed_hosts, allowed_fields, owner_user_id, purpose, expires_at, updated_by)
         values ($1, $2, $3, $4::text[], $5::text[], $6, $7, $8::timestamptz, $9)
         on conflict (tenant_id, channel) do update
           set enabled = excluded.enabled,
               allowed_hosts = excluded.allowed_hosts,
               allowed_fields = excluded.allowed_fields,
               owner_user_id = excluded.owner_user_id,
               purpose = excluded.purpose,
               expires_at = excluded.expires_at,
               updated_by = excluded.updated_by,
               updated_at = now()
         returning id, channel, enabled, allowed_hosts, allowed_fields, owner_user_id, purpose, expires_at, updated_by, updated_at`,
        [ctx.tenantId, channel, enabled, allowedHosts, allowedFields, ownerUserId, purpose, expiresAt, ctx.userId],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'egress_policy.upsert',
        objectType: 'egress_channel_policy',
        objectId: String(row.id),
        detail: { channel, enabled, hostCount: allowedHosts.length, fieldCount: allowedFields.length, hasExpiry: Boolean(expiresAt) },
      });
      return toDto(row);
    });
    return c.json(saved);
  });
}
