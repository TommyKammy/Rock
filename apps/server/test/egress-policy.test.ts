import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  evaluateExternalSyncGate,
  evaluateMcpGate,
  evaluatePublicApiGate,
  evaluateWebhookEgressGate,
} from '../src/data-policy.ts';
import { deliverWebhookDeliveries } from '../src/modules/webhooks.ts';

const DB = 'rock_mvp_test_egress_policy';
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

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('admin manages egress channel policies and non-admins are denied', async () => {
  assert.equal((await api(USER.aoki, 'GET', '/admin/egress-policies')).status, 403);
  assert.equal((await api(USER.aoki, 'PUT', '/admin/egress-policies/public_api', { enabled: true })).status, 403);

  const put = await api(USER.director, 'PUT', '/admin/egress-policies/public_api', {
    enabled: true,
    allowedHosts: ['erp.example.jp'],
    allowedFields: ['id', 'name'],
    ownerUserId: USER.director,
    purpose: 'ERP sync',
    expiresAt: '2030-01-01T00:00:00Z',
  });
  assert.equal(put.status, 200);
  assert.equal(put.body.channel, 'public_api');
  assert.equal(put.body.enabled, true);

  const list = await api(USER.director, 'GET', '/admin/egress-policies');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
});

test('real mode decouples business Public API from MCP gate and enforces per-tenant channel policies', async () => {
  const realEnv = { ROCK_DATA_MODE: 'real', ROCK_MCP_ENABLED: 'false', ROCK_PUBLIC_API_ENABLED: 'true' };

  // MCP remains strictly blocked in real mode.
  const mcp = await evaluateMcpGate(db, { env: realEnv });
  assert.equal(mcp.allowed, false);
  assert.equal(mcp.reason, 'real_data_mcp_disabled');

  // Public API allowed for TENANT because its egress_channel_policy row is enabled and unexpired.
  const pubOk = await evaluatePublicApiGate(db, TENANT, { env: realEnv });
  assert.equal(pubOk.allowed, true);

  // Webhook has no policy row yet -> blocked in real mode.
  const whBlocked = await evaluateWebhookEgressGate(db, TENANT, { env: realEnv });
  assert.equal(whBlocked.allowed, false);
  assert.equal(whBlocked.reason, 'channel_policy_not_approved');

  // Expired policy -> blocked in real mode.
  await api(USER.director, 'PUT', '/admin/egress-policies/webhook', {
    enabled: true,
    purpose: 'Expired test',
    expiresAt: '2020-01-01T00:00:00Z',
  });
  const whExpired = await evaluateWebhookEgressGate(db, TENANT, { env: realEnv });
  assert.equal(whExpired.allowed, false);

  // Valid policy -> allowed in real mode.
  await api(USER.director, 'PUT', '/admin/egress-policies/webhook', {
    enabled: true,
    purpose: 'Active webhook',
    expiresAt: '2030-01-01T00:00:00Z',
  });
  const whOk = await evaluateWebhookEgressGate(db, TENANT, { env: realEnv });
  assert.equal(whOk.allowed, true);

  // Public API env switch false overrides tenant approval.
  const pubEnvOff = await evaluatePublicApiGate(db, TENANT, {
    env: { ROCK_DATA_MODE: 'real', ROCK_PUBLIC_API_ENABLED: 'false' },
  });
  assert.equal(pubEnvOff.allowed, false);
  assert.equal(pubEnvOff.reason, 'channel_disabled_by_env');

  // Real external sync is blocked in synthetic-only mode without explicit opt-in (unless test adapter).
  const synthEnv = {
    ROCK_DATA_MODE: 'synthetic-only',
    ROCK_SYNTHETIC_ONLY_APPROVER: 'po@example.jp',
    ROCK_SYNTHETIC_ONLY_PURPOSE: 'dev test',
    ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2030-01-01T00:00:00Z',
  };
  const syncRealInSynth = await evaluateExternalSyncGate(db, TENANT, { env: synthEnv, isTestAdapter: false });
  assert.equal(syncRealInSynth.allowed, false);
  assert.equal(syncRealInSynth.reason, 'synthetic_real_sync_blocked');

  const syncTestInSynth = await evaluateExternalSyncGate(db, TENANT, { env: synthEnv, isTestAdapter: true });
  assert.equal(syncTestInSynth.allowed, true);

  const syncOptInSynth = await evaluateExternalSyncGate(db, TENANT, {
    env: { ...synthEnv, ROCK_EXTERNAL_SYNC_ALLOW_IN_SYNTHETIC: 'true' },
    isTestAdapter: false,
  });
  assert.equal(syncOptInSynth.allowed, true);

  // Emergency stop overrides ALL channels.
  await runWithTenant(TENANT, () => db.write((q) => q("insert into rock.ai_environment_control (id, runtime_stopped) values (1, true) on conflict (id) do update set runtime_stopped = true")));
  assert.equal((await evaluatePublicApiGate(db, TENANT, { env: realEnv })).reason, 'emergency_stopped');
  assert.equal((await evaluateWebhookEgressGate(db, TENANT, { env: realEnv })).reason, 'emergency_stopped');
  assert.equal((await evaluateExternalSyncGate(db, TENANT, { env: synthEnv, isTestAdapter: true })).reason, 'emergency_stopped');
  await runWithTenant(TENANT, () => db.write((q) => q("update rock.ai_environment_control set runtime_stopped = false where id = 1")));
});

test('PR #22 P1-3: deliverWebhookDeliveries enforces egress_channel_policy.allowed_hosts at delivery boundary', async () => {
  let approvedHits = 0;
  let unapprovedHits = 0;
  const approvedServer: Server = createServer((_req, res) => { approvedHits += 1; res.writeHead(200); res.end('ok'); });
  const unapprovedServer: Server = createServer((_req, res) => { unapprovedHits += 1; res.writeHead(200); res.end('ok'); });
  await Promise.all([
    new Promise<void>((resolve, reject) => { approvedServer.once('error', reject); approvedServer.listen(0, '127.0.0.1', () => resolve()); }),
    new Promise<void>((resolve, reject) => { unapprovedServer.once('error', reject); unapprovedServer.listen(0, '127.0.0.1', () => resolve()); }),
  ]);
  const approvedPort = (approvedServer.address() as { port: number }).port;
  const unapprovedPort = (unapprovedServer.address() as { port: number }).port;
  const prevMode = process.env.ROCK_DATA_MODE;
  const prevSwitch = process.env.ROCK_WEBHOOK_EGRESS_ENABLED;
  let epApprovedId = '';
  let epUnapprovedId = '';
  try {
    process.env.ROCK_DATA_MODE = 'real';
    delete process.env.ROCK_WEBHOOK_EGRESS_ENABLED;
    const pol = await api(USER.director, 'PUT', '/admin/egress-policies/webhook', {
      enabled: true,
      allowedHosts: [`127.0.0.1:${approvedPort}`],
      purpose: 'Approved host check',
      expiresAt: '2030-01-01T00:00:00Z',
    });
    assert.equal(pol.status, 200);

    const epOk = await api(USER.director, 'POST', '/webhooks', {
      name: 'approved-ep',
      url: `http://127.0.0.1:${approvedPort}/hook`,
      events: ['webhook.ping'],
      active: true,
    });
    assert.equal(epOk.status, 201);
    epApprovedId = epOk.body.id;

    const epBad = await api(USER.director, 'POST', '/webhooks', {
      name: 'unapproved-ep',
      url: `http://127.0.0.1:${unapprovedPort}/hook`,
      events: ['webhook.ping'],
      active: true,
    });
    assert.equal(epBad.status, 201);
    epUnapprovedId = epBad.body.id;

    assert.equal((await api(USER.director, 'POST', `/webhooks/${epApprovedId}/test`, {})).status, 202);
    assert.equal((await api(USER.director, 'POST', `/webhooks/${epUnapprovedId}/test`, {})).status, 202);

    const result = await deliverWebhookDeliveries(db);
    assert.equal(result.delivered, 1);
    assert.equal(result.failed, 1);
    assert.equal(approvedHits, 1);
    assert.equal(unapprovedHits, 0);

    const badDeliveries = await api(USER.director, 'GET', `/webhooks/${epUnapprovedId}/deliveries`);
    assert.equal(badDeliveries.status, 200);
    assert.equal(badDeliveries.body.deliveries[0].status, 'failed');
    assert.match(badDeliveries.body.deliveries[0].last_error, /WEBHOOK_DESTINATION_BLOCKED/);

    // When egressGate.allowed is false (env switch OFF), deliverWebhookDeliveries must leave deliveries untouched.
    assert.equal((await api(USER.director, 'POST', `/webhooks/${epApprovedId}/test`, {})).status, 202);
    process.env.ROCK_WEBHOOK_EGRESS_ENABLED = 'false';
    const blockedRes = await deliverWebhookDeliveries(db);
    assert.equal(blockedRes.delivered, 0);
    assert.equal(blockedRes.failed, 0);
    assert.equal(approvedHits, 1);
  } finally {
    if (prevMode === undefined) delete process.env.ROCK_DATA_MODE; else process.env.ROCK_DATA_MODE = prevMode;
    if (prevSwitch === undefined) delete process.env.ROCK_WEBHOOK_EGRESS_ENABLED; else process.env.ROCK_WEBHOOK_EGRESS_ENABLED = prevSwitch;
    await runWithTenant(TENANT, () => db.write(async (q) => {
      if (epApprovedId || epUnapprovedId) {
        const ids = [epApprovedId, epUnapprovedId].filter(Boolean);
        await q('delete from rock.webhook_delivery where tenant_id = $1 and endpoint_id = any($2::uuid[])', [TENANT, ids]);
        await q('delete from rock.webhook_endpoint where tenant_id = $1 and id = any($2::uuid[])', [TENANT, ids]);
      }
      await q("delete from rock.egress_channel_policy where tenant_id = $1 and channel = 'webhook'", [TENANT]);
    }));
    await Promise.all([
      new Promise<void>((resolve) => approvedServer.close(() => resolve())),
      new Promise<void>((resolve) => unapprovedServer.close(() => resolve())),
    ]);
  }
});
