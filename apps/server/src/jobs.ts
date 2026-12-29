// Durable background job runner backed by pg-boss (MIT) on PostgreSQL (ADR-0004).
// Connects strictly via the least-privilege app role (rock_app) with migrate=false and createSchema=false.
// Schema creation and queue registration happen only in owner-only db:setup / db:migrate (packages/db/src/pgboss-setup.ts).
import { type Db, appDbUrl } from '@rock/db';
import { ROCK_JOB_SCHEMA, type RockJobQueue } from '@rock/db/pgboss-setup';
import { PgBoss, type SendOptions } from 'pg-boss';
import { logServerError, newErrorId } from './error-response.ts';
import { recordWorkerSuccess } from './ops-metrics.ts';
import { deliverWebhookDeliveries } from './modules/webhooks.ts';
import { deliverExternalNotifications } from './external-notifications.ts';
import { processContractRenewalAlerts } from './modules/contracts.ts';
import { processScheduledExternalSyncs } from './modules/external-sync.ts';
import { dispatchOutbox } from './outbox.ts';

export type NotificationJobHandler = (db: Db, limit: number) => Promise<unknown>;
let notificationJobHandler: NotificationJobHandler = (db, limit) => deliverExternalNotifications(db, { limit });

/** Registers the external notification delivery handler invoked by rock.notification.send jobs (wired in Phase A4). */
export function registerNotificationJobHandler(handler: NotificationJobHandler): void {
  notificationJobHandler = handler;
}

export type JobRunner = {
  boss: PgBoss;
  enqueue: (queue: RockJobQueue, data?: Record<string, unknown>, options?: SendOptions) => Promise<string | null>;
  stop: () => Promise<void>;
};

export type StartJobRunnerOptions = {
  connectionString?: string;
  intervalMs?: number;
  outboxLimit?: number;
  webhookLimit?: number;
  notificationLimit?: number;
  supervise?: boolean;
  scheduleTicks?: boolean;
  renewalIntervalMs?: number;
  syncIntervalMs?: number;
  stopTimeoutMs?: number;
};

/**
 * Starts the pg-boss worker runner under rock_app.
 * Uses singletonKey on periodic enqueue ticks so multi-instance deployments do not pile up duplicate work.
 */
export async function startJobRunner(db: Db, options: StartJobRunnerOptions = {}): Promise<JobRunner> {
  const connectionString = options.connectionString ?? appDbUrl(process.env.ROCK_DB ?? 'rock_mvp');
  const intervalMs = Math.max(1000, options.intervalMs ?? 15_000);
  const outboxLimit = Math.min(Math.max(Math.trunc(options.outboxLimit ?? 100), 1), 500);
  const webhookLimit = Math.min(Math.max(Math.trunc(options.webhookLimit ?? 50), 1), 200);
  const notificationLimit = Math.min(Math.max(Math.trunc(options.notificationLimit ?? 50), 1), 200);

  const boss = new PgBoss({
    connectionString,
    schema: ROCK_JOB_SCHEMA,
    migrate: false,
    createSchema: false,
    supervise: options.supervise ?? true,
    schedule: false,
    persistQueueStats: false,
    max: 4,
  });
  boss.on('error', (err) => {
    logServerError(newErrorId(), 'pgboss.runtime', err);
  });

  await boss.start();

  const enqueue = (queue: RockJobQueue, data: Record<string, unknown> = {}, sendOpts?: SendOptions) =>
    boss.send(queue, data, sendOpts);

  await boss.work('rock.outbox.dispatch', { batchSize: 1 }, async (jobs) => {
    let totalProcessed = 0;
    let totalFailed = 0;
    let allSucceeded = true;
    for (const job of jobs) {
      const payload = (job.data ?? {}) as { limit?: number };
      const limit = Number.isInteger(payload.limit) && payload.limit! >= 1 ? Math.min(payload.limit!, 500) : outboxLimit;
      const res = await dispatchOutbox(db, { limit });
      totalProcessed += res.processed;
      totalFailed += res.failed;
      if (res.failed > 0) allSucceeded = false;
      // Chain webhook delivery and external notification delivery immediately after outbox claims new rows.
      await boss.send('rock.webhook.deliver', { limit: webhookLimit }, { singletonKey: 'rock.webhook.deliver' }).catch((e) => {
        logServerError(newErrorId(), 'pgboss.enqueue_webhook', e);
      });
      await boss.send('rock.notification.send', { limit: notificationLimit }, { singletonKey: 'rock.notification.send' }).catch((e) => {
        logServerError(newErrorId(), 'pgboss.enqueue_notification', e);
      });
    }
    return { ok: allSucceeded, processed: totalProcessed, failed: totalFailed };
  });

  await boss.work('rock.webhook.deliver', { batchSize: 1 }, async (jobs) => {
    let delivered = 0;
    let failed = 0;
    let pending = 0;
    let workerErrors = 0;
    for (const job of jobs) {
      const payload = (job.data ?? {}) as { limit?: number };
      const limit = Number.isInteger(payload.limit) && payload.limit! >= 1 ? Math.min(payload.limit!, 200) : webhookLimit;
      const res = await deliverWebhookDeliveries(db, { limit });
      delivered += res.delivered;
      failed += res.failed;
      pending += res.pending;
      workerErrors += res.workerErrors;
    }
    const ok = workerErrors === 0;
    if (ok) recordWorkerSuccess('webhook');
    return { ok, delivered, failed, pending, workerErrors };
  });

  await boss.work('rock.notification.send', { batchSize: 1 }, async (jobs) => {
    let unknownErrors = 0;
    for (const job of jobs) {
      const payload = (job.data ?? {}) as { limit?: number };
      const limit = Number.isInteger(payload.limit) && payload.limit! >= 1 ? Math.min(payload.limit!, 200) : notificationLimit;
      const res = await notificationJobHandler(db, limit);
      if (res && typeof res === 'object' && 'unknown' in res) {
        const val = Number((res as { unknown?: unknown }).unknown);
        if (Number.isFinite(val) && val > 0) unknownErrors += val;
      }
    }
    const ok = unknownErrors === 0;
    if (ok) recordWorkerSuccess('notification');
    return { ok, unknown: unknownErrors };
  });

  await boss.work('rock.renewal.check', { batchSize: 1 }, async () => {
    const res = await processContractRenewalAlerts(db);
    return { ok: res.errors === 0, tenants: res.tenants, transitioned: res.transitioned, alertsSent: res.alertsSent, errors: res.errors };
  });

  await boss.work('rock.sync.poll', { batchSize: 1 }, async () => {
    const res = await processScheduledExternalSyncs(db);
    return { ok: res.errors === 0, tenants: res.tenants, synced: res.synced, reauthRequired: res.reauthRequired, errors: res.errors };
  });

  let timer: NodeJS.Timeout | null = null;
  if (options.scheduleTicks !== false) {
    const renewalIntervalMs = Math.max(60_000, options.renewalIntervalMs ?? 3_600_000);
    const syncIntervalMs = Math.max(60_000, options.syncIntervalMs ?? 300_000);
    let lastRenewalTickMs = 0;
    let lastSyncTickMs = 0;
    const tick = () => {
      void boss.send('rock.outbox.dispatch', { limit: outboxLimit }, { singletonKey: 'rock.outbox.dispatch' }).catch((e) => {
        logServerError(newErrorId(), 'pgboss.tick_outbox', e);
      });
      const now = Date.now();
      if (now - lastRenewalTickMs >= renewalIntervalMs) {
        lastRenewalTickMs = now;
        void boss.send('rock.renewal.check', {}, { singletonKey: 'rock.renewal.check' }).catch((e) => {
          logServerError(newErrorId(), 'pgboss.tick_renewal', e);
        });
      }
      if (now - lastSyncTickMs >= syncIntervalMs) {
        lastSyncTickMs = now;
        void boss.send('rock.sync.poll', {}, { singletonKey: 'rock.sync.poll' }).catch((e) => {
          logServerError(newErrorId(), 'pgboss.tick_sync', e);
        });
      }
    };
    tick();
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
  }

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    await boss.stop({ graceful: true, timeout: options.stopTimeoutMs ?? 30_000 });
  };

  return { boss, enqueue, stop };
}
