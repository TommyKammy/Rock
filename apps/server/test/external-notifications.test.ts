import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { appDbUrl, openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  deliverExternalNotifications,
  postSlackWebhook,
  renderNotificationEmail,
  setEmailTransportForTest,
  setSlackSenderForTest,
  type EmailMessage,
  type SlackMessage,
} from '../src/external-notifications.ts';
import { startJobRunner } from '../src/jobs.ts';
import { createNotification } from '../src/modules/notifications.ts';

const DB = 'rock_mvp_test_external_notifications';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
let redirectServer: http.Server;
let redirectPort = 0;
let targetHits = 0;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);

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

test('notification preferences default OFF, validate strictly, audit updates, and isolate users', async () => {
  const def = await api(USER.aoki, 'GET', '/notifications/preferences');
  assert.equal(def.status, 200);
  assert.equal(def.body.emailEnabled, false);
  assert.equal(def.body.slackEnabled, false);
  assert.equal(def.body.slackChannel, '');

  // Reject invalid slack channel, unknown kind, and extra keys.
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
  assert.equal(audits, 1);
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
});

test('createNotification enqueues only opted-in channels/kinds; fail-closed skip when unconfigured; deliver via email/Slack and pg-boss', async () => {
  // Ensure Aoki has email+slack enabled for task_assigned only (from test 1).
  await runWithTenant(TENANT, () => db.write(async (q) => {
    // Non-matching kind creates NO external deliveries.
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'system', title: 'Ignored kind', body: 'No external send', dedupeKey: 'ext-test-ignored',
    });
    // Matching kind creates both email & slack pending rows.
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Task Assigned <test>', body: 'Check deal', dedupeKey: 'ext-test-match-1',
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
  setSlackSenderForTest(async (m) => { sentSlacks.push(m); });

  await runWithTenant(TENANT, () => db.write(async (q) => {
    await createNotification(q, TENANT, {
      userId: USER.aoki, kind: 'task_assigned', title: 'Task Assigned 2', body: '<b>Safe</b>', dedupeKey: 'ext-test-match-2',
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
  }
});
