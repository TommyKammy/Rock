import { type Db, type Q, runWithTenant } from '@rock/db';
import { ownerVisiblePredicate } from './access.ts';
import { createNotification } from './modules/notifications.ts';
import { deliverWebhookDeliveries, enqueueWebhookDeliveries } from './modules/webhooks.ts';
import { logServerError, newErrorId } from './error-response.ts';
import { recordWorkerSuccess } from './ops-metrics.ts';

// Durable outbox dispatcher. Runs inside the least-privilege app role and processes each tenant inside its
// RLS context. Unknown event types are acknowledged (future workers may handle them); handler errors retry with backoff.
export type DispatchResult = { processed: number; failed: number; notifications: number };
type OutboxEvent = { id: number; tenant_id: string; event_type: string; aggregate_type: string; aggregate_id: string; payload: any; attempts: number };

const yen = (n: unknown) => Number(n ?? 0).toLocaleString('ja-JP') + '円';

async function notifyApprovalRequested(q: Q, tenantId: string, ev: OutboxEvent): Promise<number> {
  const approvalId = String(ev.payload?.approvalId ?? '');
  const row = (await q(
    `select q.id as quote_id, q.quote_number, q.title, q.total, d.owner_id, a.requested_by, a.status,
            a.step_no, a.total_steps, a.step1_decided_by, u.name as requester_name
       from rock.quote_approval a
       join rock.quote q on q.id = a.quote_id and q.tenant_id = a.tenant_id
       join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
       join rock.app_user u on u.id = a.requested_by and u.tenant_id = a.tenant_id
      where a.id = $2::uuid and a.tenant_id = $1`,
    [tenantId, approvalId],
  )).rows[0];
  if (!row) return 0;
  if (row.status !== 'pending' && row.status !== 'pending_dispatch') return 0;
  const stepNo = Number(ev.payload?.stepNo ?? row.step_no ?? 1);
  const totalSteps = Number(row.total_steps ?? 1);
  const isFinalStep = stepNo >= 2;
  // Managers/admins who can see the deal owner's rows (same rule as the approval inbox), excluding the requester.
  // For step >= 2 of multi-step approval, notify only eligible admins who did not approve step 1.
  const recipients = (await q(
    `select u.id from rock.app_user u join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id
      where u.tenant_id = $1 and u.active and u.id <> $2
        and (
          ($4::boolean and r.is_admin and ($5::uuid is null or u.id <> $5::uuid))
          or (not $4::boolean and (r.is_admin or exists (select 1 from rock.sales_role c where c.parent_id = u.role_id and c.tenant_id = u.tenant_id)))
        )
        and ${ownerVisiblePredicate('$3::uuid', '$1', 'u.id')}`,
    [tenantId, row.requested_by, row.owner_id, isFinalStep, row.step1_decided_by ?? null],
  )).rows;
  const stepLabel = totalSteps > 1 ? `（${stepNo}/${totalSteps}段階目）` : '';
  let created = 0;
  for (const u of recipients) {
    if (await createNotification(q, tenantId, {
      userId: u.id, kind: 'approval_requested', title: `値引き承認の依頼${stepLabel}: ` + row.quote_number + ' ' + row.title,
      body: row.requester_name + 'さんから ' + row.title + '（合計 ' + yen(row.total) + '）の承認依頼' + stepLabel + 'が届いています。見積画面の承認待ちから確認してください。',
      linkType: 'quote', linkId: row.quote_id, dedupeKey: 'approval_requested:' + approvalId + ':step' + stepNo,
    })) created += 1;
  }
  return created;
}

async function notifyApprovalDecided(q: Q, tenantId: string, ev: OutboxEvent): Promise<number> {
  const approvalId = String(ev.payload?.approvalId ?? '');
  const decision = String(ev.payload?.decision ?? '');
  const row = (await q(
    `select a.id as approval_id, a.requested_by, a.status, a.decision_note, q.id as quote_id, q.quote_number, q.title, q.total, u.name as decider_name
       from rock.quote_approval a
       join rock.quote q on q.id = a.quote_id and q.tenant_id = a.tenant_id
       join rock.app_user u on u.id = a.decided_by and u.tenant_id = a.tenant_id
      where a.id = $2::uuid and a.tenant_id = $1`,
    [tenantId, approvalId],
  )).rows[0];
  if (!row) return 0;
  const approved = decision === 'approved' || row.status === 'approved';
  const active = (await q('select 1 from rock.app_user where id = $1 and tenant_id = $2 and active', [row.requested_by, tenantId])).rowCount;
  if (!active) return 0;
  const note = row.decision_note ? ' コメント: ' + String(row.decision_note).slice(0, 300) : '';
  const ok = await createNotification(q, tenantId, {
    userId: row.requested_by, kind: 'approval_decided',
    title: (approved ? '見積が承認されました: ' : '見積が却下されました: ') + row.quote_number + ' ' + row.title,
    body: row.decider_name + 'さんが ' + row.title + '（合計 ' + yen(row.total) + '）を' + (approved ? '承認' : '却下') + 'しました。' + note,
    linkType: 'quote', linkId: row.quote_id, dedupeKey: 'approval_decided:' + approvalId,
  });
  return ok ? 1 : 0;
}

async function notifyTaskAssigned(q: Q, tenantId: string, ev: OutboxEvent): Promise<number> {
  const row = (await q(
    `select t.id, t.title, t.assignee_id, t.created_by, t.due_date, t.priority, u.name as assigner_name
       from rock.task t join rock.app_user u on u.id = t.created_by and u.tenant_id = t.tenant_id
       join rock.app_user a on a.id = t.assignee_id and a.tenant_id = t.tenant_id and a.active
      where t.id = $2::uuid and t.tenant_id = $1 and t.archived_at is null`,
    [tenantId, ev.aggregate_id],
  )).rows[0];
  if (!row || row.assignee_id === row.created_by) return 0;
  const due = row.due_date ? '期限: ' + row.due_date : '期限未設定';
  const ok = await createNotification(q, tenantId, {
    userId: row.assignee_id, kind: 'task_assigned', title: 'タスクが割り当てられました: ' + row.title,
    body: row.assigner_name + 'さんから割り当てられました（' + due + '）。タスク画面で確認してください。',
    linkType: 'task', linkId: row.id, dedupeKey: 'task_assigned:' + row.id,
  });
  return ok ? 1 : 0;
}

async function notifyHandover(q: Q, tenantId: string, ev: OutboxEvent): Promise<number> {
  const to = ev.payload?.toUserId; const counts = ev.payload?.counts ?? {};
  if (typeof to !== 'string') return 0;
  const parts = [['deals', '商談'], ['accounts', '取引先'], ['contacts', '担当者'], ['leads', 'リード'], ['tasks', '未完了タスク']]
    .filter(([k]) => Number(counts[k] ?? 0) > 0).map(([k, label]) => label + ' ' + Number(counts[k]) + '件');
  const ok = await createNotification(q, tenantId, {
    userId: to, kind: 'handover', title: '担当案件が移管されました',
    body: parts.length ? parts.join('・') + 'があなたに移管されました。' : '担当の移管が完了しました。',
    dedupeKey: 'handover:' + ev.id,
  });
  return ok ? 1 : 0;
}

async function handleEvent(q: Q, tenantId: string, ev: OutboxEvent): Promise<number> {
  switch (ev.event_type) {
    case 'quote.approval_requested': return notifyApprovalRequested(q, tenantId, ev);
    case 'quote.approval_decided': return notifyApprovalDecided(q, tenantId, ev);
    case 'task.created': return notifyTaskAssigned(q, tenantId, ev);
    case 'org.handover': return notifyHandover(q, tenantId, ev);
    default: return 0; // accepted and archived; no in-app notification for this event type
  }
}

async function createDueTaskNotifications(q: Q, tenantId: string): Promise<number> {
  const today = (await q('select current_date::text as d')).rows[0].d as string;
  const tasks = (await q(
    `select t.id, t.title, t.due_date, t.assignee_id from rock.task t join rock.app_user u on u.id = t.assignee_id and u.tenant_id = t.tenant_id
      where t.tenant_id = $1 and t.status = 'open' and t.archived_at is null and u.active and t.due_date <= current_date
        and not exists (select 1 from rock.notification n where n.tenant_id = t.tenant_id and n.user_id = t.assignee_id
          and n.dedupe_key = 'task_due:' || t.id::text || ':' || current_date::text)
      order by t.due_date desc, t.id limit 200`, [tenantId])).rows;
  let created = 0;
  for (const t of tasks) {
    const due = String(t.due_date); const overdue = due < today;
    const ok = await createNotification(q, tenantId, {
      userId: t.assignee_id, kind: 'task_due', title: (overdue ? '期限を過ぎたタスク: ' : '今日が期限のタスク: ') + t.title,
      body: '期限は ' + due + ' です。タスク画面で状況を確認してください。', linkType: 'task', linkId: t.id,
      dedupeKey: 'task_due:' + t.id + ':' + today,
    });
    if (ok) created += 1;
  }
  return created;
}

/** Processes pending outbox events and daily task-due reminders for every tenant. Safe to call repeatedly. */
export async function dispatchOutbox(db: Db, options: { limit?: number } = {}): Promise<DispatchResult> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 100), 1), 500);
  const tenants = (await db.read((q) => q('select id from rock.tenant order by id'))).rows.map((r) => r.id as string);
  let processed = 0; let failed = 0; let notifications = 0;
  for (const tenantId of tenants) {
    try {
      await runWithTenant(tenantId, async () => {
      const batch = await db.write(async (q) => {
        let p = 0, f = 0, n = 0;
        const events = (await q(
          `select * from rock.outbox_event where tenant_id = $1 and processed_at is null
             and (next_attempt_at is null or next_attempt_at <= now()) order by id limit $2 for update skip locked`,
          [tenantId, limit],
        )).rows as OutboxEvent[];
        for (const ev of events) {
          await q('savepoint outbox_event');
          try {
            n += await handleEvent(q, tenantId, ev);
            await enqueueWebhookDeliveries(q, tenantId, { event_type: ev.event_type, aggregate_type: ev.aggregate_type, aggregate_id: ev.aggregate_id, payload: ev.payload });
            await evaluateAutomationRules(q, tenantId, ev);
            await q('update rock.outbox_event set processed_at = now(), attempts = attempts + 1, last_error = null, next_attempt_at = null where id = $1 and tenant_id = $2', [ev.id, tenantId]);
            await q('release savepoint outbox_event'); p += 1;
          } catch (e) {
            await q('rollback to savepoint outbox_event');
            const msg = (e as Error).message ? String((e as Error).message).slice(0, 500) : 'outbox handler failed';
            await q("update rock.outbox_event set attempts = attempts + 1, last_error = $3, next_attempt_at = now() + make_interval(secs => least(21600, (60 * power(2, least(attempts, 9)))::int)) where id = $1 and tenant_id = $2", [ev.id, tenantId, msg]);
            f += 1;
          }
        }
        return { p, f, n };
      });
      processed += batch.p; failed += batch.f; notifications += batch.n;
      const due = await db.write((q) => createDueTaskNotifications(q, tenantId));
      notifications += due;
      });
    } catch (e) {
      failed += 1;
      logServerError(newErrorId(), 'outbox.worker.tenant', e, { tenantId });
    }
  }
  if (failed === 0) recordWorkerSuccess('outbox');
  return { processed, failed, notifications };
}

import { deliverExternalNotifications } from './external-notifications.ts';
import { evaluateAutomationRules } from './modules/automation.ts';
import { processContractRenewalAlerts } from './modules/contracts.ts';
import { processScheduledExternalSyncs } from './modules/external-sync.ts';

/** Starts a background polling worker for the lifetime of the server. Returns an async stop function that waits for the in-flight tick. */
export function startOutboxWorker(db: Db, options: { intervalMs?: number; renewalIntervalMs?: number; syncIntervalMs?: number; limit?: number; stopTimeoutMs?: number } = {}): () => Promise<void> {
  const intervalMs = Math.max(1000, options.intervalMs ?? 15000);
  const renewalIntervalMs = Math.max(60_000, options.renewalIntervalMs ?? 3_600_000);
  const syncIntervalMs = Math.max(60_000, options.syncIntervalMs ?? 300_000);
  const stopTimeoutMs = Math.max(1000, options.stopTimeoutMs ?? 10_000);
  let stopped = false;
  let running: Promise<void> | null = null;
  let syncRunning: Promise<void> | null = null;
  let lastRenewalMs = 0;
  let lastSyncMs = 0;
  const startSyncIfDue = () => {
    const now = Date.now();
    if (stopped || syncRunning || now - lastSyncMs < syncIntervalMs) return;
    lastSyncMs = now;
    syncRunning = processScheduledExternalSyncs(db)
      .then(() => undefined)
      .catch((e) => { logServerError(newErrorId(), 'outbox.worker.sync', e); })
      .finally(() => { syncRunning = null; });
  };
  const tick = async () => {
    startSyncIfDue();
    if (running || stopped) return;
    running = (async () => {
      try {
        await dispatchOutbox(db, { limit: options.limit ?? 100 });
        const webhookRes = await deliverWebhookDeliveries(db, { limit: 50 });
        if (webhookRes.workerErrors === 0) recordWorkerSuccess('webhook');
        const notifRes = await deliverExternalNotifications(db, { limit: 50 });
        if (notifRes.unknown === 0) recordWorkerSuccess('notification');
        const now = Date.now();
        if (now - lastRenewalMs >= renewalIntervalMs) {
          lastRenewalMs = now;
          await processContractRenewalAlerts(db);
        }
      }
      catch (e) { logServerError(newErrorId(), 'outbox.worker', e); }
      finally { running = null; }
    })();
    await running;
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, intervalMs);
  timer.unref?.();
  return async () => {
    stopped = true;
    clearInterval(timer);
    const pending = [running, syncRunning].filter((p): p is Promise<void> => p !== null);
    if (pending.length === 0) return;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, stopTimeoutMs);
        t.unref?.();
      }),
    ]);
  };
}
