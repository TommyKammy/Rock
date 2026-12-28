import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { appDbUrl, openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  deliverExternalNotifications,
  escapeSlackMrkdwn,
  isValidEmailAddress,
  MAX_DELIVERY_ATTEMPTS,
  postSlackWebhook,
  reconcileStaleSendingDeliveries,
  renderNotificationEmail,
  setAfterSendBeforeCommitForTest,
  setEmailTransportForTest,
  setSlackSenderForTest,
  type EmailMessage,
  type SlackMessage,
} from '../src/external-notifications.ts';
import { startJobRunner } from '../src/jobs.ts';
import { createNotification } from '../src/modules/notifications.ts';
import { startOutboxWorker } from '../src/outbox.ts';

const DB = 'rock_mvp_test_external_notifications';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
let redirectServer: http.Server;
let redirectPort = 0;
let targetHits = 0;
let aokiTaskId = '';

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
  aokiTaskId = randomUUID();
  await runWithTenant(TENANT, () => db.write((q) => q(
    "insert into rock.task (id, tenant_id, title, kind, status, assignee_id, created_by) values ($1, $2, '通知テスト用タスク', 'todo', 'open', $3, $4)",
    [aokiTaskId, TENANT, USER.aoki, USER.east],
  )));

  redirectServer = http.createServer((req, res) => {
    if (req.url === '/target') {
      targetHits += 1;
      res.writeHead(200);
      res.end('nope');
      return;
    }
    res.writeHead(302, { location: `http://127.0.0.1:${redirectPort}/target` });
    res.end('redirect');
  });
  await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
  redirectPort = (redirectServer.address() as any).port;
});

after(async () => {
  setEmailTransportForTest(undefined);
  setSlackSenderForTest(undefined);
  setAfterSendBeforeCommitForTest(undefined);
  await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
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

async function clearDeliveries() {
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await q('delete from rock.notification_delivery where tenant_id = $1', [TENANT]);
    await q('delete from rock.notification_preference where tenant_id = $1', [TENANT]);
  }));
}

test('notification preferences default OFF, validate strictly (incl. bot channel requirement), audit updates, and isolate users', async () => {
  await clearDeliveries();
  setSlackSenderForTest(undefined, 'bot');
  try {
    const def = await api(USER.aoki, 'GET', '/notifications/preferences');
    assert.equal(def.status, 200);
    assert.equal(def.body.emailEnabled, false);
    assert.equal(def.body.slackEnabled, false);
    assert.equal(def.body.slackChannel, '');
    assert.equal(def.body.slackMode, 'bot');

    // Reject missing channel in bot mode, invalid slack channel, unknown kind, and extra keys.
    assert.equal((await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: false, slackEnabled: true, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
    })).status, 422);
    assert.equal((await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: true, slackChannel: 'bad channel!', digestEnabled: false, kinds: ['task_assigned'],
    })).status, 422);
    assert.equal((await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['unknown_kind'],
    })).status, 422);
    assert.equal((await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'], extra: 1,
    })).status, 422);

    const saved = await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: true, slackChannel: '#sales-alerts', digestEnabled: true, kinds: ['task_assigned', 'approval_decided'],
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.emailEnabled, true);
    assert.equal(saved.body.slackEnabled, true);
    assert.equal(saved.body.slackChannel, '#sales-alerts');
    assert.deepEqual(saved.body.kinds, ['task_assigned', 'approval_decided']);

    // Another user's preferences remain default OFF.
    const other = await api(USER.east, 'GET', '/notifications/preferences');
    assert.equal(other.body.emailEnabled, false);
    assert.equal(other.body.slackEnabled, false);

    const audits = (await db.read((q) => q(
      "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'notification_preference.update' and object_id = $2",
      [TENANT, USER.aoki],
    ))).rows[0].n;
    assert.ok(audits >= 1);
  } finally {
    setSlackSenderForTest(undefined);
  }
});

test('renderNotificationEmail HTML-escapes untrusted text and postSlackWebhook blocks redirects and private IPs', async () => {
  const rendered = renderNotificationEmail('Test <script>alert(1)</script>', 'Body "quoted" & <b>bold</b>', 'task_assigned');
  assert.equal(rendered.html.includes('<script>'), false);
  assert.equal(rendered.html.includes('&lt;script&gt;'), true);
  assert.equal(rendered.html.includes('&quot;quoted&quot;'), true);
  assert.equal(rendered.html.includes('&amp;'), true);

  targetHits = 0;
  await assert.rejects(
    () => postSlackWebhook(`http://127.0.0.1:${redirectPort}/hook`, { text: 'hello' }),
    /redirect_not_allowed|SLACK_WEBHOOK_REDIRECT_REJECTED/i,
  );
  assert.equal(targetHits, 0);

  await assert.rejects(
    () => postSlackWebhook('https://10.0.0.1/slack-hook', { text: 'hello' }),
    /unsafe_provider_host|private|loopback|blocked|not allowed/i,
  );

  // Unknown ROCK_ENV must fail closed as production and reject http://127.0.0.1 webhooks.
  const prevEnv = process.env.ROCK_ENV;
  process.env.ROCK_ENV = 'staging_unknown';
  try {
    await assert.rejects(
      () => postSlackWebhook(`http://127.0.0.1:${redirectPort}/hook`, { text: 'hello' }),
      /SLACK_WEBHOOK_PROTOCOL_REJECTED/,
    );
  } finally {
    if (prevEnv === undefined) delete process.env.ROCK_ENV; else process.env.ROCK_ENV = prevEnv;
  }

  // Slack mrkdwn escaping neutralizes special mentions and spoofed links.
  assert.equal(escapeSlackMrkdwn('<!channel> <@U123> <https://evil.test|ok> & more'), '&lt;!channel&gt; &lt;@U123&gt; &lt;https://evil.test|ok&gt; &amp; more');
});

test('createNotification enqueues only opted-in channels/kinds; fail-closed skip when unconfigured; deliver via email/Slack and pg-boss', async () => {
  await clearDeliveries();
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: true, slackEnabled: true, slackChannel: '#sales-alerts', digestEnabled: false, kinds: ['task_assigned', 'approval_decided'],
  });

  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'system', title: 'Ignored kind', body: 'No external send', dedupeKey: 'ext-test-ignored',
    });
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Task Assigned <test>', body: 'Check deal', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-match-1',
    });
  }));

  let rows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.channel).sort(), ['email', 'slack']);
  assert.ok(rows.every((r) => r.status === 'pending'));

  // 1. Unconfigured SMTP & Slack -> fail-closed 'skipped'.
  setEmailTransportForTest(undefined);
  setSlackSenderForTest(undefined);
  const prevHost = process.env.ROCK_SMTP_HOST;
  const prevFrom = process.env.ROCK_SMTP_FROM;
  const prevBot = process.env.ROCK_SLACK_BOT_TOKEN;
  const prevHook = process.env.ROCK_SLACK_WEBHOOK_URL;
  delete process.env.ROCK_SMTP_HOST;
  delete process.env.ROCK_SMTP_FROM;
  delete process.env.ROCK_SLACK_BOT_TOKEN;
  delete process.env.ROCK_SLACK_WEBHOOK_URL;
  try {
    const res = await deliverExternalNotifications(db.app!);
    assert.equal(res.skipped, 2);
    assert.equal(res.sent, 0);
  } finally {
    if (prevHost !== undefined) process.env.ROCK_SMTP_HOST = prevHost;
    if (prevFrom !== undefined) process.env.ROCK_SMTP_FROM = prevFrom;
    if (prevBot !== undefined) process.env.ROCK_SLACK_BOT_TOKEN = prevBot;
    if (prevHook !== undefined) process.env.ROCK_SLACK_WEBHOOK_URL = prevHook;
  }

  rows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
  assert.equal(rows.find((r) => r.channel === 'email')?.lastErrorCode, 'SMTP_NOT_CONFIGURED');
  assert.equal(rows.find((r) => r.channel === 'slack')?.lastErrorCode, 'SLACK_NOT_CONFIGURED');

  // 2. Configured test transports -> delivered end-to-end through pg-boss rock.notification.send under rock_app.
  const sentEmails: EmailMessage[] = [];
  const sentSlacks: SlackMessage[] = [];
  setEmailTransportForTest(async (m) => { sentEmails.push(m); });
  setSlackSenderForTest(async (m) => { sentSlacks.push(m); }, 'bot');

  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Task Assigned 2', body: '<b>Safe</b>', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-match-2',
    });
  }));

  const runner = await startJobRunner(db.app!, {
    connectionString: appDbUrl(DB),
    scheduleTicks: false,
    supervise: true,
  });
  try {
    await runner.enqueue('rock.notification.send', { limit: 20 }, { singletonKey: 'ext-test-notify' });
    const deadline = Date.now() + 8000;
    for (;;) {
      if (sentEmails.length === 1 && sentSlacks.length === 1) break;
      if (Date.now() > deadline) throw new Error('Timed out waiting for pg-boss external notifications');
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(sentEmails[0].html.includes('<b>'), false);
    assert.equal(sentEmails[0].html.includes('&lt;b&gt;'), true);
    assert.equal(sentSlacks[0].channel, '#sales-alerts');
  } finally {
    await runner.stop();
    setEmailTransportForTest(undefined);
    setSlackSenderForTest(undefined);
  }
});

test('post-send DB failure marks unknown without resending', async () => {
  await clearDeliveries();
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
  });
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'DB failure test', body: 'Once only', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-post-send-db',
    });
  }));

  let sendCount = 0;
  setEmailTransportForTest(async () => { sendCount += 1; });
  setAfterSendBeforeCommitForTest(async () => { throw new Error('simulated DB commit failure'); });
  try {
    const first = await deliverExternalNotifications(db.app!);
    assert.equal(first.unknown, 1);
    assert.equal(first.sent, 0);
    assert.equal(sendCount, 1);

    // Next run must NOT resend the 'unknown' row.
    setAfterSendBeforeCommitForTest(undefined);
    const second = await deliverExternalNotifications(db.app!);
    assert.equal(second.sent, 0);
    assert.equal(second.unknown, 0);
    assert.equal(sendCount, 1);

    const rows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
    assert.equal(rows[0].status, 'unknown');
    assert.equal(rows[0].lastErrorCode, 'POST_SEND_DB_FAILED');
  } finally {
    setEmailTransportForTest(undefined);
    setAfterSendBeforeCommitForTest(undefined);
  }
});

test('opting out skips already queued deliveries both immediately and at delivery time', async () => {
  await clearDeliveries();
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
  });
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Opt out test', body: 'Should skip', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-optout-1',
    });
  }));

  // Turning off email cancels pending row immediately.
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: false, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
  });
  let rows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
  assert.equal(rows[0].status, 'skipped');
  assert.equal(rows[0].lastErrorCode, 'PREFERENCE_DISABLED');

  // Even if a pending row exists while preference is disabled in DB, delivery-time check skips it.
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
  });
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Opt out test 2', body: 'Should skip at send', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-optout-2',
    });
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Opt out mid-batch 1', body: 'First sends', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-optout-mid-1',
    });
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Opt out mid-batch 2', body: 'Second skips', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-optout-mid-2',
    });
  }));
  let sendCount = 0;
  setEmailTransportForTest(async () => {
    sendCount += 1;
    // Simulate opting out while the first message of a batch is being delivered.
    await runWithTenant(TENANT, () => db.write((q) => q(
      'update rock.notification_preference set email_enabled = false where tenant_id = $1 and user_id = $2',
      [TENANT, USER.aoki],
    )));
  });
  try {
    const res = await deliverExternalNotifications(db.app!);
    assert.equal(sendCount, 1);
    assert.equal(res.sent, 1);
    assert.equal(res.skipped, 2);
  } finally {
    setEmailTransportForTest(undefined);
  }
});

test('transient send failure applies exponential backoff and stops after MAX_DELIVERY_ATTEMPTS', async () => {
  await clearDeliveries();
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
  });
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Backoff test', body: 'Retry', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-backoff',
    });
  }));

  let calls = 0;
  setEmailTransportForTest(async () => {
    calls += 1;
    throw new Error('smtp temporary error');
  });
  const expectedDelays = [30, 60, 120, 240];
  try {
    const r1 = await deliverExternalNotifications(db.app!);
    assert.equal(r1.failed, 1);
    assert.equal(calls, 1);
    const d1 = (await runWithTenant(TENANT, () => db.read((q) => q(
      'select extract(epoch from (next_attempt_at - updated_at))::float as sec from rock.notification_delivery where tenant_id = $1',
      [TENANT],
    )))).rows[0].sec;
    assert.ok(Math.abs(d1 - expectedDelays[0]) < 5, `expected ~${expectedDelays[0]}s backoff, got ${d1}s`);

    // Immediate rerun must respect next_attempt_at backoff and NOT retry yet.
    const rImmediate = await deliverExternalNotifications(db.app!);
    assert.equal(rImmediate.failed, 0);
    assert.equal(calls, 1);

    // Advance next_attempt_at until MAX_DELIVERY_ATTEMPTS is reached, asserting 60s/120s/240s growth.
    for (let i = 2; i <= MAX_DELIVERY_ATTEMPTS; i += 1) {
      await runWithTenant(TENANT, () => db.write((q) => q(
        "update rock.notification_delivery set next_attempt_at = now() - interval '1 second' where tenant_id = $1 and status = 'pending'",
        [TENANT],
      )));
      const ri = await deliverExternalNotifications(db.app!);
      assert.equal(ri.failed, 1);
      assert.equal(calls, i);
      if (i < MAX_DELIVERY_ATTEMPTS) {
        const di = (await runWithTenant(TENANT, () => db.read((q) => q(
          'select extract(epoch from (next_attempt_at - updated_at))::float as sec from rock.notification_delivery where tenant_id = $1',
          [TENANT],
        )))).rows[0].sec;
        assert.ok(Math.abs(di - expectedDelays[i - 1]) < 5, `expected ~${expectedDelays[i - 1]}s backoff, got ${di}s`);
      }
    }

    const finalRows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
    assert.equal(finalRows[0].status, 'failed');
    assert.equal(finalRows[0].attempts, MAX_DELIVERY_ATTEMPTS);

    // Further runs must not retry a failed delivery.
    const rAfter = await deliverExternalNotifications(db.app!);
    assert.equal(rAfter.failed, 0);
    assert.equal(calls, MAX_DELIVERY_ATTEMPTS);
  } finally {
    setEmailTransportForTest(undefined);
  }
});

test('interval fallback worker delivers pending external notifications', async () => {
  await clearDeliveries();
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
  });
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Interval test', body: 'Fallback path', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-interval',
    });
  }));

  const sentEmails: EmailMessage[] = [];
  let releaseSend!: () => void;
  const sendStarted = new Promise<void>((resolve) => {
    setEmailTransportForTest(async (m) => {
      resolve();
      await new Promise<void>((r) => { releaseSend = r; });
      sentEmails.push(m);
    });
  });
  const stop = startOutboxWorker(db.app!, { intervalMs: 1000, stopTimeoutMs: 5000 });
  try {
    await Promise.race([
      sendStarted,
      new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error('Timed out waiting for interval delivery to start')), 5000);
        t.unref?.();
      }),
    ]);
    let stoppedResolved = false;
    const stopPromise = stop().then(() => { stoppedResolved = true; });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(stoppedResolved, false, 'stop() must wait for in-flight interval delivery');
    releaseSend();
    await stopPromise;
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].subject, '[Rock] Interval test');
  } finally {
    releaseSend?.();
    await stop();
    setEmailTransportForTest(undefined);
  }
});

test('stale sending deliveries converge to unknown without resending', async () => {
  await clearDeliveries();
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
  });
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Stale test', body: 'Abandoned', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-stale-sending',
    });
    await q(
      "update rock.notification_delivery set status = 'sending', attempts = 1, updated_at = now() - interval '600 seconds' where tenant_id = $1",
      [TENANT],
    );
  }));

  let sendCount = 0;
  setEmailTransportForTest(async () => { sendCount += 1; });
  try {
    const recovered = await reconcileStaleSendingDeliveries(db.app!);
    assert.equal(recovered, 1);
    const res = await deliverExternalNotifications(db.app!);
    assert.equal(res.sent, 0);
    assert.equal(sendCount, 0);
    const rows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
    assert.equal(rows[0].status, 'unknown');
    assert.equal(rows[0].lastErrorCode, 'STALE_SENDING_RECOVERED');
  } finally {
    setEmailTransportForTest(undefined);
  }

  // CAS guard: if a stale worker recovers a row to 'unknown' mid-flight, a delayed failure must NOT revert it to 'pending'.
  await clearDeliveries();
  await api(USER.aoki, 'PUT', '/notifications/preferences', {
    emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
  });
  await runWithTenant(TENANT, () => db.write((q) => createNotification(q, TENANT, {
    userId: USER.aoki, kind: 'task_assigned', title: 'CAS race test', body: 'Stale beats late fail', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'ext-test-cas-race',
  })));
  setEmailTransportForTest(async () => {
    await runWithTenant(TENANT, () => db.write((q) => q(
      "update rock.notification_delivery set status = 'unknown', last_error_code = 'STALE_SENDING_RECOVERED' where tenant_id = $1 and status = 'sending'",
      [TENANT],
    )));
    throw new Error('late send failure');
  });
  try {
    const raceRes = await deliverExternalNotifications(db.app!);
    assert.equal(raceRes.failed, 0);
    assert.equal(raceRes.unknown, 1);
    const rows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
    assert.equal(rows[0].status, 'unknown');
    assert.equal(rows[0].lastErrorCode, 'STALE_SENDING_RECOVERED');
  } finally {
    setEmailTransportForTest(undefined);
  }
});

type CapturedSmtpMessage = { mailFrom: string; rcptTo: string[]; data: string };

async function startTestSmtpServer(): Promise<{ port: number; messages: CapturedSmtpMessage[]; close: () => Promise<void> }> {
  const messages: CapturedSmtpMessage[] = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    let inData = false;
    let current: CapturedSmtpMessage = { mailFrom: '', rcptTo: [], data: '' };
    socket.write('220 rock-test.local ESMTP ready\r\n');

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) return;
          current.data = buffer.slice(0, endIdx).replace(/\r\n\.\./g, '\r\n.');
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          messages.push(current);
          current = { mailFrom: '', rcptTo: [], data: '' };
          socket.write('250 2.0.0 OK queued\r\n');
          continue;
        }
        const nl = buffer.indexOf('\r\n');
        if (nl === -1) return;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          socket.write('250-rock-test.local\r\n250 SIZE 10485760\r\n');
        } else if (upper.startsWith('HELO')) {
          socket.write('250 rock-test.local\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          current.mailFrom = line.slice(10).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          current.rcptTo.push(line.slice(8).trim());
          socket.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else if (upper === 'RSET') {
          current = { mailFrom: '', rcptTo: [], data: '' };
          socket.write('250 2.0.0 OK\r\n');
        } else if (upper === 'NOOP') {
          socket.write('250 2.0.0 OK\r\n');
        } else {
          socket.write('500 Command not recognized\r\n');
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    messages,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('isValidEmailAddress and real nodemailer 11 SMTP delivery enforce validation, retry on connect fail, and prevent resend on unknown', async () => {
  // Unit validation: single clean address allowed, header injection / lists / display names / comments / spaces rejected.
  assert.equal(isValidEmailAddress('aoki@rock.local'), true);
  assert.equal(isValidEmailAddress('user.name+tag@sub.example.co.jp'), true);
  assert.equal(isValidEmailAddress("o'brien@example.com"), true);
  assert.equal(isValidEmailAddress("user@o'brien.example.com"), false);
  assert.equal(isValidEmailAddress('"quoted"@example.com'), false);
  assert.equal(isValidEmailAddress(''), false);
  assert.equal(isValidEmailAddress('aoki@localhost'), false);
  assert.equal(isValidEmailAddress('aoki@rock.local\r\nBcc: evil@example.com'), false);
  assert.equal(isValidEmailAddress('a@example.com, b@example.com'), false);
  assert.equal(isValidEmailAddress('a@example.com; b@example.com'), false);
  assert.equal(isValidEmailAddress('Aoki <aoki@rock.local>'), false);
  assert.equal(isValidEmailAddress('aoki(comment)@rock.local'), false);
  assert.equal(isValidEmailAddress('aoki@rock.local @evil.com'), false);
  assert.equal(isValidEmailAddress('.leading@rock.local'), false);
  assert.equal(isValidEmailAddress('trailing.@rock.local'), false);
  assert.equal(isValidEmailAddress('double..dot@rock.local'), false);
  assert.equal(isValidEmailAddress(`${'a'.repeat(65)}@example.com`), false);
  assert.equal(isValidEmailAddress(`user@${'a'.repeat(250)}.com`), false);

  const renderedCtrl = renderNotificationEmail('Hello\r\nBcc: evil@example.com\x00World', '<b>body</b>', 'task_assigned');
  assert.equal(/[\x00-\x1f\x7f]/.test(renderedCtrl.subject), false);
  assert.equal(renderedCtrl.subject.includes('Hello Bcc:'), true);

  const smtp = await startTestSmtpServer();
  const prevEnv = {
    ROCK_SMTP_HOST: process.env.ROCK_SMTP_HOST,
    ROCK_SMTP_PORT: process.env.ROCK_SMTP_PORT,
    ROCK_SMTP_SECURE: process.env.ROCK_SMTP_SECURE,
    ROCK_SMTP_FROM: process.env.ROCK_SMTP_FROM,
    ROCK_SMTP_USER: process.env.ROCK_SMTP_USER,
    ROCK_SMTP_PASS: process.env.ROCK_SMTP_PASS,
  };
  const restoreEnv = () => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  const origEmail = (await db.read((q) => q('select email from rock.app_user where id = $1', [USER.aoki]))).rows[0].email as string;

  setEmailTransportForTest(undefined);
  setAfterSendBeforeCommitForTest(undefined);
  process.env.ROCK_SMTP_HOST = '127.0.0.1';
  process.env.ROCK_SMTP_PORT = String(smtp.port);
  process.env.ROCK_SMTP_SECURE = 'false';
  process.env.ROCK_SMTP_FROM = 'noreply@rock.local';
  delete process.env.ROCK_SMTP_USER;
  delete process.env.ROCK_SMTP_PASS;

  try {
    // 1. Successful real SMTP delivery.
    await clearDeliveries();
    await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
    });
    await runWithTenant(TENANT, () => db.write((q) => createNotification(q, TENANT, {
      userId: USER.aoki,
      kind: 'task_assigned',
      title: 'SMTP OK\r\nInjected: nope',
      body: '<script>alert(1)</script>',
      linkType: 'task',
      linkId: aokiTaskId,
      dedupeKey: 'smtp-real-ok',
    })));
    const okRes = await deliverExternalNotifications(db.app!);
    assert.equal(okRes.sent, 1);
    assert.equal(okRes.failed, 0);
    assert.equal(smtp.messages.length, 1);
    assert.equal(smtp.messages[0].mailFrom, '<noreply@rock.local>');
    assert.deepEqual(smtp.messages[0].rcptTo, [`<${origEmail}>`]);
    assert.match(smtp.messages[0].data, /^Subject: \[Rock\] SMTP OK Injected: nope\r?$/m);
    const htmlPart = smtp.messages[0].data.split(/Content-Type:\s*text\/html/i)[1] ?? '';
    assert.ok(htmlPart.length > 0, 'expected text/html part in SMTP payload');
    assert.equal(htmlPart.includes('<script>'), false);
    assert.equal(htmlPart.includes('&lt;script&gt;'), true);

    // 2. Post-send DB failure after real SMTP delivery marks 'unknown' and never resends.
    await clearDeliveries();
    await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
    });
    await runWithTenant(TENANT, () => db.write((q) => createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'SMTP Unknown', body: 'Once', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'smtp-real-unknown',
    })));
    setAfterSendBeforeCommitForTest(async () => { throw new Error('simulated post-send db failure'); });
    const unkRes = await deliverExternalNotifications(db.app!);
    setAfterSendBeforeCommitForTest(undefined);
    assert.equal(unkRes.unknown, 1);
    assert.equal(smtp.messages.length, 2);
    const unkRetry = await deliverExternalNotifications(db.app!);
    assert.equal(unkRetry.sent, 0);
    assert.equal(smtp.messages.length, 2);
    const unkRows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
    assert.equal(unkRows[0].status, 'unknown');
    assert.equal(unkRows[0].lastErrorCode, 'POST_SEND_DB_FAILED');

    // 3. Invalid recipient email in DB skips without touching SMTP.
    await clearDeliveries();
    await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
    });
    await db.write((q) => q('update rock.app_user set email = $1 where id = $2', ['bad@rock.local, evil@example.com', USER.aoki]));
    try {
      await runWithTenant(TENANT, () => db.write((q) => createNotification(q, TENANT, {
        userId: USER.aoki, kind: 'task_assigned', title: 'Bad Rcpt', body: 'Skip', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'smtp-bad-rcpt',
      })));
      const badRcptRes = await deliverExternalNotifications(db.app!);
      assert.equal(badRcptRes.skipped, 1);
      assert.equal(badRcptRes.sent, 0);
      assert.equal(smtp.messages.length, 2);
      const badRcptRows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
      assert.equal(badRcptRows[0].status, 'skipped');
      assert.equal(badRcptRows[0].lastErrorCode, 'EMAIL_RECIPIENT_INVALID');
    } finally {
      await db.write((q) => q('update rock.app_user set email = $1 where id = $2', [origEmail, USER.aoki]));
    }

    // 4. Invalid ROCK_SMTP_FROM fails closed without touching SMTP.
    await clearDeliveries();
    await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
    });
    await runWithTenant(TENANT, () => db.write((q) => createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Bad From', body: 'Skip', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'smtp-bad-from',
    })));
    process.env.ROCK_SMTP_FROM = 'bad sender <noreply@rock.local>';
    const badFromRes = await deliverExternalNotifications(db.app!);
    assert.equal(badFromRes.skipped, 1);
    assert.equal(smtp.messages.length, 2);
    const badFromRows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
    assert.equal(badFromRows[0].status, 'skipped');
    assert.equal(badFromRows[0].lastErrorCode, 'SMTP_NOT_CONFIGURED');

    // 5. Connection failure against closed loopback port marks pending retry with safe error code.
    process.env.ROCK_SMTP_FROM = 'noreply@rock.local';
    const closedPort = await new Promise<number>((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    process.env.ROCK_SMTP_PORT = String(closedPort);
    await clearDeliveries();
    await api(USER.aoki, 'PUT', '/notifications/preferences', {
      emailEnabled: true, slackEnabled: false, slackChannel: '', digestEnabled: false, kinds: ['task_assigned'],
    });
    await runWithTenant(TENANT, () => db.write((q) => createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'SMTP Down', body: 'Retry', linkType: 'task', linkId: aokiTaskId, dedupeKey: 'smtp-conn-fail',
    })));
    const failRes = await deliverExternalNotifications(db.app!);
    assert.equal(failRes.failed, 1);
    const failRows = (await api(USER.aoki, 'GET', '/notifications/deliveries')).body.items as any[];
    assert.equal(failRows[0].status, 'pending');
    assert.equal(failRows[0].attempts, 1);
    assert.ok(['EMAIL_CONNECTION_FAILED', 'EMAIL_SEND_FAILED'].includes(failRows[0].lastErrorCode), `unexpected code: ${failRows[0].lastErrorCode}`);
  } finally {
    setAfterSendBeforeCommitForTest(undefined);
    setEmailTransportForTest(undefined);
    restoreEnv();
    await smtp.close();
  }
});
