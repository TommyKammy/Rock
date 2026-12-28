import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { appDbUrl, openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { deliverExternalNotifications } from '../src/external-notifications.ts';
import { registerNotificationJobHandler, startJobRunner } from '../src/jobs.ts';
import { deliverWebhookDeliveries } from '../src/modules/webhooks.ts';
import { linkOidcIdentity, resolveOidcSubject } from '../src/modules/auth.ts';
import { getWorkerHealthSnapshot, recordWorkerSuccess, resetOpsMetricsForTest } from '../src/ops-metrics.ts';
import { startOutboxWorker } from '../src/outbox.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';
import { createSession } from '../src/request-auth.ts';
import { ROCK_API_CSP, ROCK_WEB_CSP } from '../src/security-headers.ts';
import { verifyRuntimeDbRole } from '../src/runtime-config.ts';

const DB = 'rock_mvp_test_ccs_phase_a';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  await db.close();
});

test('C-02e: CSP and security headers are applied and script-src forbids unsafe-inline / unsafe-eval', async () => {
  const scriptSrc = ROCK_WEB_CSP.split(';').map((s) => s.trim()).find((d) => d.startsWith('script-src')) ?? '';
  assert.ok(scriptSrc.includes("'self'"), `missing script-src 'self' in ${ROCK_WEB_CSP}`);
  assert.equal(scriptSrc.includes("'unsafe-inline'"), false);
  assert.equal(scriptSrc.includes("'unsafe-eval'"), false);
  const imgSrc = ROCK_WEB_CSP.split(';').map((s) => s.trim()).find((d) => d.startsWith('img-src')) ?? '';
  assert.equal(imgSrc, "img-src 'self' data: blob: https:");

  const health = await app.request('/api/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('Content-Security-Policy'), ROCK_API_CSP);
  assert.equal(health.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(health.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(health.headers.get('Referrer-Policy'), 'no-referrer');

  const docs = await app.request('/api/v1/docs');
  assert.equal(docs.status, 200);
  assert.equal(docs.headers.get('Content-Security-Policy'), ROCK_WEB_CSP);
  const docsHtml = await docs.text();
  assert.equal(docsHtml.includes('cdn.jsdelivr.net'), false);
  const scripts = [...docsHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /\bsrc="\/[^"]+"/);
  assert.equal(scripts[0][2].trim(), '');
  const docsJs = await app.request('/api/v1/docs/app.js');
  assert.equal(docsJs.status, 200);
});

test('C-02e: cookie-authenticated mutations require exact Origin and reject missing, null, and X-Rock-CSRF-only requests', async () => {
  const prevAuthMode = process.env.ROCK_AUTH_MODE;
  const prevPublicUrl = process.env.ROCK_PUBLIC_URL;
  process.env.ROCK_AUTH_MODE = 'sso';
  process.env.ROCK_PUBLIC_URL = 'https://rock.example.test';
  try {
    const sess = await runWithTenant(TENANT, () =>
      db.write((q) => createSession(q, { tenantId: TENANT, userId: USER.director, authMethod: 'oidc', provider: 'test' })),
    );
    const cookie = `rock_session=${encodeURIComponent(sess.token)}`;

    // Missing Origin (even with legacy X-Rock-CSRF: 1) must be denied.
    const noOrigin = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie, 'x-rock-csrf': '1' } });
    assert.equal(noOrigin.status, 403);

    // Origin: null must be denied.
    const nullOrigin = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie, origin: 'null' } });
    assert.equal(nullOrigin.status, 403);

    // Cross-site Origin must be denied.
    const evilOrigin = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie, origin: 'https://evil.example' } });
    assert.equal(evilOrigin.status, 403);

    // Exact matching Origin succeeds.
    const ok = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie, origin: 'https://rock.example.test' } });
    assert.equal(ok.status, 200);
  } finally {
    if (prevAuthMode === undefined) delete process.env.ROCK_AUTH_MODE; else process.env.ROCK_AUTH_MODE = prevAuthMode;
    if (prevPublicUrl === undefined) delete process.env.ROCK_PUBLIC_URL; else process.env.ROCK_PUBLIC_URL = prevPublicUrl;
  }
});

test('C-02c: resolveOidcSubject uses Entra tid+oid and migrates existing pairwise sub without email matching', async () => {
  const okta = resolveOidcSubject({ sub: '00u123abc' });
  assert.deepEqual(okta, { subject: '00u123abc' });

  const entra = resolveOidcSubject({ sub: 'pairwise-old-sub', tid: 'tenant-111', oid: 'object-222' });
  assert.deepEqual(entra, { subject: 'entra:tenant-111:object-222', legacySub: 'pairwise-old-sub' });

  const issuer = 'https://login.microsoftonline.com/tenant-111/v2.0';
  await runWithTenant(TENANT, () => db.write(async (q) => {
    await q("delete from rock.user_identity where issuer = $1 and tenant_id = $2", [issuer, TENANT]);
    await q(
      `insert into rock.user_identity (tenant_id, user_id, provider, issuer, subject, email, last_login_at)
       values ($1, $2, 'oidc', $3, $4, 'old-mail@example.test', now())`,
      [TENANT, USER.aoki, issuer, 'pairwise-old-sub'],
    );
  }));

  const res = await runWithTenant(TENANT, () =>
    db.write((q) => linkOidcIdentity(q, TENANT, issuer, entra.subject, '', false, entra.legacySub)),
  );
  assert.equal(res.denied, false);
  if (!res.denied) assert.equal(res.userId, USER.aoki);

  const migrated = (await runWithTenant(TENANT, () =>
    db.read((q) => q("select subject from rock.user_identity where issuer = $1 and tenant_id = $2", [issuer, TENANT])),
  )).rows;
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].subject, 'entra:tenant-111:object-222');
});

test('C-09d: verifyRuntimeDbRole checks table ownership across non-system schemas while excluding pgboss', async () => {
  assert.deepEqual(await verifyRuntimeDbRole(db.app!), []);

  const tableName = 'ccs_role_owner_probe';
  await db.write((q) => q(`create table if not exists public.${tableName} (id int)`));
  await db.write((q) => q(`alter table public.${tableName} owner to rock_app`));
  try {
    const errors = await verifyRuntimeDbRole(db.app!);
    assert.ok(errors.some((e) => e.includes('所有')), `expected table owner error, got: ${errors.join('; ')}`);
    const excludedOk = await verifyRuntimeDbRole(db.app!, { excludedSchemas: ['pgboss', 'public'] });
    assert.deepEqual(excludedOk, []);
  } finally {
    await db.write((q) => q(`drop table if exists public.${tableName}`));
  }
});

test('C-12c: /api/ops/monitor exposes worker last-success timestamps without PII', async () => {
  const prevToken = process.env.ROCK_MONITOR_TOKEN;
  process.env.ROCK_MONITOR_TOKEN = 'test_monitor_token_1234567890';
  resetOpsMetricsForTest();
  try {
    const fixed = Date.parse('2026-12-28T01:00:00.000Z');
    recordWorkerSuccess('outbox', fixed);
    recordWorkerSuccess('webhook', fixed + 5000);
    recordWorkerSuccess('notification', fixed + 10000);

    const res = await app.request('/api/ops/monitor', {
      headers: { authorization: 'Bearer test_monitor_token_1234567890' },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.deepEqual(body.workers, {
      outboxLastSuccessAt: '2026-12-28T01:00:00.000Z',
      webhookLastSuccessAt: '2026-12-28T01:00:05.000Z',
      notificationLastSuccessAt: '2026-12-28T01:00:10.000Z',
    });

    // Multi-instance check: another healthy instance with empty in-memory timestamps
    // reads shared pg-boss completion timestamps only when output.ok === 'true'.
    resetOpsMetricsForTest();
    const sharedTs = '2026-12-28T02:30:00.000Z';
    const failedTs = '2026-12-28T02:45:00.000Z';
    const nullOutTs = '2026-12-28T02:50:00.000Z';
    await db.write(async (q) => {
      await q(
        `insert into pgboss.job (name, state, completed_on, output, keep_until)
         values ('rock.outbox.dispatch', 'completed', $1::timestamptz, '{"ok":true}'::jsonb, now() + interval '1 day')`,
        [sharedTs],
      );
      await q(
        `insert into pgboss.job (name, state, completed_on, output, keep_until)
         values ('rock.outbox.dispatch', 'completed', $1::timestamptz, '{"ok":false,"failed":1}'::jsonb, now() + interval '1 day')`,
        [failedTs],
      );
      await q(
        `insert into pgboss.job (name, state, completed_on, output, keep_until)
         values ('rock.outbox.dispatch', 'completed', $1::timestamptz, null, now() + interval '1 day')`,
        [nullOutTs],
      );
    });
    const sharedRes = await app.request('/api/ops/monitor', {
      headers: { authorization: 'Bearer test_monitor_token_1234567890' },
    });
    assert.equal(sharedRes.status, 200);
    const sharedBody = await sharedRes.json() as any;
    assert.equal(sharedBody.workers.outboxLastSuccessAt, sharedTs);

    // End-to-end pg-boss check: a completed rock.outbox.dispatch job whose dispatchOutbox returned failed > 0
    // persists output.ok === false and must NOT advance outboxLastSuccessAt.
    const badAggregateId = randomUUID();
    await db.write((q) => q(
      `insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload)
       values ($1, 'quote.approval_requested', 'quote', $2, '{"approvalId":"not-a-uuid"}'::jsonb)`,
      [TENANT, badAggregateId],
    ));
    const runner = await startJobRunner(db.app!, {
      connectionString: appDbUrl(DB),
      scheduleTicks: false,
      supervise: false,
    });
    try {
      const jobId = await runner.enqueue('rock.outbox.dispatch', { limit: 10 });
      assert.ok(jobId);
      const deadline = Date.now() + 8000;
      let jobRow: any = null;
      while (Date.now() < deadline) {
        jobRow = (await db.read((q) => q(
          `select state, output, completed_on from pgboss.job where id = $1::uuid`,
          [jobId],
        ))).rows[0];
        if (jobRow?.state === 'completed') break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(jobRow?.state, 'completed');
      assert.equal(jobRow?.output?.ok, false);
      assert.ok(Number(jobRow?.output?.failed ?? 0) >= 1);

      resetOpsMetricsForTest();
      const afterFailRes = await app.request('/api/ops/monitor', {
        headers: { authorization: 'Bearer test_monitor_token_1234567890' },
      });
      assert.equal(afterFailRes.status, 200);
      const afterFailBody = await afterFailRes.json() as any;
      assert.equal(afterFailBody.workers.outboxLastSuccessAt, sharedTs);
    } finally {
      await runner.stop();
      await db.write((q) => q('delete from rock.outbox_event where tenant_id = $1 and aggregate_id = $2', [TENANT, badAggregateId])).catch(() => undefined);
    }
  } finally {
    await db.write((q) => q("delete from pgboss.job where name in ('rock.outbox.dispatch', 'rock.webhook.deliver', 'rock.notification.send')")).catch(() => undefined);
    resetOpsMetricsForTest();
    if (prevToken === undefined) delete process.env.ROCK_MONITOR_TOKEN; else process.env.ROCK_MONITOR_TOKEN = prevToken;
  }
});

test('C-12c: failed webhook and notification passes do not advance worker success timestamps', async () => {
  const prevToken = process.env.ROCK_MONITOR_TOKEN;
  const prevWebhookEgress = process.env.ROCK_WEBHOOK_EGRESS_ENABLED;
  const savedPolicyEnv = {
    ROCK_DATA_MODE: process.env.ROCK_DATA_MODE,
    ROCK_SYNTHETIC_ONLY_APPROVER: process.env.ROCK_SYNTHETIC_ONLY_APPROVER,
    ROCK_SYNTHETIC_ONLY_PURPOSE: process.env.ROCK_SYNTHETIC_ONLY_PURPOSE,
    ROCK_SYNTHETIC_ONLY_EXPIRES_AT: process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT,
    ROCK_EXTERNAL_AI_ENABLED: process.env.ROCK_EXTERNAL_AI_ENABLED,
    ROCK_MCP_ENABLED: process.env.ROCK_MCP_ENABLED,
  };
  process.env.ROCK_MONITOR_TOKEN = 'test_monitor_token_1234567890';
  process.env.ROCK_WEBHOOK_EGRESS_ENABLED = 'true';
  enableSyntheticTestPolicy();
  resetOpsMetricsForTest();

  const failingDb: typeof db = {
    ...db.app!,
    write: async () => {
      throw new Error('simulated claim failure');
    },
  };

  const webhookOkTs = '2026-12-28T03:00:00.000Z';
  const notifOkTs = '2026-12-28T03:05:00.000Z';

  let runner: Awaited<ReturnType<typeof startJobRunner>> | null = null;
  try {
    await db.write(async (q) => {
      await q("delete from pgboss.job where name in ('rock.webhook.deliver', 'rock.notification.send')");
      await q(
        `insert into pgboss.job (name, state, completed_on, output, keep_until)
         values ('rock.webhook.deliver', 'completed', $1::timestamptz, '{"ok":true}'::jsonb, now() + interval '1 day')`,
        [webhookOkTs],
      );
      await q(
        `insert into pgboss.job (name, state, completed_on, output, keep_until)
         values ('rock.notification.send', 'completed', $1::timestamptz, '{"ok":true}'::jsonb, now() + interval '1 day')`,
        [notifOkTs],
      );
    });

    const directRes = await deliverWebhookDeliveries(failingDb, { limit: 10 });
    assert.ok(directRes.workerErrors >= 1, `expected workerErrors >= 1, got ${JSON.stringify(directRes)}`);

    registerNotificationJobHandler(async () => ({ sent: 0, failed: 0, skipped: 0, unknown: 1, staleRecovered: 0 }));
    runner = await startJobRunner(failingDb, {
      connectionString: appDbUrl(DB),
      scheduleTicks: false,
      supervise: false,
    });

    const waitCompleted = async (jobId: string) => {
      const deadline = Date.now() + 8000;
      let row: any = null;
      while (Date.now() < deadline) {
        row = (await db.read((q) => q('select state, output from pgboss.job where id = $1::uuid', [jobId]))).rows[0];
        if (row?.state === 'completed') return row;
        await new Promise((r) => setTimeout(r, 50));
      }
      return row;
    };

    const whJobId = await runner.enqueue('rock.webhook.deliver', { limit: 10 });
    assert.ok(whJobId);
    const whRow = await waitCompleted(whJobId);
    assert.equal(whRow?.state, 'completed');
    assert.equal(whRow?.output?.ok, false);
    assert.ok(Number(whRow?.output?.workerErrors ?? 0) >= 1);
    assert.equal(getWorkerHealthSnapshot().webhookLastSuccessAt, null);

    const notifJobId = await runner.enqueue('rock.notification.send', { limit: 10 });
    assert.ok(notifJobId);
    const notifRow = await waitCompleted(notifJobId);
    assert.equal(notifRow?.state, 'completed');
    assert.equal(notifRow?.output?.ok, false);
    assert.equal(Number(notifRow?.output?.unknown ?? 0), 1);
    assert.equal(getWorkerHealthSnapshot().notificationLastSuccessAt, null);

    const monRes = await app.request('/api/ops/monitor', {
      headers: { authorization: 'Bearer test_monitor_token_1234567890' },
    });
    assert.equal(monRes.status, 200);
    const monBody = await monRes.json() as any;
    assert.equal(monBody.workers.webhookLastSuccessAt, webhookOkTs);
    assert.equal(monBody.workers.notificationLastSuccessAt, notifOkTs);

    // Interval runner must also skip updating webhookLastSuccessAt when claim fails.
    resetOpsMetricsForTest();
    const stopInterval = startOutboxWorker(failingDb, { intervalMs: 60_000, limit: 10 });
    try {
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(getWorkerHealthSnapshot().webhookLastSuccessAt, null);
    } finally {
      await stopInterval();
    }
  } finally {
    if (runner) await runner.stop();
    registerNotificationJobHandler((targetDb, limit) => deliverExternalNotifications(targetDb, { limit }));
    await db.write((q) => q("delete from pgboss.job where name in ('rock.webhook.deliver', 'rock.notification.send')")).catch(() => undefined);
    resetOpsMetricsForTest();
    if (prevToken === undefined) delete process.env.ROCK_MONITOR_TOKEN; else process.env.ROCK_MONITOR_TOKEN = prevToken;
    if (prevWebhookEgress === undefined) delete process.env.ROCK_WEBHOOK_EGRESS_ENABLED; else process.env.ROCK_WEBHOOK_EGRESS_ENABLED = prevWebhookEgress;
    for (const [k, v] of Object.entries(savedPolicyEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
