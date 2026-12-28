import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import { getSecurityAuditMetrics, recordPreDisclosureAudit } from '../src/audit.ts';
import {
  DEFAULT_MONITOR_THRESHOLDS,
  emptyMonitorState,
  evaluateMonitorProbe,
  loadMonitorState,
  probeRockTarget,
  runMonitorCheck,
  sanitizeOwnerRole,
  saveMonitorState,
  sendAlertNotification,
  sendTestAlert,
  validateAlertWebhookUrl,
  type MonitorConfig,
} from '../src/monitor.ts';
import { getOpsErrorMetrics, recordDeniedAuditWriteFailureMetric, recordHttp5xx, resetOpsMetricsForTest } from '../src/ops-metrics.ts';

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
  assert.deepEqual(Object.keys(body).sort(), ['draflow', 'errors', 'latency', 'observedAt', 'ok', 'outbox', 'webhook', 'windowSeconds', 'workers']);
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

  // ownerRole strict lowercase role slug: rejects emails, URLs, spaces, colons, free-form names.
  assert.equal(sanitizeOwnerRole('ops-team-primary'), 'ops-team-primary');
  assert.equal(sanitizeOwnerRole('platform_sre_1'), 'platform_sre_1');
  for (const bad of ['oncall@example.com', 'https://example.test', 'Tanaka Taro', 'ops:admin', 'ops-team/primary']) {
    assert.throws(() => sanitizeOwnerRole(bad), bad);
  }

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

test('Codex Round 1 regressions: no false resolve on outage, failed_at window, audit-failure decay, severity escalation retry, invalid snapshot, processing+pending count, and CLI graceful SIGTERM', async () => {
  process.env.ROCK_MONITOR_TOKEN = MONITOR_TOKEN;

  // 1. P1-1: Existing active alert (draflow_backlog) must NOT be resolved when Rock stops, and stays active on restart.
  receivedAlerts = [];
  const t0 = 1_700_000_500_000;
  const withDraflow = await runMonitorCheck(makeConfig({ thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, outboxPendingThreshold: 99, cooldownSeconds: 900 } }), emptyMonitorState(), t0);
  assert.ok(withDraflow.state.alerts.draflow_backlog?.active);
  await stopRockHttp();
  const whileDown = await runMonitorCheck(makeConfig({ thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, outboxPendingThreshold: 99, cooldownSeconds: 900 } }), withDraflow.state, t0 + 10_000);
  assert.equal(whileDown.sent.some((s) => s.event === 'resolved' && s.alertKey === 'draflow_backlog'), false);
  assert.ok(whileDown.state.alerts.draflow_backlog?.active, 'draflow_backlog must remain active while Rock is down');
  assert.ok(whileDown.state.alerts.service_down?.active);
  await startRockHttp();
  const afterUp = await runMonitorCheck(makeConfig({ thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, outboxPendingThreshold: 99, cooldownSeconds: 900 } }), whileDown.state, t0 + 20_000);
  assert.ok(afterUp.sent.some((s) => s.event === 'resolved' && s.alertKey === 'service_down'));
  assert.equal(afterUp.sent.some((s) => s.event === 'resolved' && s.alertKey === 'draflow_backlog'), false);
  assert.ok(afterUp.state.alerts.draflow_backlog?.active);

  // 2. P1-2: Webhook permanent failure created 2 hours ago (next_attempt_at=null, failed_at=now()) IS counted in failedRecentCount.
  await db.write(async (q) => {
    const epId = (await q('select id from rock.webhook_endpoint where tenant_id = $1 limit 1', [TENANT])).rows[0].id;
    await q("delete from rock.webhook_delivery where tenant_id = $1", [TENANT]);
    await q(
      "insert into rock.webhook_delivery (tenant_id, endpoint_id, event_type, payload, status, attempts, next_attempt_at, failed_at, created_at) values ($1, $2, 'deal.created', '{}'::jsonb, 'failed', 8, null, now(), now() - interval '2 hours')",
      [TENANT, epId],
    );
  });
  const monRes = await (await app.request('/api/ops/monitor?windowSeconds=300', { headers: { authorization: `Bearer ${MONITOR_TOKEN}` } })).json() as any;
  assert.equal(monRes.webhook.failedRecentCount, 1);

  // 3. P2-1: Denied audit write failures are windowed and naturally clear after the window expires.
  resetOpsMetricsForTest();
  recordDeniedAuditWriteFailureMetric(t0);
  assert.equal(getOpsErrorMetrics(300, t0 + 10_000).deniedAuditWriteFailures, 1);
  assert.equal(getOpsErrorMetrics(300, t0 + 301_000).deniedAuditWriteFailures, 0);

  // 4. P2-2: Failed severity escalation (warning -> critical) preserves warning so next check retries critical without cooldown suppression.
  const warnState = { alerts: { error_spike: { active: true, lastSentAtMs: t0, severity: 'warning' as const } } };
  resetOpsMetricsForTest();
  recordDeniedAuditWriteFailureMetric(); // forces critical error_spike
  const escFail = await runMonitorCheck(makeConfig({ alertWebhookUrl: `http://127.0.0.1:${redirectPort}/fail`, thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, cooldownSeconds: 900 } }), warnState, t0 + 1_000);
  assert.ok(escFail.failedDeliveries.some((f) => f.alertKey === 'error_spike'));
  assert.equal(escFail.state.alerts.error_spike?.severity, 'warning');
  receivedAlerts = [];
  const escRetry = await runMonitorCheck(makeConfig({ thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, cooldownSeconds: 900 } }), escFail.state, t0 + 2_000);
  assert.ok(escRetry.sent.some((s) => s.alertKey === 'error_spike' && s.severity === 'critical'));

  // 5. P2-4 & P2-5: Incomplete snapshot rejected as INVALID_PAYLOAD; pending(9) + processing(1) >= 10 triggers webhook_backlog.
  const incompleteServer = http.createServer((req, res) => {
    if (req.url === '/api/healthz') { res.writeHead(200); res.end('{"ok":true}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true,"errors":{},"webhook":{},"draflow":{},"outbox":{}}');
  });
  await new Promise<void>((r) => incompleteServer.listen(0, '127.0.0.1', r));
  const incompletePort = (incompleteServer.address() as any).port;
  try {
    const badProbe = await probeRockTarget(makeConfig({ targetUrl: `http://127.0.0.1:${incompletePort}` }));
    assert.equal(badProbe.healthy, false);
    if (!badProbe.healthy) assert.equal(badProbe.reasonCode, 'INVALID_PAYLOAD');
  } finally {
    await new Promise<void>((r) => incompleteServer.close(() => r()));
  }
  const combinedAlerts = evaluateMonitorProbe({
    healthy: true,
    snapshot: {
      observedAt: new Date().toISOString(),
      windowSeconds: 300,
      errors: { http5xx: 0, serverErrors: 0, deniedAuditWriteFailures: 0 },
      webhook: { pendingCount: 9, processingCount: 1, stalePendingCount: 0, failedRecentCount: 0, oldestPendingAgeSeconds: 10 },
      draflow: { pendingCount: 0, unknownCount: 0, conflictCount: 0, staleOpenCount: 0, oldestOpenAgeSeconds: 0 },
      outbox: { pendingCount: 0, stalePendingCount: 0, oldestPendingAgeSeconds: 0 },
    },
  }, DEFAULT_MONITOR_THRESHOLDS);
  assert.ok(combinedAlerts.some((a) => a.alertKey === 'webhook_backlog'));

  // 6. P2-3, P2-6, P3-2: CLI accepts leading '--', runs test-alert, and saves state cleanly on SIGTERM.
  const cliStatePath = join(tempDir, 'cli-state.json');
  const cliEnv = {
    ...process.env,
    ROCK_ENV: 'test',
    ROCK_MONITOR_TARGET_URL: `http://127.0.0.1:${rockPort}`,
    ROCK_MONITOR_TOKEN: MONITOR_TOKEN,
    ROCK_MONITOR_ALERT_WEBHOOK_URL: `http://127.0.0.1:${alertPort}/alert`,
    ROCK_MONITOR_ALERT_SECRET: ALERT_SECRET,
    ROCK_MONITOR_OWNER_ROLE: 'ops-cli-test',
  };
  const testAlertCode = await new Promise<number | null>((resolve) => {
    const child = spawn(process.execPath, ['src/monitor-cli.ts', '--', '--test-alert'], { cwd: process.cwd(), env: cliEnv });
    child.on('exit', resolve);
  });
  assert.equal(testAlertCode, 0);

  const daemon = spawn(process.execPath, ['src/monitor-cli.ts', '--interval-ms', '60000', '--state-file', cliStatePath], { cwd: process.cwd(), env: cliEnv });
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('CLI did not write state file in time')), 5000);
    const poll = setInterval(() => {
      if (existsSync(cliStatePath)) {
        clearTimeout(timeout);
        clearInterval(poll);
        resolve();
      }
    }, 50);
  });
  const daemonCode = await new Promise<number | null>((resolve) => {
    daemon.on('exit', resolve);
    daemon.kill('SIGTERM');
  });
  assert.equal(daemonCode, 0);
  assert.doesNotThrow(() => JSON.parse(readFileSync(cliStatePath, 'utf8')));
});

test('PR #20 follow-up regressions: pre-disclosure audit failures trigger critical error_spike, disabled webhook endpoints are excluded from backlog, and CLI rejects >32-bit interval-ms', async () => {
  process.env.ROCK_MONITOR_TOKEN = MONITOR_TOKEN;

  // 1. Pre-disclosure audit write failure must emit alert and trigger critical error_spike even with 0 HTTP 5xx.
  resetOpsMetricsForTest();
  const beforeDenied = getSecurityAuditMetrics().deniedWriteFailures;
  const failingDb = {
    write: async () => {
      throw new Error('simulated pre-disclosure audit write failure');
    },
  } as any;
  const origError = console.error;
  const captured: string[] = [];
  console.error = (...args: unknown[]) => {
    captured.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  try {
    await assert.rejects(
      () => recordPreDisclosureAudit(
        failingDb,
        { tenantId: TENANT, userId: USER.aoki },
        {
          action: 'mcp.tool_call',
          objectType: 'mcp_tool',
          objectId: randomUUID(),
          actor: { userId: USER.aoki, tokenId: randomUUID() },
          target: { kind: 'deal', objectType: 'deal', ids: [], count: 0 },
          purpose: 'list_deals',
          destination: {
            kind: 'mcp_client',
            channel: 'mcp_http',
            client: 'test-client',
            clientKind: 'mcp_http',
            tokenId: randomUUID(),
            hasClientHeader: false,
            hasUserAgent: false,
          },
        },
      ),
      (err: any) => err?.status === 503 && err?.code === 'AUDIT_WRITE_FAILED',
    );
  } finally {
    console.error = origError;
  }
  assert.equal(getSecurityAuditMetrics().deniedWriteFailures, beforeDenied + 1);
  assert.ok(captured.some((line) => line.includes('[rock-audit-alert]') && line.includes('audit_write_failed')));

  const monAfterPreAudit = await (await app.request('/api/ops/monitor?windowSeconds=300', { headers: { authorization: `Bearer ${MONITOR_TOKEN}` } })).json() as any;
  assert.equal(monAfterPreAudit.errors.http5xx, 0);
  assert.equal(monAfterPreAudit.errors.deniedAuditWriteFailures, 1);

  receivedAlerts = [];
  const preAuditAlert = await runMonitorCheck(
    makeConfig({ thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, outboxPendingThreshold: 99, webhookFailedThreshold: 99, cooldownSeconds: 60 } }),
    emptyMonitorState(),
    1_700_000_800_000,
  );
  const errorSpike = preAuditAlert.activeAlerts.find((a) => a.alertKey === 'error_spike');
  assert.ok(errorSpike, 'expected error_spike alert for pre-disclosure audit failure');
  assert.equal(errorSpike.severity, 'critical');

  // 2. Disabled webhook endpoint (active = false) stale pending/processing deliveries must NOT trigger webhook_backlog.
  resetOpsMetricsForTest();
  const inactiveEpId = randomUUID();
  const activeEpId = randomUUID();
  try {
    await db.write(async (q) => {
      await q("insert into rock.webhook_endpoint (id, tenant_id, name, url, secret, events, active, created_by) values ($1, $2, 'DisabledHook', 'https://example.test/disabled', 'whsec_disabled_1234', '[\"*\"]'::jsonb, false, $3)", [inactiveEpId, TENANT, USER.director]);
      await q("insert into rock.webhook_delivery (tenant_id, endpoint_id, event_type, payload, status, created_at) values ($1, $2, 'deal.created', '{}'::jsonb, 'pending', now() - interval '20 minutes')", [TENANT, inactiveEpId]);
      await q("insert into rock.webhook_delivery (tenant_id, endpoint_id, event_type, payload, status, created_at) values ($1, $2, 'deal.updated', '{}'::jsonb, 'processing', now() - interval '20 minutes')", [TENANT, inactiveEpId]);
    });

    const monInactive = await (await app.request('/api/ops/monitor?windowSeconds=300&webhookStaleSeconds=300', { headers: { authorization: `Bearer ${MONITOR_TOKEN}` } })).json() as any;
    assert.equal(monInactive.webhook.pendingCount, 0);
    assert.equal(monInactive.webhook.processingCount, 0);
    assert.equal(monInactive.webhook.stalePendingCount, 0);
    assert.equal(monInactive.webhook.oldestPendingAgeSeconds, 0);

    receivedAlerts = [];
    const inactiveCheck = await runMonitorCheck(
      makeConfig({ thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, outboxPendingThreshold: 99, webhookFailedThreshold: 99, cooldownSeconds: 60 } }),
      emptyMonitorState(),
      1_700_000_810_000,
    );
    assert.equal(inactiveCheck.activeAlerts.some((a) => a.alertKey === 'webhook_backlog'), false);

    // Active endpoint stale pending delivery MUST be counted and trigger webhook_backlog.
    await db.write(async (q) => {
      await q("insert into rock.webhook_endpoint (id, tenant_id, name, url, secret, events, active, created_by) values ($1, $2, 'ActiveHook', 'https://example.test/active', 'whsec_active_1234', '[\"*\"]'::jsonb, true, $3)", [activeEpId, TENANT, USER.director]);
      await q("insert into rock.webhook_delivery (tenant_id, endpoint_id, event_type, payload, status, created_at) values ($1, $2, 'deal.created', '{}'::jsonb, 'pending', now() - interval '20 minutes')", [TENANT, activeEpId]);
    });

    const monActive = await (await app.request('/api/ops/monitor?windowSeconds=300&webhookStaleSeconds=300', { headers: { authorization: `Bearer ${MONITOR_TOKEN}` } })).json() as any;
    assert.equal(monActive.webhook.pendingCount, 1);
    assert.equal(monActive.webhook.processingCount, 0);
    assert.equal(monActive.webhook.stalePendingCount, 1);
    assert.ok(monActive.webhook.oldestPendingAgeSeconds >= 1000);

    receivedAlerts = [];
    const activeCheck = await runMonitorCheck(
      makeConfig({ thresholds: { ...DEFAULT_MONITOR_THRESHOLDS, outboxPendingThreshold: 99, webhookFailedThreshold: 99, cooldownSeconds: 60 } }),
      emptyMonitorState(),
      1_700_000_820_000,
    );
    assert.ok(activeCheck.activeAlerts.some((a) => a.alertKey === 'webhook_backlog'));
  } finally {
    await db.write(async (q) => {
      await q('delete from rock.webhook_delivery where endpoint_id = any($1::uuid[])', [[inactiveEpId, activeEpId]]);
      await q('delete from rock.webhook_endpoint where id = any($1::uuid[])', [[inactiveEpId, activeEpId]]);
    });
  }

  // 3. CLI rejects --interval-ms > 2_147_483_647 (32-bit signed setTimeout overflow guard).
  const overflowCode = await new Promise<number | null>((resolve) => {
    const child = spawn(process.execPath, ['src/monitor-cli.ts', '--interval-ms', '2147483648'], { cwd: process.cwd(), env: { ...process.env, ROCK_ENV: 'test' } });
    child.on('exit', resolve);
  });
  assert.notEqual(overflowCode, 0);
});
