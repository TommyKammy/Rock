import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError } from '../access.ts';
import { recordAudit } from '../audit.ts';
import { currentSlackMode } from '../external-notifications.ts';
import { readJson } from '../http.ts';
import { NOTIFICATION_TARGET_VISIBLE_SQL } from '../notification-access.ts';
import { bool, isUuid, only } from '../validation.ts';

// In-app notifications are private to their recipient. Creation is internal (outbox worker / services);
// clients can only list/mark their own notifications as read and manage their own delivery preferences.
export const NOTIFICATION_KINDS = ['approval_requested', 'approval_decided', 'task_assigned', 'task_due', 'handover', 'system', 'contract_renewal', 'case_assigned'] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
const KIND_SET = new Set<string>(NOTIFICATION_KINDS);
const SLACK_CHANNEL_RE = /^[#@A-Za-z0-9._-]{0,80}$/;

export type NotificationInput = {
  userId: string; kind: NotificationKind;
  title: string; body?: string; linkType?: string; linkId?: string | null; dedupeKey?: string | null;
};

export async function createNotification(q: Q, tenantId: string, n: NotificationInput): Promise<boolean> {
  const r = await q(
    `insert into rock.notification (tenant_id, user_id, kind, title, body, link_type, link_id, dedupe_key)
       values ($1,$2,$3,$4,$5,$6,$7,$8)
     on conflict (tenant_id, user_id, dedupe_key) where dedupe_key is not null do nothing
     returning id`,
    [tenantId, n.userId, n.kind, n.title, n.body ?? '', n.linkType ?? '', n.linkId ?? null, n.dedupeKey ?? null],
  );
  if (!r.rowCount || !r.rows[0]?.id) return false;
  const notificationId = String(r.rows[0].id);

  // Enqueue external deliveries inside the same transaction strictly per the recipient's opt-in preference.
  const pref = (await q(
    'select email_enabled, slack_enabled, kinds from rock.notification_preference where tenant_id = $1 and user_id = $2',
    [tenantId, n.userId],
  )).rows[0];
  if (pref) {
    const allowedKinds = Array.isArray(pref.kinds) ? pref.kinds.map(String) : [];
    if (allowedKinds.includes(n.kind)) {
      if (pref.email_enabled) {
        await q(
          `insert into rock.notification_delivery (tenant_id, notification_id, user_id, channel, status)
           values ($1, $2, $3, 'email', 'pending')
           on conflict (notification_id, channel) do nothing`,
          [tenantId, notificationId, n.userId],
        );
      }
      if (pref.slack_enabled) {
        await q(
          `insert into rock.notification_delivery (tenant_id, notification_id, user_id, channel, status)
           values ($1, $2, $3, 'slack', 'pending')
           on conflict (notification_id, channel) do nothing`,
          [tenantId, notificationId, n.userId],
        );
      }
    }
  }
  return true;
}

const NOTIF_COLS = 'n.id, n.kind, n.title, n.body, n.link_type, n.link_id, n.read_at, n.created_at';
const NOT_FOUND = '通知が見つかりません。';

function notificationDto(row: Record<string, any>) {
  return {
    id: row.id, kind: row.kind, title: row.title, body: row.body,
    link_type: row.link_type, link_id: row.link_id ?? null,
    read_at: row.read_at ?? null, created_at: row.created_at,
  };
}

function preferenceDto(row?: Record<string, any>) {
  const slackMode = currentSlackMode();
  if (!row) {
    return {
      emailEnabled: false,
      slackEnabled: false,
      slackChannel: '',
      slackMode,
      digestEnabled: false,
      kinds: [...NOTIFICATION_KINDS],
      updatedAt: null,
    };
  }
  const rawKinds = Array.isArray(row.kinds) ? row.kinds.map(String).filter((k) => KIND_SET.has(k)) : [...NOTIFICATION_KINDS];
  return {
    emailEnabled: Boolean(row.email_enabled),
    slackEnabled: Boolean(row.slack_enabled),
    slackChannel: String(row.slack_channel ?? ''),
    slackMode,
    digestEnabled: Boolean(row.digest_enabled),
    kinds: rawKinds,
    updatedAt: row.updated_at ?? null,
  };
}

function deliveryDto(row: Record<string, any>) {
  return {
    id: row.id,
    notificationId: row.notification_id,
    channel: row.channel,
    status: row.status,
    attempts: Number(row.attempts ?? 0),
    lastErrorCode: row.last_error_code ?? null,
    sentAt: row.sent_at ?? null,
    createdAt: row.created_at,
  };
}

export function mountNotifications(app: Hono<AppEnv>, db: Db): void {
  app.get('/notifications', async (c) => {
    const ctx = c.var.ctx;
    const rawLimit = c.req.query('limit'); const parsed = rawLimit === undefined ? 30 : Number(rawLimit);
    const limit = Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100 ? parsed : 30;
    const unreadOnly = c.req.query('unread') === '1' || c.req.query('unread') === 'true';
    const result = await db.read(async (q) => {
      const items = (await q(
        `select ${NOTIF_COLS}
           from rock.notification n
          where n.tenant_id = $1 and n.user_id = $2
            and ${NOTIFICATION_TARGET_VISIBLE_SQL}
            ${unreadOnly ? 'and n.read_at is null' : ''}
          order by n.created_at desc, n.id desc limit $3`,
        [ctx.tenantId, ctx.userId, limit],
      )).rows.map(notificationDto);
      const unread = (await q(
        `select count(*)::int as n
           from rock.notification n
          where n.tenant_id = $1 and n.user_id = $2 and n.read_at is null
            and ${NOTIFICATION_TARGET_VISIBLE_SQL}`,
        [ctx.tenantId, ctx.userId],
      )).rows[0].n as number;
      return { items, unread };
    });
    return c.json(result);
  });

  app.get('/notifications/preferences', async (c) => {
    const ctx = c.var.ctx;
    const row = await db.read(async (q) => (await q(
      'select email_enabled, slack_enabled, slack_channel, digest_enabled, kinds, updated_at from rock.notification_preference where tenant_id = $1 and user_id = $2',
      [ctx.tenantId, ctx.userId],
    )).rows[0]);
    return c.json(preferenceDto(row));
  });

  app.put('/notifications/preferences', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['emailEnabled', 'slackEnabled', 'slackChannel', 'digestEnabled', 'kinds']);
    const emailEnabled = bool(b.emailEnabled, 'メール通知');
    const slackEnabled = bool(b.slackEnabled, 'Slack通知');
    const digestEnabled = bool(b.digestEnabled, 'ダイジェスト通知');
    if (typeof b.slackChannel !== 'string' || !SLACK_CHANNEL_RE.test(b.slackChannel.trim())) {
      throw new HttpError(422, 'Slackチャンネルは80文字以内の英数字・#・@・_・-・.で指定してください。', 'VALIDATION_ERROR');
    }
    const slackChannel = b.slackChannel.trim();
    if (slackEnabled && currentSlackMode() === 'bot' && !slackChannel) {
      throw new HttpError(422, 'Bot方式でSlack通知を受け取るにはチャンネルまたはメンバーIDを指定してください。', 'VALIDATION_ERROR');
    }
    if (!Array.isArray(b.kinds) || b.kinds.some((k) => typeof k !== 'string' || !KIND_SET.has(k))) {
      throw new HttpError(422, '通知種別が正しくありません。', 'VALIDATION_ERROR');
    }
    const kinds = [...new Set(b.kinds as string[])];

    const saved = await db.write(async (q) => {
      const row = (await q(
        `insert into rock.notification_preference (tenant_id, user_id, email_enabled, slack_enabled, slack_channel, digest_enabled, kinds, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, now())
         on conflict (tenant_id, user_id) do update
           set email_enabled = excluded.email_enabled,
               slack_enabled = excluded.slack_enabled,
               slack_channel = excluded.slack_channel,
               digest_enabled = excluded.digest_enabled,
               kinds = excluded.kinds,
               updated_at = now()
         returning email_enabled, slack_enabled, slack_channel, digest_enabled, kinds, updated_at`,
        [ctx.tenantId, ctx.userId, emailEnabled, slackEnabled, slackChannel, digestEnabled, JSON.stringify(kinds)],
      )).rows[0];
      // Cancel any still-pending deliveries for disabled channels or kinds immediately in the same transaction.
      await q(
        `update rock.notification_delivery d
            set status = 'skipped', last_error_code = 'PREFERENCE_DISABLED', updated_at = now()
           from rock.notification n
          where d.notification_id = n.id
            and d.tenant_id = $1
            and d.user_id = $2
            and d.status = 'pending'
            and (
              (d.channel = 'email' and not $3::boolean)
              or (d.channel = 'slack' and not $4::boolean)
              or not (n.kind = any($5::text[]))
            )`,
        [ctx.tenantId, ctx.userId, emailEnabled, slackEnabled, kinds],
      );
      await recordAudit(q, ctx, {
        action: 'notification_preference.update',
        objectType: 'notification_preference',
        objectId: ctx.userId,
        detail: { emailEnabled, slackEnabled, digestEnabled, kindCount: kinds.length },
      });
      return preferenceDto(row);
    });
    return c.json(saved);
  });

  app.get('/notifications/deliveries', async (c) => {
    const ctx = c.var.ctx;
    const rawLimit = c.req.query('limit'); const parsed = rawLimit === undefined ? 30 : Number(rawLimit);
    const limit = Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100 ? parsed : 30;
    const items = await db.read(async (q) => (await q(
      `select id, notification_id, channel, status, attempts, last_error_code, sent_at, created_at
         from rock.notification_delivery
        where tenant_id = $1 and user_id = $2
        order by created_at desc, id desc limit $3`,
      [ctx.tenantId, ctx.userId, limit],
    )).rows.map(deliveryDto));
    return c.json({ items });
  });

  app.post('/notifications/:id/read', async (c) => {
    const ctx = c.var.ctx; const id = c.req.param('id');
    if (!isUuid(id)) throw new HttpError(404, NOT_FOUND);
    const notification = await db.write(async (q) => {
      const r = await q(`update rock.notification n set read_at = coalesce(n.read_at, now()) where n.id = $1 and n.tenant_id = $2 and n.user_id = $3 returning ${NOTIF_COLS}`, [id, ctx.tenantId, ctx.userId]);
      if (!r.rows[0]) throw new HttpError(404, NOT_FOUND);
      return notificationDto(r.rows[0]);
    });
    return c.json(notification);
  });

  app.post('/notifications/read-all', async (c) => {
    const ctx = c.var.ctx;
    const updated = await db.write(async (q) => {
      const r = await q('update rock.notification set read_at = now() where tenant_id = $1 and user_id = $2 and read_at is null', [ctx.tenantId, ctx.userId]);
      return r.rowCount ?? 0;
    });
    return c.json({ updated });
  });
}
