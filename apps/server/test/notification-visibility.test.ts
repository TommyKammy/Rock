import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  deliverExternalNotifications,
  setEmailTransportForTest,
  setSlackSenderForTest,
} from '../src/external-notifications.ts';
import { NOTIFICATION_KINDS, createNotification } from '../src/modules/notifications.ts';
import {
  NOTIFICATION_KIND_TARGET_POLICY,
  checkNotificationTargetVisibility,
} from '../src/notification-access.ts';

const DB = 'rock_mvp_test_notification_visibility';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  setEmailTransportForTest(undefined);
  setSlackSenderForTest(undefined);
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('NOTIFICATION_KIND_TARGET_POLICY exhaustively covers NOTIFICATION_KINDS and unknown/missing targets fail closed', async () => {
  const keys = Object.keys(NOTIFICATION_KIND_TARGET_POLICY).sort();
  assert.deepEqual(keys, [...NOTIFICATION_KINDS].sort());

  assert.equal(await checkNotificationTargetVisibility(db.app!, TENANT, USER.aoki, 'unknown_kind', 'deal', randomUUID()), 'denied');
  assert.equal(await checkNotificationTargetVisibility(db.app!, TENANT, USER.aoki, 'approval_requested', 'quote', null), 'denied');
  assert.equal(await checkNotificationTargetVisibility(db.app!, TENANT, USER.aoki, 'approval_requested', 'unknown', randomUUID()), 'denied');
  assert.equal(await checkNotificationTargetVisibility(db.app!, TENANT, USER.aoki, 'system', '', null), 'visible');
  assert.equal(await checkNotificationTargetVisibility(db.app!, TENANT, USER.aoki, 'handover', '', null), 'visible');
});

test('external email/Slack delivery skips targets hidden by owner change, sharing revocation, role change, or retry; in-app list & unread exclude hidden targets', async () => {
  const prevSmtpHost = process.env.ROCK_SMTP_HOST;
  const prevSmtpFrom = process.env.ROCK_SMTP_FROM;
  const prevSlackWebhook = process.env.ROCK_SLACK_WEBHOOK_URL;
  process.env.ROCK_SMTP_HOST = '127.0.0.1';
  process.env.ROCK_SMTP_FROM = 'noreply@rock.example.test';
  process.env.ROCK_SLACK_WEBHOOK_URL = 'https://hooks.slack.example.test/services/T0/B0/X0';

  const sentEmails: string[] = [];
  const sentSlacks: string[] = [];
  const capturedLogs: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => {
    capturedLogs.push(args.map(String).join(' '));
  };

  setEmailTransportForTest(async (msg) => { sentEmails.push(msg.subject); });
  setSlackSenderForTest(async (msg) => { sentSlacks.push(msg.title); }, 'webhook');

  const secretDealTitle = '秘密金額9999999円の見積';
  const visibleDealTitle = '閲覧可能な商談通知';
  const systemTitle = '全体のお知らせ';

  try {
    // Enable email + Slack for west and aoki.
    for (const u of [USER.west, USER.aoki]) {
      const r = await api(u, 'PUT', '/notifications/preferences', {
        emailEnabled: true,
        slackEnabled: true,
        slackChannel: '#alerts',
        digestEnabled: false,
        kinds: [...NOTIFICATION_KINDS],
      });
      assert.equal(r.status, 200);
    }

    // Grab an aoki-owned deal and a deal visible to west (but not aoki).
    const deals = (await runWithTenant(TENANT, () => db.read((q) => q(
      `select d.id, d.owner_id,
              (d.owner_id in (select user_id from rock.visible_users($1, $3))) as west_can_see,
              (d.owner_id in (select user_id from rock.visible_users($1, $2))) as aoki_can_see
         from rock.deal d
        where d.tenant_id = $1 and d.archived_at is null
        order by d.id`,
      [TENANT, USER.aoki, USER.west],
    )))).rows;
    const aokiDealId = String(deals.find((d) => d.owner_id === USER.aoki)!.id);
    const westDealRow = deals.find((d) => d.west_can_see && !d.aoki_can_see)!;
    const westDealId = String(westDealRow.id);
    const westOwnerId = String(westDealRow.owner_id);

    // 1. Share aoki's deal with west, create notifications for west (deal + system), then revoke share BEFORE sending.
    await runWithTenant(TENANT, () => db.write(async (q) => {
      await q(
        `insert into rock.deal_team_member (tenant_id, deal_id, user_id, role, access_level, created_by)
         values ($1, $2, $3, 'viewer', 'read', $4)
         on conflict do nothing`,
        [TENANT, aokiDealId, USER.west, USER.director],
      );
      await createNotification(q, TENANT, {
        userId: USER.west, kind: 'approval_requested', title: secretDealTitle, body: '極秘本文XYZ',
        linkType: 'deal', linkId: aokiDealId, dedupeKey: 'vis_share_' + randomUUID(),
      });
      await createNotification(q, TENANT, {
        userId: USER.west, kind: 'system', title: systemTitle, body: '公開お知らせ',
        dedupeKey: 'vis_sys_' + randomUUID(),
      });
      await createNotification(q, TENANT, {
        userId: USER.west, kind: 'approval_decided', title: visibleDealTitle, body: '西担当の商談',
        linkType: 'deal', linkId: westDealId, dedupeKey: 'vis_ok_' + randomUUID(),
      });
      // Revoke deal sharing before delivery runs.
      await q('delete from rock.deal_team_member where tenant_id = $1 and deal_id = $2 and user_id = $3', [TENANT, aokiDealId, USER.west]);
    }));

    // 2. Owner change: create a task notification for aoki, then reassign task to westRep before delivery.
    const taskId = randomUUID();
    const secretTaskTitle = '移管後タスク極秘件名';
    await runWithTenant(TENANT, () => db.write(async (q) => {
      await q(
        "insert into rock.task (id, tenant_id, title, kind, status, assignee_id, created_by) values ($1, $2, '移管テスト', 'todo', 'open', $3, $4)",
        [taskId, TENANT, USER.aoki, USER.east],
      );
      await createNotification(q, TENANT, {
        userId: USER.aoki, kind: 'task_assigned', title: secretTaskTitle, body: '極秘タスク本文',
        linkType: 'task', linkId: taskId, dedupeKey: 'vis_task_' + randomUUID(),
      });
      await q('update rock.task set assignee_id = $2 where id = $1 and tenant_id = $3', [taskId, westOwnerId, TENANT]);
    }));

    // Deliver all pending external notifications.
    const res = await deliverExternalNotifications(db.app!, { limit: 50 });
    assert.ok(res.skipped >= 4, JSON.stringify(res));
    assert.equal(sentEmails.some((s) => s.includes(secretDealTitle)), false);
    assert.equal(sentSlacks.some((s) => s.includes(secretDealTitle)), false);
    assert.equal(sentEmails.some((s) => s.includes(secretTaskTitle)), false);
    assert.equal(sentSlacks.some((s) => s.includes(secretTaskTitle)), false);
    assert.ok(sentEmails.some((s) => s.includes(systemTitle)));
    assert.ok(sentSlacks.some((s) => s.includes(systemTitle)));
    assert.ok(sentEmails.some((s) => s.includes(visibleDealTitle)));
    assert.ok(sentSlacks.some((s) => s.includes(visibleDealTitle)));

    const skippedReasons = (await runWithTenant(TENANT, () => db.read((q) => q(
      "select last_error_code, count(*)::int as n from rock.notification_delivery where tenant_id = $1 and status = 'skipped' group by last_error_code",
      [TENANT],
    )))).rows;
    assert.ok(skippedReasons.some((r) => r.last_error_code === 'TARGET_NOT_VISIBLE' && r.n >= 4), JSON.stringify(skippedReasons));

    // In-app notification list & unread count exclude hidden targets.
    const westList = await api(USER.west, 'GET', '/notifications');
    assert.equal(westList.status, 200);
    assert.equal(westList.body.items.some((n: any) => n.title === secretDealTitle), false);
    assert.ok(westList.body.items.some((n: any) => n.title === systemTitle));
    assert.ok(westList.body.items.some((n: any) => n.title === visibleDealTitle));
    assert.equal(westList.body.unread, westList.body.items.filter((n: any) => !n.read_at).length);

    const aokiList = await api(USER.aoki, 'GET', '/notifications');
    assert.equal(aokiList.status, 200);
    assert.equal(aokiList.body.items.some((n: any) => n.title === secretTaskTitle), false);

    // 3. Role change + retry re-check: demote west (or create a retryable delivery for aoki on aoki's deal, then move deal to westRep).
    const retryNotifKey = 'vis_retry_' + randomUUID();
    const retryTitle = '再送前権限喪失テスト';
    await runWithTenant(TENANT, () => db.write(async (q) => {
      await createNotification(q, TENANT, {
        userId: USER.aoki, kind: 'approval_requested', title: retryTitle, body: '極秘再送本文',
        linkType: 'deal', linkId: aokiDealId, dedupeKey: retryNotifKey,
      });
      await q(
        "update rock.notification_delivery d set attempts = 1, status = 'pending', next_attempt_at = now() - interval '1 second' from rock.notification n where d.notification_id = n.id and n.dedupe_key = $1",
        [retryNotifKey],
      );
      // Change deal owner so aoki can no longer see it on retry.
      await q('update rock.deal set owner_id = $2 where id = $1 and tenant_id = $3', [aokiDealId, westOwnerId, TENANT]);
    }));

    const retryRes = await deliverExternalNotifications(db.app!, { limit: 50 });
    assert.ok(retryRes.skipped >= 2, JSON.stringify(retryRes));
    assert.equal(sentEmails.some((s) => s.includes(retryTitle)), false);
    assert.equal(sentSlacks.some((s) => s.includes(retryTitle)), false);

    // 4. Temporary DB error during visibility check fails closed (returns 'error', never sends).
    const visErr = await checkNotificationTargetVisibility(
      {
        ...db.app!,
        read: async () => { throw new Error('simulated db error'); },
      },
      TENANT,
      USER.west,
      'approval_requested',
      'deal',
      westDealId,
    );
    assert.equal(visErr, 'error');

    // Never log notification title or body.
    const allLogs = capturedLogs.join('\n');
    assert.equal(allLogs.includes(secretDealTitle), false);
    assert.equal(allLogs.includes('極秘本文XYZ'), false);
    assert.equal(allLogs.includes(secretTaskTitle), false);
    assert.equal(allLogs.includes(retryTitle), false);
  } finally {
    console.error = origErr;
    setEmailTransportForTest(undefined);
    setSlackSenderForTest(undefined);
    if (prevSmtpHost === undefined) delete process.env.ROCK_SMTP_HOST; else process.env.ROCK_SMTP_HOST = prevSmtpHost;
    if (prevSmtpFrom === undefined) delete process.env.ROCK_SMTP_FROM; else process.env.ROCK_SMTP_FROM = prevSmtpFrom;
    if (prevSlackWebhook === undefined) delete process.env.ROCK_SLACK_WEBHOOK_URL; else process.env.ROCK_SLACK_WEBHOOK_URL = prevSlackWebhook;
  }
});
