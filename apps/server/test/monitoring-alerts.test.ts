import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { getSecurityAuditMetrics } from '../src/audit.ts';
import {
  DEFAULT_MONITOR_THRESHOLDS,
  emptyMonitorState,
  loadMonitorState,
  runMonitorCheck,
  sanitizeOwnerRole,
  saveMonitorState,
  sendAlertNotification,
  sendTestAlert,
  validateAlertWebhookUrl,
  type MonitorConfig,
} from '../src/monitor.ts';
import { recordHttp5xx, resetOpsMetricsForTest } from '../src/ops-metrics.ts';

const DB = 'rock_mvp_test_monitoring';
process.env.ROCK_DB = DB;
const MONITOR_TOKEN = 'test_monitor_token_at_least_32_chars_long';
const ALERT_SECRET = 'test_alert_hmac_secret_123456';

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
let rockServer: ReturnType<typeof serve> | null = null;
let rockPort = 0;
let alertServer: http.Server;
let alertPort = 0;
let redirectServer: http.Server;
let redirectPort = 0;
let redirectTargetHits = 0;
let receivedAlerts: Array<{ headers: http.IncomingHttpHeaders; body: string; json: any }> = [];
let tempDir = '';

function makeConfig(overrides: Partial<MonitorConfig> = {}): MonitorConfig {
  return {
    targetUrl: `http://127.0.0.1:${rockPort}`,
    monitorToken: MONITOR_TOKEN,
    alertWebhookUrl: `http://127.0.0.1:${alertPort}/alert`,
    alertSecret: ALERT_SECRET,
    allowedHosts: [],
    ownerRole: 'ops-oncall',
    environment: 'test',
    thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, cooldownSeconds: 60 },
    timeoutMs: 2000,
    ...overrides,
  };
}

async function startRockHttp() {
  const root = new Hono();
  root.route('/', app);
  await new Promise<void>((resolve) => {
    const s = serve({ fetch: root.fetch, hostname: '127.0.0.1', port: rockPort || 0 }, (info) => {
      rockPort = info.port;
      resolve();
    });
    rockServer = s;
  });
}

async function stopRockHttp() {
  if (!rockServer) return;
  const s = rockServer;
  rockServer = null;
  await new Promise<void>((resolve) => s.close(() => resolve()));
}

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
  tempDir = mkdtempSync(join(tmpdir(), 'rock-monitor-test-'));

  alertServer = http.createServer((req, res) => {
    if (req.url === '/target') {
      redirectTargetHits += 1;
      res.writeHead(200);
      res.end('nope');
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json: any;
      try { json = JSON.parse(body); } catch { json = null; }
      receivedAlerts.push({ headers: req.headers, body, json });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"received":true}');
    });
  });
  await new Promise<void>((resolve) => alertServer.listen(0, '127.0.0.1', resolve));
  alertPort = (alertServer.address() as any).port;

  redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${alertPort}/target` });
    res.end('redirect');
  });
  await new Promise<void>((resolve) => redirectServer.listen(0, '127.0.0.1', resolve));
  redirectPort = (redirectServer.address() as any).port;

  await startRockHttp();
});

after(async () => {
  await stopRockHttp();
  await new Promise<void>((resolve) => alertServer.close(() => resolve()));
  await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
  await db.close();
  rmSync(tempDir, { recursive: true, force: true });
  delete process.env.ROCK_MONITOR_TOKEN;
});

test('/api/ops/monitor fails closed when token unset/short, logs unknown bearer without audit rows, and returns aggregate-only JSON', async () => {
  delete process.env.ROCK_MONITOR_TOKEN;
  assert.equal((await app.request('/api/ops/monitor')).status, 503);

  process.env.ROCK_MONITOR_TOKEN = 'too-short';
  assert.equal((await app.request('/api/ops/monitor')).status, 503);

  process.env.ROCK_MONITOR_TOKEN = MONITOR_TOKEN;
  const beforeAudits = (await db.read((q) => q('select count(*)::int as n from rock.audit_event'))).rows[0].n;
  const beforeMetrics = getSecurityAuditMetrics().unknownAuthAttempts.monitor_bearer;

  assert.equal((await app.request('/api/ops/monitor')).status, 401);
  assert.equal((await app.request('/api/ops/monitor', { headers: { authorization: 'Bearer wrong-token-value' } })).status, 401);

  assert.equal(getSecurityAuditMetrics().unknownAuthAttempts.monitor_bearer, beforeMetrics + 1);
  assert.equal((await db.read((q) => q('select count(*)::int as n from rock.audit_event'))).rows[0].n, beforeAudits);

  const ok = await app.request('/api/ops/monitor', { headers: { authorization: `Bearer ${MONITOR_TOKEN}` } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  const body = await ok.json() as any;
  assert.deepEqual(Object.keys(body).sort(), ['draflow', 'errors', 'observedAt', 'ok', 'outbox', 'webhook', 'windowSeconds']);
  assert.equal(body.ok, true);
});

test('outage detection (service_down) fires even when Rock HTTP server is completely stopped, then resolves on recovery', async () => {
  process.env.ROCK_MONITOR_TOKEN = MONITOR_TOKEN;
  receivedAlerts = [];
  await stopRockHttp();

  const t0 = 1_700_000_000_000;
  const downRes = await runMonitorCheck(makeConfig(), emptyMonitorState(), t0);
  assert.equal(downRes.ok, false);
  assert.equal(downRes.activeAlerts.length, 1);
  assert.equal(downRes.activeAlerts[0].alertKey, 'service_down');
  assert.equal(downRes.activeAlerts[0].severity, 'critical');
  assert.equal(receivedAlerts.length, 1);
  assert.equal(receivedAlerts[0].json.event, 'alert');
  assert.equal(receivedAlerts[0].json.alertKey, 'service_down');
  assert.equal(receivedAlerts[0].json.ownerRole, 'ops-oncall');

  // Cooldown suppresses duplicate while still down.
  const downAgain = await runMonitorCheck(makeConfig(), downRes.state, t0 + 10_000);
  assert.equal(downAgain.sent.length, 0);
  assert.equal(receivedAlerts.length, 1);

  // Restart Rock and verify recovery notification.
  await startRockHttp();
  const recovered = await runMonitorCheck(makeConfig(), downAgain.state, t0 + 20_000);
  assert.equal(recovered.ok, true);
  assert.equal(receivedAlerts.length, 2);
  assert.equal(receivedAlerts[1].json.event, 'resolved');
  assert.equal(receivedAlerts[1].json.alertKey, 'service_down');
});

test('error_spike, webhook_backlog, draflow_backlog, and outbox_backlog trigger sanitized alerts with zero PII/business data leakage', async () => {
  process.env.ROCK_MONITOR_TOKEN = MONITOR_TOKEN;
  resetOpsMetricsForTest();
  receivedAlerts = [];

  const sentinels = [
    'SENTINEL_CUSTOMER_秘密株式会社',
    'sentinel-secret@example.test',
    'SENTINEL_DEAL_超高額契約',
    'SENTINEL_QUOTE_極秘見積',
    'https://sentinel-internal-webhook.example/secret-path',
    'SENTINEL_ERROR_RAW_DETAIL_XYZ',
  ];

  // Seed business data and backlog rows carrying sentinel strings.
  const acctId = randomUUID();
  const dealId = randomUUID();
  const quoteId = randomUUID();
  const approvalId = randomUUID();
  const epId = randomUUID();
  await db.write(async (q) => {
    await q('insert into rock.account (id, tenant_id, owner_id, name) values ($1, $2, $3, $4)', [acctId, TENANT, USER.aoki, sentinels[0]]);
    await q("insert into rock.deal (id, tenant_id, account_id, owner_id, name, stage, amount, close_date) values ($1, $2, $3, $4, $5, 'discovery', 999999, '2027-06-01')", [dealId, TENANT, acctId, USER.aoki, sentinels[2]]);
    await q("insert into rock.quote (id, tenant_id, deal_id, quote_number, title, status, created_by) values ($1, $2, $3, 'Q-MON-0001', $4, 'approved', $5)", [quoteId, TENANT, dealId, sentinels[3], USER.aoki]);
    await q("insert into rock.quote_approval (id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by) values ($1, $2, $3, 1, repeat('c', 64), 'v1', 'draflow', 'approved', $4)", [approvalId, TENANT, quoteId, USER.aoki]);
    await q("insert into rock.quote_approval_delivery (tenant_id, approval_id, quote_id, kind, decision, event_id, status, last_error_code, created_at) values ($1, $2, $3, 'decision', 'approved', $4, 'unknown', 'DRAFLOW_DECISION_CONFLICT', now() - interval '10 minutes')", [TENANT, approvalId, quoteId, `mon-ev:${approvalId}`]);

    await q("insert into rock.webhook_endpoint (id, tenant_id, name, url, secret, events, active, created_by) values ($1, $2, 'MonHook', $3, 'whsec_sentinel_secret', '[\"*\"]'::jsonb, true, $4)", [epId, TENANT, sentinels[4], USER.director]);
    await q("insert into rock.webhook_delivery (tenant_id, endpoint_id, event_type, payload, status, last_error, created_at) values ($1, $2, 'deal.created', $3::jsonb, 'failed', $4, now() - interval '30 seconds')", [TENANT, epId, JSON.stringify({ email: sentinels[1], note: sentinels[5] }), sentinels[5]]);

    await q("insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload, occurred_at) values ($1, 'deal.updated', 'deal', $2, $3::jsonb, now() - interval '10 minutes')", [TENANT, dealId, JSON.stringify({ note: sentinels[5], email: sentinels[1] })]);
  });

  // Trigger HTTP 5xx spike >= threshold (5).
  for (let i = 0; i < 5; i += 1) recordHttp5xx(500);

  const rawMonitor = await (await app.request('/api/ops/monitor', { headers: { authorization: `Bearer ${MONITOR_TOKEN}` } })).text();
  for (const s of sentinels) assert.equal(rawMonitor.includes(s), false, `monitor JSON leaked sentinel: ${s}`);
  assert.equal(rawMonitor.includes(MONITOR_TOKEN), false);

  const res = await runMonitorCheck(makeConfig({
    thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, outboxPendingThreshold: 1, cooldownSeconds: 60 },
  }), emptyMonitorState(), 1_700_000_100_000);

  const keys = res.activeAlerts.map((a) => a.alertKey).sort();
  assert.deepEqual(keys, ['draflow_backlog', 'error_spike', 'outbox_backlog', 'webhook_backlog']);
  assert.equal(receivedAlerts.length, 4);

  const draflowAlert = receivedAlerts.find((a) => a.json.alertKey === 'draflow_backlog');
  assert.equal(draflowAlert?.json.severity, 'critical');

  const allAlertText = receivedAlerts.map((a) => a.body).join('\n');
  for (const s of sentinels) assert.equal(allAlertText.includes(s), false, `alert webhook leaked sentinel: ${s}`);
  assert.equal(allAlertText.includes(MONITOR_TOKEN), false);
  assert.equal(allAlertText.includes(ALERT_SECRET), false);
  assert.equal(allAlertText.includes(dealId), false);
  assert.equal(allAlertText.includes(quoteId), false);
  assert.equal(allAlertText.includes(approvalId), false);
  assert.equal(allAlertText.includes(acctId), false);
});

test('sendTestAlert signs HMAC payload, ownerRole rejects email addresses, alert webhook blocks private/redirect targets, and state persists across runs', async () => {
  receivedAlerts = [];
  const res = await sendTestAlert(makeConfig(), 1_700_000_200_000);
  assert.equal(res.ok, true);
  assert.equal(receivedAlerts.length, 1);
  assert.equal(receivedAlerts[0].json.event, 'test');
  assert.equal(receivedAlerts[0].json.alertKey, 'monitor_test');
  const expectedSig = 'sha256=' + createHmac('sha256', ALERT_SECRET).update(receivedAlerts[0].body).digest('hex');
  assert.equal(receivedAlerts[0].headers['x-rock-monitor-signature'], expectedSig);

  // ownerRole rejects emails / PII.
  assert.equal(sanitizeOwnerRole('ops-team/primary'), 'ops-team/primary');
  assert.throws(() => sanitizeOwnerRole('oncall@example.com'));

  // Private / single-label alert hosts blocked in non-prod unless allowlisted.
  assert.throws(() => validateAlertWebhookUrl('https://10.0.0.5/alert', []));
  assert.throws(() => validateAlertWebhookUrl('https://internal-alert/hook', []));
  assert.equal(validateAlertWebhookUrl('https://internal-alert/hook', ['internal-alert']), 'https://internal-alert/hook');

  // 302 redirect on alert webhook is rejected with zero target hits.
  redirectTargetHits = 0;
  const redirRes = await sendAlertNotification(makeConfig({ alertWebhookUrl: `http://127.0.0.1:${redirectPort}/alert` }), res.payload);
  assert.equal(redirRes.ok, false);
  assert.equal(redirRes.errorCode, 'REDIRECT_302');
  assert.equal(redirectTargetHits, 0);

  // State persistence across invocations.
  const statePath = join(tempDir, 'monitor-state.json');
  const st = { alerts: { service_down: { active: true, lastSentAtMs: 123456, severity: 'critical' as const } } };
  saveMonitorState(statePath, st);
  assert.deepEqual(loadMonitorState(statePath), st);
});
