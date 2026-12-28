import { createHmac, randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { runWithTenant } from '@rock/db';
import { logServerError, newErrorId } from '../error-response.ts';
import { HttpError, type Ctx } from '../access.ts';
import { emitEvent, recordAudit, recordDenied } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { only } from '../validation.ts';
import { isLoopbackHostname, isPrivateHostname } from '../host-policy.ts';
import { isProduction } from '../runtime-config.ts';
import { evaluateWebhookEgressGate } from '../data-policy.ts';
import { RedirectNotAllowedError, ResponseTooLargeError, UnsafeProviderHostError, hostAllowlistedForUrl, safeRequest } from '../ai-safe-http.ts';
import type dns from 'node:dns';

// Outbound webhooks: admin-managed per-tenant endpoints, HMAC-signed deliveries, retries and logs.
// Deliveries are enqueued transactionally when the internal outbox event is processed, then sent by the worker.
export const WEBHOOK_EVENTS = [
  '*', 'deal.created', 'deal.updated', 'deal.stage_changed', 'opportunity.closed_won', 'activity.logged',
  'account.created', 'account.updated', 'contact.created', 'contact.updated', 'lead.created', 'lead.converted',
  'quote.created', 'quote.approval_requested', 'quote.approval_decided', 'task.created', 'org.handover',
  'account.imported', 'contact.imported', 'deal.imported', 'account.merged', 'contact.merged', 'lead.merged',
  'sales_process.updated', 'webhook.ping',
] as const;
const MAX_ATTEMPTS = 8;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Allowlist of internal/private hosts permitted for webhook delivery (ROCK_WEBHOOK_ALLOWED_HOSTS). */
export function webhookAllowedHosts(): string[] {
  return (process.env.ROCK_WEBHOOK_ALLOWED_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

/** Validates a webhook destination. HTTPS is required except loopback HTTP in non-production; private hosts are refused in all environments unless explicitly allowlisted (or loopback in non-production). */
export function validateWebhookUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(422, 'URLを入力してください。');
  const value = raw.trim();
  if (!value || value.length > 2048) throw new HttpError(422, 'URLは1〜2048文字で入力してください。');
  let u: URL;
  try { u = new URL(value); } catch { throw new HttpError(422, 'URLの形式が正しくありません。'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(422, 'WebhookのURLは https:// で指定してください（ローカル開発の http://127.0.0.1 / localhost は除く）。');
  if (u.username || u.password) throw new HttpError(422, 'URLに認証情報を含めることはできません。');
  if (!u.hostname) throw new HttpError(422, 'URLの形式が正しくありません。');
  const allowLoopback = !isProduction() && isLoopbackHostname(u.hostname);
  if (u.protocol === 'http:' && !allowLoopback) throw new HttpError(422, 'WebhookのURLは https:// で指定してください（ローカル開発の http://127.0.0.1 / localhost は除く）。');
  if (isPrivateHostname(u.hostname) && !allowLoopback && !hostAllowlistedForUrl(u, webhookAllowedHosts())) {
    throw new HttpError(422, 'このホストにはWebhookを送信できません。');
  }
  u.hash = '';
  return u.toString();
}

function parseEvents(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) throw new HttpError(422, 'イベントを1つ以上指定してください（最大40件）。');
  const out: string[] = [];
  for (const e of raw) {
    if (typeof e !== 'string' || !(WEBHOOK_EVENTS as readonly string[]).includes(e)) throw new HttpError(422, '未対応のイベント種別が含まれています。');
    if (out.includes(e)) throw new HttpError(422, 'イベント種別が重複しています。');
    if (e === '*' && raw.length > 1) throw new HttpError(422, '「*」を指定する場合は他のイベントと併用できません。');
    out.push(e);
  }
  return out;
}
function parseName(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 80) throw new HttpError(422, '名前は1〜80文字で入力してください。');
  return raw.trim();
}

type EndpointRow = { id: string; tenant_id: string; name: string; url: string; secret: string; events: string[]; active: boolean; created_by: string | null; created_at: string; updated_at: string };
type DeliveryRow = { id: number; tenant_id: string; endpoint_id: string; event_type: string; payload: any; status: string; attempts: number; response_status: number | null; last_error: string | null; next_attempt_at: string | null; delivered_at: string | null; created_at: string; url: string; secret: string };

function sign(secret: string, body: string): string { return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'); }

/** Enqueues a delivery row for each active endpoint subscribed to this event. Runs inside the outbox event transaction. */
export async function enqueueWebhookDeliveries(q: Q, tenantId: string, ev: { event_type: string; aggregate_type: string; aggregate_id: string; payload: any }): Promise<number> {
  const rows = (await q(
    `insert into rock.webhook_delivery (tenant_id, endpoint_id, event_type, payload)
     select $1, w.id, $2, $3::jsonb from rock.webhook_endpoint w
      where w.tenant_id = $1 and w.active and (w.events ? '*' or w.events ? $2) returning id`,
    [tenantId, ev.event_type, JSON.stringify({ aggregateType: ev.aggregate_type, aggregateId: ev.aggregate_id, ...(ev.payload && typeof ev.payload === 'object' ? ev.payload : { value: ev.payload }) })])) .rows;
  return rows.length;
}

/** Sends due webhook deliveries across tenants. Claiming, network I/O and outcome recording use separate short transactions. */
export async function deliverWebhookDeliveries(db: Db, options: { limit?: number; lookupImpl?: typeof dns.lookup } = {}): Promise<{ delivered: number; failed: number; pending: number; workerErrors: number }> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
  const tenants = (await db.read((q) => q('select id from rock.tenant order by id'))).rows.map((r) => r.id as string);
  let delivered = 0, failed = 0, pending = 0, workerErrors = 0;
  for (const tenantId of tenants) {
    const egressGate = await evaluateWebhookEgressGate(db, tenantId);
    if (!egressGate.allowed) continue;
    let claimed: DeliveryRow[] = [];
    try {
      claimed = await runWithTenant(tenantId, () => db.write(async (q) => {
        // Recover deliveries stranded in 'processing' by a crashed worker; then claim a bounded batch and commit immediately.
        await q("update rock.webhook_delivery set status = 'pending', claimed_at = null where tenant_id = $1 and status = 'processing' and claimed_at < now() - interval '10 minutes'", [tenantId]);
        const due = (await q(
          `select dl.*, w.url, w.secret from rock.webhook_delivery dl join rock.webhook_endpoint w on w.id = dl.endpoint_id and w.tenant_id = dl.tenant_id
             where dl.tenant_id = $1 and dl.status = 'pending' and w.active and (dl.next_attempt_at is null or dl.next_attempt_at <= now())
             order by dl.id limit $2 for update of dl skip locked`, [tenantId, limit])).rows as DeliveryRow[];
        if (due.length) await q("update rock.webhook_delivery set status = 'processing', claimed_at = now() where tenant_id = $1 and id = any($2::bigint[])", [tenantId, due.map((r) => r.id)]);
        return due;
      }));
    } catch (e) { logServerError(newErrorId(), 'webhook.worker.claim', e, { tenantId }); failed += 1; workerErrors += 1; continue; }
    for (const row of claimed) {
      const attempt = row.attempts + 1;
      const body = JSON.stringify({ id: Number(row.id), type: row.event_type, createdAt: row.created_at, attempt, data: row.payload });
      let responseStatus: number | null = null; let error: string | null = null; let permanentBlock = false;
      try {
        const url = validateWebhookUrl(row.url);
        if (egressGate.allowedHosts.length > 0 && !hostAllowlistedForUrl(new URL(url), egressGate.allowedHosts)) {
          throw new HttpError(403, 'テナントの Webhook 許可ホスト一覧に含まれない宛先です。', 'WEBHOOK_HOST_NOT_APPROVED');
        }
        const res = await safeRequest(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)), 'User-Agent': 'Rock-Webhook/1.0', 'X-Rock-Delivery-Id': String(row.id), 'X-Rock-Event-Type': row.event_type, 'X-Rock-Attempt': String(attempt), 'X-Rock-Signature': sign(row.secret, body) },
          body,
          timeoutMs: 5000,
          maxBytes: 256 * 1024,
          policy: { allowedHosts: webhookAllowedHosts(), allowExplicitLoopback: !isProduction(), rejectRedirects: true },
          ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
        });
        responseStatus = res.status;
        if (res.status < 200 || res.status >= 300) {
          const errorId = newErrorId();
          logServerError(errorId, 'webhook.deliver', `HTTP ${res.status}`, { deliveryId: row.id, attempt, responseStatus: res.status });
          error = `配信先がエラー応答を返しました（WEBHOOK_HTTP_ERROR HTTP ${res.status} / ${errorId}）`;
        }
      } catch (e) {
        const errorId = newErrorId();
        if (e instanceof UnsafeProviderHostError || e instanceof HttpError) {
          permanentBlock = true;
          logServerError(errorId, 'webhook.deliver', e, { deliveryId: row.id, attempt, reason: 'destination_blocked' });
          error = `配信先が許可されていません（WEBHOOK_DESTINATION_BLOCKED / ${errorId}）`;
        } else if (e instanceof RedirectNotAllowedError) {
          responseStatus = e.status;
          logServerError(errorId, 'webhook.deliver', e, { deliveryId: row.id, attempt, reason: 'redirect_rejected', responseStatus: e.status });
          error = `配信先のリダイレクトは拒否されました（WEBHOOK_REDIRECT_REJECTED HTTP ${e.status} / ${errorId}）`;
        } else if (e instanceof ResponseTooLargeError) {
          logServerError(errorId, 'webhook.deliver', e, { deliveryId: row.id, attempt, reason: 'response_too_large' });
          error = `配信先の応答が大きすぎます（WEBHOOK_RESPONSE_TOO_LARGE / ${errorId}）`;
        } else {
          const isTimeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
          logServerError(errorId, 'webhook.deliver', e, { deliveryId: row.id, attempt, reason: isTimeout ? 'timeout' : 'network_error' });
          error = isTimeout
            ? `配信がタイムアウトしました（WEBHOOK_TIMEOUT / ${errorId}）`
            : `配信に失敗しました（WEBHOOK_DELIVERY_FAILED / ${errorId}）`;
        }
      }
      try {
        await runWithTenant(tenantId, () => db.write(async (q) => {
          if (!error) {
            const r = await q("update rock.webhook_delivery set status = 'delivered', attempts = $2, response_status = $3, last_error = null, delivered_at = now(), next_attempt_at = null, claimed_at = null where id = $1 and tenant_id = $4 and status = 'processing'", [row.id, attempt, responseStatus, tenantId]);
            if (r.rowCount) delivered += 1;
          } else {
            const permanent = permanentBlock || attempt >= MAX_ATTEMPTS;
            const backoff = Math.min(21600, 60 * 2 ** Math.min(attempt - 1, 9));
            await q("update rock.webhook_delivery set status = $2, attempts = $3, response_status = $4, last_error = $5, next_attempt_at = case when $2 = 'failed' then null else now() + make_interval(secs => $6::int) end, failed_at = case when $2 = 'failed' then now() else null end, claimed_at = null where id = $1 and tenant_id = $7 and status = 'processing'",
              [row.id, permanent ? 'failed' : 'pending', attempt, responseStatus, error.slice(0, 500), backoff, tenantId]);
            if (permanent) failed += 1; else pending += 1;
          }
        }));
      } catch (e) { logServerError(newErrorId(), 'webhook.worker.record_result', e, { deliveryId: row.id }); failed += 1; workerErrors += 1; }
    }
  }
  return { delivered, failed, pending, workerErrors };
}

const FIXED_WEBHOOK_LAST_ERROR_RE = /^配信(?:に失敗しました|がタイムアウトしました|先がエラー応答を返しました|先が許可されていません|先のリダイレクトは拒否されました|先の応答が大きすぎます)（[A-Z0-9_]+(?: HTTP \d{3})? \/ err_[0-9a-f]{16}）$/;
function sanitizeWebhookLastError(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && FIXED_WEBHOOK_LAST_ERROR_RE.test(raw)) return raw;
  return '配信に失敗しました（WEBHOOK_DELIVERY_FAILED）';
}

function deliverySummaryDto(raw: any) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: raw.id,
    event_type: raw.event_type,
    status: raw.status,
    attempts: Number(raw.attempts),
    response_status: raw.response_status ?? null,
    last_error: sanitizeWebhookLastError(raw.last_error),
    delivered_at: raw.delivered_at ?? null,
    created_at: raw.created_at,
  };
}

function deliveryDto(row: any) {
  return {
    id: row.id,
    event_type: row.event_type,
    status: row.status,
    attempts: Number(row.attempts),
    response_status: row.response_status ?? null,
    last_error: sanitizeWebhookLastError(row.last_error),
    next_attempt_at: row.next_attempt_at ?? null,
    delivered_at: row.delivered_at ?? null,
    created_at: row.created_at,
  };
}

function endpointDto(row: any) {
  return { id: row.id, name: row.name, url: row.url, events: row.events, active: row.active, created_at: row.created_at, updated_at: row.updated_at, created_by_name: row.created_by_name ?? null, last_delivery: deliverySummaryDto(row.last_delivery) };
}

export function mountWebhooks(app: Hono<AppEnv>, db: Db): void {
  async function requireAdmin(ctx: Ctx, action: string, objectId = ''): Promise<void> {
    if (!ctx.isAdmin) {
      await recordDenied(db, ctx, action, 'webhook', objectId, { reason: 'NOT_ADMIN', operation: action.endsWith('.list') || action.endsWith('.deliveries') ? 'read' : 'update' });
      const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
      err.denialAudited = true;
      throw err;
    }
  }
  app.get('/webhooks', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(ctx, 'webhook.list');
    const rows = await db.read(async (q) => (await q(
      `select w.id, w.name, w.url, w.events, w.active, w.created_at, w.updated_at, u.name as created_by_name,
         (select jsonb_build_object('id', dl.id, 'event_type', dl.event_type, 'status', dl.status, 'attempts', dl.attempts, 'response_status', dl.response_status, 'last_error', dl.last_error, 'delivered_at', dl.delivered_at, 'created_at', dl.created_at)
            from rock.webhook_delivery dl where dl.endpoint_id = w.id and dl.tenant_id = w.tenant_id order by dl.id desc limit 1) as last_delivery
       from rock.webhook_endpoint w left join rock.app_user u on u.id = w.created_by where w.tenant_id = $1 order by w.created_at desc, w.id desc`, [ctx.tenantId])).rows);
    return c.json({ endpoints: rows.map(endpointDto), availableEvents: WEBHOOK_EVENTS });
  });
  app.post('/webhooks', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(ctx, 'webhook.create');
    const b = only(await readJson(c), ['name', 'url', 'events', 'active']);
    const name = parseName(b.name); const url = validateWebhookUrl(b.url);
    const events = b.events === undefined ? ['*'] : parseEvents(b.events);
    if (b.active !== undefined && typeof b.active !== 'boolean') throw new HttpError(422, 'activeは true か false で指定してください。');
    const active = b.active !== false;
    const secret = 'whsec_' + randomBytes(24).toString('base64url');
    const row = await db.write(async (q) => {
      const r = (await q('insert into rock.webhook_endpoint (tenant_id, name, url, secret, events, active, created_by) values ($1,$2,$3,$4,$5::jsonb,$6,$7) returning id, name, url, events, active, created_at, updated_at', [ctx.tenantId, name, url, secret, JSON.stringify(events), active, ctx.userId])).rows[0];
      await recordAudit(q, ctx, { action: 'webhook.create', objectType: 'webhook', objectId: r.id, detail: { name, url, events, active } });
      await emitEvent(q, ctx, { type: 'webhook.created', aggregateType: 'webhook', aggregateId: r.id, payload: { event_count: events.length } });
      return r;
    });
    // Secret is shown only once at creation.
    return c.json({ ...endpointDto(row), secret }, 201);
  });
  app.patch('/webhooks/:id', async (c) => {
    const ctx = c.var.ctx; const id = c.req.param('id'); if (!UUID_RE.test(id)) throw new HttpError(404, 'Webhookが見つかりません。'); await requireAdmin(ctx, 'webhook.update', id);
    const b = only(await readJson(c), ['name', 'url', 'events', 'active']);
    if (Object.keys(b).length === 0) throw new HttpError(422, '変更する項目を指定してください。');
    const nextName = b.name !== undefined ? parseName(b.name) : undefined;
    const nextUrl = b.url !== undefined ? validateWebhookUrl(b.url) : undefined;
    const nextEvents = b.events !== undefined ? parseEvents(b.events) : undefined;
    if (b.active !== undefined && typeof b.active !== 'boolean') throw new HttpError(422, 'activeは true か false で指定してください。');
    const nextActive = b.active as boolean | undefined;
    const changed: string[] = [];
    if (nextName !== undefined) changed.push('name');
    if (nextUrl !== undefined) changed.push('url');
    if (nextEvents !== undefined) changed.push('events');
    if (nextActive !== undefined) changed.push('active');
    const row = await db.write(async (q) => {
      const prev = (await q('select id from rock.webhook_endpoint where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
      if (!prev) throw new HttpError(404, 'Webhookが見つかりません。');
      const assignments: string[] = []; const params: unknown[] = [id, ctx.tenantId];
      if (nextName !== undefined) { params.push(nextName); assignments.push('name = $' + params.length); }
      if (nextUrl !== undefined) { params.push(nextUrl); assignments.push('url = $' + params.length); }
      if (nextEvents !== undefined) { params.push(JSON.stringify(nextEvents)); assignments.push('events = $' + params.length + '::jsonb'); }
      if (nextActive !== undefined) { params.push(nextActive); assignments.push('active = $' + params.length); }
      const r = (await q('update rock.webhook_endpoint set ' + assignments.join(', ') + ', updated_at = now() where id = $1 and tenant_id = $2 returning id, name, url, events, active, created_at, updated_at', params)).rows[0];
      await recordAudit(q, ctx, { action: 'webhook.update', objectType: 'webhook', objectId: id, detail: { fields: changed } });
      return r;
    });
    return c.json(endpointDto(row));
  });
  app.post('/webhooks/:id/rotate-secret', async (c) => {
    const ctx = c.var.ctx; const id = c.req.param('id'); if (!UUID_RE.test(id)) throw new HttpError(404, 'Webhookが見つかりません。'); await requireAdmin(ctx, 'webhook.rotate_secret', id);
    const secret = 'whsec_' + randomBytes(24).toString('base64url');
    const row = await db.write(async (q) => {
      const r = (await q('update rock.webhook_endpoint set secret = $3, updated_at = now() where id = $1 and tenant_id = $2 returning id', [id, ctx.tenantId, secret])).rows[0];
      if (!r) throw new HttpError(404, 'Webhookが見つかりません。');
      await recordAudit(q, ctx, { action: 'webhook.rotate_secret', objectType: 'webhook', objectId: id });
      return r;
    });
    return c.json({ id: row.id, secret });
  });
  app.delete('/webhooks/:id', async (c) => {
    const ctx = c.var.ctx; const id = c.req.param('id'); if (!UUID_RE.test(id)) throw new HttpError(404, 'Webhookが見つかりません。'); await requireAdmin(ctx, 'webhook.delete', id);
    const deleted = await db.write(async (q) => {
      const r = (await q('delete from rock.webhook_endpoint where id = $1 and tenant_id = $2 returning name, url', [id, ctx.tenantId])).rows[0];
      if (!r) throw new HttpError(404, 'Webhookが見つかりません。');
      await recordAudit(q, ctx, { action: 'webhook.delete', objectType: 'webhook', objectId: id, detail: { name: r.name, url: r.url } });
      return r;
    });
    return c.json({ deleted: true, id });
  });
  app.post('/webhooks/:id/test', async (c) => {
    const ctx = c.var.ctx; const id = c.req.param('id'); if (!UUID_RE.test(id)) throw new HttpError(404, 'Webhookが見つかりません。'); await requireAdmin(ctx, 'webhook.test', id);
    const result = await db.write(async (q) => {
      const ep = (await q('select id from rock.webhook_endpoint where id = $1 and tenant_id = $2', [id, ctx.tenantId])).rows[0];
      if (!ep) throw new HttpError(404, 'Webhookが見つかりません。');
      const r = (await q("insert into rock.webhook_delivery (tenant_id, endpoint_id, event_type, payload) values ($1,$2,'webhook.ping',$3::jsonb) returning id", [ctx.tenantId, id, JSON.stringify({ message: 'Rock Webhook接続テスト', requestedBy: ctx.userId })])).rows[0];
      await recordAudit(q, ctx, { action: 'webhook.test', objectType: 'webhook', objectId: id, detail: { deliveryId: r.id } });
      return r;
    });
    return c.json({ deliveryId: result.id }, 202);
  });
  app.get('/webhooks/:id/deliveries', async (c) => {
    const ctx = c.var.ctx; const id = c.req.param('id'); if (!UUID_RE.test(id)) throw new HttpError(404, 'Webhookが見つかりません。'); await requireAdmin(ctx, 'webhook.deliveries', id);
    const limitRaw = Number(c.req.query('limit') ?? 20); const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 100) : 20;
    const data = await db.read(async (q) => {
      const ep = (await q('select id from rock.webhook_endpoint where id = $1 and tenant_id = $2', [id, ctx.tenantId])).rows[0];
      if (!ep) throw new HttpError(404, 'Webhookが見つかりません。');
      const rows = (await q('select id, event_type, status, attempts, response_status, last_error, next_attempt_at, delivered_at, created_at from rock.webhook_delivery where tenant_id = $1 and endpoint_id = $2 order by id desc limit $3', [ctx.tenantId, id, limit])).rows;
      return rows.map(deliveryDto);
    });
    return c.json({ deliveries: data });
  });
}

