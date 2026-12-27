import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError } from '../access.ts';
import { readJson } from '../http.ts';
import { isUuid } from '../validation.ts';

// In-app notifications are private to their recipient. Creation is internal (outbox worker / services);
// clients can only list and mark their own notifications as read.
export type NotificationInput = {
  userId: string; kind: 'approval_requested' | 'approval_decided' | 'task_assigned' | 'task_due' | 'handover' | 'system';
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
  return Boolean(r.rowCount);
}

const NOTIF_COLS = 'id, kind, title, body, link_type, link_id, read_at, created_at';
const NOT_FOUND = '通知が見つかりません。';

function notificationDto(row: Record<string, any>) {
  return {
    id: row.id, kind: row.kind, title: row.title, body: row.body,
    link_type: row.link_type, link_id: row.link_id ?? null,
    read_at: row.read_at ?? null, created_at: row.created_at,
  };
}

export function mountNotifications(app: Hono<AppEnv>, db: Db): void {
  app.get('/notifications', async (c) => {
    const ctx = c.var.ctx;
    const rawLimit = c.req.query('limit'); const parsed = rawLimit === undefined ? 30 : Number(rawLimit);
    const limit = Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100 ? parsed : 30;
    const unreadOnly = c.req.query('unread') === '1' || c.req.query('unread') === 'true';
    const result = await db.read(async (q) => {
      const items = (await q(`select ${NOTIF_COLS} from rock.notification where tenant_id = $1 and user_id = $2 ${unreadOnly ? 'and read_at is null' : ''} order by created_at desc, id desc limit $3`, [ctx.tenantId, ctx.userId, limit])).rows.map(notificationDto);
      const unread = (await q('select count(*)::int as n from rock.notification where tenant_id = $1 and user_id = $2 and read_at is null', [ctx.tenantId, ctx.userId])).rows[0].n as number;
      return { items, unread };
    });
    return c.json(result);
  });

  app.post('/notifications/:id/read', async (c) => {
    const ctx = c.var.ctx; const id = c.req.param('id');
    if (!isUuid(id)) throw new HttpError(404, NOT_FOUND);
    const row = await db.write(async (q) => {
      const r = await q(`update rock.notification set read_at = coalesce(read_at, now()) where id = $1 and tenant_id = $2 and user_id = $3 returning ${NOTIF_COLS}`, [id, ctx.tenantId, ctx.userId]);
      if (!r.rows[0]) throw new HttpError(404, NOT_FOUND);
      return notificationDto(r.rows[0]);
    });
    return c.json(row);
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
