// Dedicated aggregate-only operational metrics endpoint for external monitoring (Issue #10).
// Protected by ROCK_MONITOR_TOKEN (fail-closed when unset or shorter than 16 chars).
// Returns ONLY numeric counts/ages and status flags — never business data, PII, record IDs, URLs, or error text.
import type { Hono } from 'hono';
import { type Db, runWithTenant } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { recordUnknownAuthAttempt } from '../audit.ts';
import { constantTimeEqual } from '../request-auth.ts';
import { getOpsErrorMetrics, getWorkerHealthSnapshot } from '../ops-metrics.ts';
import { getHttpLatencySnapshot } from '../observability.ts';
import { jsonError } from '../error-response.ts';

function parseBoundInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.trunc(n), min), max);
}

function configuredMonitorToken(): string | null {
  const token = process.env.ROCK_MONITOR_TOKEN?.trim() ?? '';
  if (token.length < 16) return null;
  return token;
}

export function mountOpsMonitor(app: Hono<AppEnv>, db: Db): void {
  app.get('/ops/monitor', async (c) => {
    const expected = configuredMonitorToken();
    if (!expected) {
      return jsonError(c, 503, '監視エンドポイントの設定が不足しています。', 'MONITOR_NOT_CONFIGURED');
    }
    const authHeader = c.req.header('authorization') ?? '';
    const m = /^Bearer\s+(.+)$/i.exec(authHeader);
    const provided = m?.[1]?.trim() ?? '';
    if (!provided || !constantTimeEqual(provided, expected)) {
      if (authHeader.trim().length > 0) {
        recordUnknownAuthAttempt('monitor_bearer', c.req.method, c.req.path);
      }
      return jsonError(c, 401, '認証が必要です。', 'UNAUTHORIZED');
    }

    const windowSeconds = parseBoundInt(c.req.query('windowSeconds'), 300, 60, 3600);
    const webhookStaleSeconds = parseBoundInt(c.req.query('webhookStaleSeconds'), 300, 10, 86400);
    const draflowStaleSeconds = parseBoundInt(c.req.query('draflowStaleSeconds'), 300, 10, 86400);
    const outboxStaleSeconds = parseBoundInt(c.req.query('outboxStaleSeconds'), 300, 10, 86400);

    const tenantIds = (await db.read((q) => q('select id from rock.tenant order by id'))).rows.map((r) => String(r.id));

    let webhookPending = 0;
    let webhookProcessing = 0;
    let webhookStalePending = 0;
    let webhookFailedRecent = 0;
    let webhookOldestPendingAge = 0;

    let draflowPending = 0;
    let draflowUnknown = 0;
    let draflowConflict = 0;
    let draflowStaleOpen = 0;
    let draflowOldestOpenAge = 0;

    let outboxPending = 0;
    let outboxStalePending = 0;
    let outboxOldestPendingAge = 0;

    for (const tenantId of tenantIds) {
      const snap = await runWithTenant(tenantId, () => db.read(async (q) => {
        const wh = (await q(
          `select
             count(*) filter (where w.active and dl.status = 'pending')::int as pending_count,
             count(*) filter (where w.active and dl.status = 'processing')::int as processing_count,
             count(*) filter (where w.active and dl.status in ('pending', 'processing') and dl.created_at <= now() - make_interval(secs => $1::int))::int as stale_pending_count,
             count(*) filter (where dl.status = 'failed' and coalesce(dl.failed_at, dl.created_at) >= now() - make_interval(secs => $2::int))::int as failed_recent_count,
             coalesce(extract(epoch from (now() - min(dl.created_at) filter (where w.active and dl.status in ('pending', 'processing')))), 0)::float8 as oldest_pending_age_seconds
           from rock.webhook_delivery dl
           join rock.webhook_endpoint w
             on w.id = dl.endpoint_id and w.tenant_id = dl.tenant_id`,
          [webhookStaleSeconds, windowSeconds],
        )).rows[0];
        const df = (await q(
          `select
             count(*) filter (where status = 'pending')::int as pending_count,
             count(*) filter (where status = 'unknown')::int as unknown_count,
             count(*) filter (where status = 'unknown' and last_error_code = 'DRAFLOW_DECISION_CONFLICT')::int as conflict_count,
             count(*) filter (where status <> 'delivered' and created_at <= now() - make_interval(secs => $1::int))::int as stale_open_count,
             coalesce(extract(epoch from (now() - min(created_at) filter (where status <> 'delivered'))), 0)::float8 as oldest_open_age_seconds
           from rock.quote_approval_delivery`,
          [draflowStaleSeconds],
        )).rows[0];
        const ob = (await q(
          `select
             count(*) filter (where processed_at is null)::int as pending_count,
             count(*) filter (where processed_at is null and occurred_at <= now() - make_interval(secs => $1::int))::int as stale_pending_count,
             coalesce(extract(epoch from (now() - min(occurred_at) filter (where processed_at is null))), 0)::float8 as oldest_pending_age_seconds
           from rock.outbox_event`,
          [outboxStaleSeconds],
        )).rows[0];
        return { wh, df, ob };
      }));

      webhookPending += Number(snap.wh?.pending_count ?? 0);
      webhookProcessing += Number(snap.wh?.processing_count ?? 0);
      webhookStalePending += Number(snap.wh?.stale_pending_count ?? 0);
      webhookFailedRecent += Number(snap.wh?.failed_recent_count ?? 0);
      webhookOldestPendingAge = Math.max(webhookOldestPendingAge, Math.floor(Number(snap.wh?.oldest_pending_age_seconds ?? 0)));

      draflowPending += Number(snap.df?.pending_count ?? 0);
      draflowUnknown += Number(snap.df?.unknown_count ?? 0);
      draflowConflict += Number(snap.df?.conflict_count ?? 0);
      draflowStaleOpen += Number(snap.df?.stale_open_count ?? 0);
      draflowOldestOpenAge = Math.max(draflowOldestOpenAge, Math.floor(Number(snap.df?.oldest_open_age_seconds ?? 0)));

      outboxPending += Number(snap.ob?.pending_count ?? 0);
      outboxStalePending += Number(snap.ob?.stale_pending_count ?? 0);
      outboxOldestPendingAge = Math.max(outboxOldestPendingAge, Math.floor(Number(snap.ob?.oldest_pending_age_seconds ?? 0)));
    }

    const localWorkers = getWorkerHealthSnapshot();
    const maxIso = (a: string | null, b: string | null): string | null => {
      if (!a) return b;
      if (!b) return a;
      return Date.parse(b) > Date.parse(a) ? b : a;
    };
    let dbOutbox: string | null = null;
    let dbWebhook: string | null = null;
    let dbNotification: string | null = null;
    try {
      const jobRows = (await db.read((q) => q(
        `select name, max(completed_on) as last_completed_at
           from pgboss.job
          where state = 'completed'
            and name = any($1::text[])
            and output->>'ok' = 'true'
          group by name`,
        [['rock.outbox.dispatch', 'rock.webhook.deliver', 'rock.notification.send']],
      ))).rows;
      for (const r of jobRows) {
        const ts = r.last_completed_at ? new Date(r.last_completed_at).toISOString() : null;
        if (r.name === 'rock.outbox.dispatch') dbOutbox = ts;
        else if (r.name === 'rock.webhook.deliver') dbWebhook = ts;
        else if (r.name === 'rock.notification.send') dbNotification = ts;
      }
    } catch {
      // Fallback to in-process timestamps when pgboss schema is not present (e.g. minimal unit test DB).
    }

    const errors = getOpsErrorMetrics(windowSeconds);
    c.header('Cache-Control', 'no-store');
    return c.json({
      ok: true,
      observedAt: new Date().toISOString(),
      windowSeconds: errors.windowSeconds,
      errors: {
        http5xx: errors.http5xx,
        serverErrors: errors.serverErrors,
        deniedAuditWriteFailures: errors.deniedAuditWriteFailures,
      },
      webhook: {
        pendingCount: webhookPending,
        processingCount: webhookProcessing,
        stalePendingCount: webhookStalePending,
        failedRecentCount: webhookFailedRecent,
        oldestPendingAgeSeconds: webhookOldestPendingAge,
      },
      draflow: {
        pendingCount: draflowPending,
        unknownCount: draflowUnknown,
        conflictCount: draflowConflict,
        staleOpenCount: draflowStaleOpen,
        oldestOpenAgeSeconds: draflowOldestOpenAge,
      },
      outbox: {
        pendingCount: outboxPending,
        stalePendingCount: outboxStalePending,
        oldestPendingAgeSeconds: outboxOldestPendingAge,
      },
      workers: {
        outboxLastSuccessAt: maxIso(localWorkers.outboxLastSuccessAt, dbOutbox),
        webhookLastSuccessAt: maxIso(localWorkers.webhookLastSuccessAt, dbWebhook),
        notificationLastSuccessAt: maxIso(localWorkers.notificationLastSuccessAt, dbNotification),
      },
      latency: getHttpLatencySnapshot(errors.windowSeconds),
    });
  });
}
