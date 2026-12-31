import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { dispatchOutbox } from '../src/outbox.ts';
import { deliverWebhookDeliveries } from '../src/modules/webhooks.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_webhooks';
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy();
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
let server: http.Server; let port = 0; let nextStatus = 200;
let received: { headers: http.IncomingHttpHeaders; body: string }[] = [];
/** When set, the hook server reports each arrival and holds its response until released, so tests can inspect an in-flight delivery. */
let hold: { arrived: () => void; released: Promise<void> } | null = null;
before(async () => {
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  await dispatchOutbox(db.app!);
  server = http.createServer((req, res) => { const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') }); const reply = () => { res.writeHead(nextStatus, { 'content-type': 'text/plain' }); res.end('ok'); }; if (hold) { hold.arrived(); void hold.released.then(reply); } else reply(); }); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as any).port;
});
after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];
const hookUrl = (path = '/hook') => 'http://127.0.0.1:' + port + path;
const expectedSig = (secret: string, body: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
async function createDeal(name: string) {
  const accounts = await get(USER.aoki, '/accounts');
  const r = await call(USER.aoki, 'POST', '/deals', { name, accountId: accounts[0].id, amount: 1000000, closeDate: '2027-02-01', stage: 'discovery' });
  assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body;
}

test('webhooks are admin-only, validated, and secrets are only returned at creation/rotation', async () => {
  assert.equal((await call(null, 'GET', '/webhooks')).status, 401);
  assert.equal((await call(USER.aoki, 'GET', '/webhooks')).status, 403);
  assert.equal((await call(USER.east, 'POST', '/webhooks', { name: 'x', url: hookUrl() })).status, 403);
  assert.ok((await one("select count(*)::int as n from rock.audit_event where action='webhook.list' and outcome='denied' and actor_id=$1", [USER.aoki]))?.n >= 1);
  const bad = [
    {}, { name: '', url: hookUrl() }, { name: 'a', url: 'ftp://example.test/x' }, { name: 'a', url: 'http://example.com/x' }, { name: 'a', url: 'https://user:pass@example.com/x' },
    { name: 'a', url: hookUrl(), events: [] }, { name: 'a', url: hookUrl(), events: ['nope'] }, { name: 'a', url: hookUrl(), events: ['deal.created', 'deal.created'] },
    { name: 'a', url: hookUrl(), events: ['*', 'deal.created'] }, { name: 'a', url: hookUrl(), active: 'yes' }, { name: 'a', url: hookUrl(), extra: true },
  ];
  for (const b of bad) assert.equal((await call(USER.director, 'POST', '/webhooks', b)).status, 422, JSON.stringify(b));
  const created = await call(USER.director, 'POST', '/webhooks', { name: '商談フック', url: hookUrl('/deal'), events: ['deal.created'] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.body.secret, /^whsec_/);
  assert.equal(created.body.active, true); assert.deepEqual(created.body.events, ['deal.created']);
  const listed = await get(USER.director, '/webhooks');
  const ep = listed.endpoints.find((e: any) => e.id === created.body.id);
  assert.ok(ep); assert.equal(Object.hasOwn(ep, 'secret'), false, 'list never exposes the signing secret');
  assert.ok(listed.availableEvents.includes('*') && listed.availableEvents.includes('deal.created'));
  const audit = await one("select detail from rock.audit_event where action='webhook.create' order by id desc limit 1");
  assert.equal(JSON.stringify(audit.detail).includes(created.body.secret), false, 'audit never stores the secret');
  assert.equal((await call(USER.director, 'PATCH', '/webhooks/not-a-uuid', { name: 'x' })).status, 404);
  assert.equal((await call(USER.director, 'PATCH', '/webhooks/' + created.body.id, {})).status, 422);
  assert.equal((await call(USER.director, 'PATCH', '/webhooks/' + created.body.id, { active: 'no' })).status, 422);
  const rotated = await call(USER.director, 'POST', '/webhooks/' + created.body.id + '/rotate-secret', {});
  assert.equal(rotated.status, 200, JSON.stringify(rotated.body)); assert.match(rotated.body.secret, /^whsec_/); assert.notEqual(rotated.body.secret, created.body.secret);
  const rotAudit = await one("select detail from rock.audit_event where action='webhook.rotate_secret' order by id desc limit 1");
  assert.equal(JSON.stringify(rotAudit.detail ?? {}).includes(rotated.body.secret), false);
  // Store for later tests.
  (globalThis as any).__webhookFirst = { id: created.body.id, secret: rotated.body.secret };
});

test('deal.created flows from outbox to subscribed webhook with valid HMAC signature; logs and test ping work', async () => {
  const { id, secret } = (globalThis as any).__webhookFirst as { id: string; secret: string };
  received = []; nextStatus = 200;
  const deal = await createDeal('Webhook検証商談');
  const dispatched = await dispatchOutbox(db.app!);
  assert.ok(dispatched.processed >= 1);
  const queued = (await rows('select * from rock.webhook_delivery where endpoint_id=$1 order by id', [id]))[0];
  assert.ok(queued); assert.equal(queued.status, 'pending'); assert.equal(queued.event_type, 'deal.created');
  const sent = await deliverWebhookDeliveries(db.app!);
  assert.equal(sent.delivered, 1, JSON.stringify(sent)); assert.equal(received.length, 1);
  const req = received[0]; const body = JSON.parse(req.body);
  assert.equal(req.headers['x-rock-event-type'], 'deal.created');
  assert.equal(req.headers['x-rock-signature'], expectedSig(secret, req.body));
  assert.equal(req.headers['x-rock-delivery-id'], String(queued.id));
  assert.equal(req.headers['x-rock-attempt'], '1');
  assert.equal(body.type, 'deal.created'); assert.equal(body.id, Number(queued.id)); assert.equal(body.data.stage, 'discovery'); assert.equal(body.data.aggregateId, deal.id); assert.equal(body.attempt, 1);
  const done = await one('select status, attempts, response_status, delivered_at, last_error from rock.webhook_delivery where id=$1', [queued.id]);
  assert.deepEqual([done.status, done.attempts, done.response_status, done.last_error], ['delivered', 1, 200, null]); assert.ok(done.delivered_at);
  // Replaying the delivery worker does not resend a delivered row.
  const again = await deliverWebhookDeliveries(db.app!);
  assert.equal(again.delivered, 0); assert.equal(received.length, 1);
  // Delivery log is admin-only and lists the successful delivery.
  const log = await get(USER.director, '/webhooks/' + id + '/deliveries');
  assert.equal(log.deliveries[0].id, Number(queued.id)); assert.equal(log.deliveries[0].status, 'delivered');
  assert.equal(Object.hasOwn(queued, 'secret'), false);
  assert.equal((await call(USER.aoki, 'GET', '/webhooks/' + id + '/deliveries')).status, 403);
  // Manual test ping uses the current secret; rotate and verify new signature.
  const newSecret = (await call(USER.director, 'POST', '/webhooks/' + id + '/rotate-secret', {})).body.secret as string;
  const ping = await call(USER.director, 'POST', '/webhooks/' + id + '/test', {});
  assert.equal(ping.status, 202, JSON.stringify(ping.body));
  received = [];
  const pingSent = await deliverWebhookDeliveries(db.app!);
  assert.equal(pingSent.delivered, 1); assert.equal(received.length, 1);
  assert.equal(received[0].headers['x-rock-event-type'], 'webhook.ping');
  assert.equal(received[0].headers['x-rock-signature'], expectedSig(newSecret, received[0].body));
  assert.notEqual(received[0].headers['x-rock-signature'], expectedSig(secret, received[0].body));
  // List exposes the latest delivery summary.
  const listed = await get(USER.director, '/webhooks');
  const ep = listed.endpoints.find((e: any) => e.id === id);
  assert.equal(ep.last_delivery.event_type, 'webhook.ping');
  // Deactivate the first endpoint so later tests isolate their own deliveries.
  const off1 = await call(USER.director, 'PATCH', '/webhooks/' + id, { active: false });
  assert.equal(off1.status, 200);
});

test('event filters and inactive endpoints suppress deliveries; retries back off then succeed or fail after max attempts', async () => {
  // Endpoint subscribed only to task.created does not receive deal.created.
  const filtered = await call(USER.director, 'POST', '/webhooks', { name: 'タスク専用', url: hookUrl('/task'), events: ['task.created'] });
  assert.equal(filtered.status, 201);
  const deal = await createDeal('フィルタ検証商談');
  await dispatchOutbox(db.app!);
  assert.equal((await rows('select 1 from rock.webhook_delivery where endpoint_id=$1', [filtered.body.id])).length, 0);
  // A deactivated endpoint also receives nothing.
  const wildcard = await call(USER.director, 'POST', '/webhooks', { name: '全イベント→無効化', url: hookUrl('/all'), events: ['*'] });
  assert.equal(wildcard.status, 201);
  const off = await call(USER.director, 'PATCH', '/webhooks/' + wildcard.body.id, { active: false });
  assert.equal(off.status, 200); assert.equal(off.body.active, false);
  await dispatchOutbox(db.app!);
  assert.equal((await rows('select 1 from rock.webhook_delivery where endpoint_id=$1', [wildcard.body.id])).length, 0);

  // Retry: 503 -> pending with backoff; next attempt succeeds.
  const retryEp = await call(USER.director, 'POST', '/webhooks', { name: '再試行', url: hookUrl('/retry'), events: ['webhook.ping'] });
  assert.equal(retryEp.status, 201);
  await call(USER.director, 'POST', '/webhooks/' + retryEp.body.id + '/test', {});
  received = []; nextStatus = 503;
  const first = await deliverWebhookDeliveries(db.app!);
  assert.equal(first.pending, 1, JSON.stringify(first)); assert.equal(received.length, 1);
  const row1 = await one('select id, status, attempts, response_status, last_error, next_attempt_at from rock.webhook_delivery where endpoint_id=$1 order by id desc limit 1', [retryEp.body.id]);
  assert.deepEqual([row1.status, row1.attempts, row1.response_status], ['pending', 1, 503]); assert.ok(row1.last_error.includes('503')); assert.ok(new Date(row1.next_attempt_at).getTime() > Date.now());
  const notDue = await deliverWebhookDeliveries(db.app!);
  assert.equal(notDue.delivered + notDue.pending + notDue.failed, 0, 'future next_attempt_at is not attempted immediately');
  await db.write((q) => q("update rock.webhook_delivery set next_attempt_at = now() - interval '1 second' where id = $1", [row1.id]));
  nextStatus = 200; received = [];
  const second = await deliverWebhookDeliveries(db.app!);
  assert.equal(second.delivered, 1); assert.equal(received.length, 1); assert.equal(received[0].headers['x-rock-attempt'], '2');
  assert.equal(received[0].headers['x-rock-signature'], expectedSig(retryEp.body.secret, received[0].body));
  const row2 = await one('select status, attempts from rock.webhook_delivery where id=$1', [row1.id]);
  assert.deepEqual([row2.status, row2.attempts], ['delivered', 2]);

  // Permanent failure after MAX_ATTEMPTS=8 consecutive failures.
  const failEp = await call(USER.director, 'POST', '/webhooks', { name: '失敗上限', url: hookUrl('/fail'), events: ['webhook.ping'] });
  assert.equal(failEp.status, 201);
  await call(USER.director, 'POST', '/webhooks/' + failEp.body.id + '/test', {});
  const failRow = await one('select id from rock.webhook_delivery where endpoint_id=$1 order by id desc limit 1', [failEp.body.id]);
  nextStatus = 500;
  for (let i = 1; i <= 8; i++) {
    await db.write((q) => q("update rock.webhook_delivery set next_attempt_at = now() - interval '1 second' where id = $1", [failRow.id]));
    await deliverWebhookDeliveries(db.app!);
  }
  const failed = await one('select status, attempts, next_attempt_at, response_status from rock.webhook_delivery where id=$1', [failRow.id]);
  assert.deepEqual([failed.status, failed.attempts, failed.next_attempt_at, failed.response_status], ['failed', 8, null, 500]);
  await db.write((q) => q("update rock.webhook_delivery set next_attempt_at = now() - interval '1 second' where id = $1", [failRow.id]));
  const noMore = await deliverWebhookDeliveries(db.app!);
  assert.equal(noMore.failed + noMore.pending + noMore.delivered, 0, 'failed deliveries stop retrying');

  // Deleting an endpoint removes it and its delivery history; audit records the delete.
  const del = await call(USER.director, 'DELETE', '/webhooks/' + retryEp.body.id, {});
  assert.equal(del.status, 200); assert.equal(del.body.deleted, true);
  assert.equal((await rows('select 1 from rock.webhook_delivery where endpoint_id=$1', [retryEp.body.id])).length, 0);
  assert.equal((await call(USER.director, 'DELETE', '/webhooks/' + retryEp.body.id, {})).status, 404);
  assert.ok((await one("select count(*)::int as n from rock.audit_event where action='webhook.delete'"))?.n >= 1);
  // Reps/admins of another tenant are out of scope by RLS; at least unauth/rep denied and no secret appears in logs API.
  assert.equal((await call(USER.director, 'GET', '/webhooks/' + filtered.body.id + '/deliveries?limit=5')).status, 200);
});

test('two-phase delivery: in-flight rows are claimed as processing and not resent by a concurrent worker; stale claims recover', async () => {
  const ep = await call(USER.director, 'POST', '/webhooks', { name: '並行配信', url: hookUrl('/concurrent'), events: ['webhook.ping'] });
  assert.equal(ep.status, 201);
  await call(USER.director, 'POST', '/webhooks/' + ep.body.id + '/test', {});
  received = []; nextStatus = 200;
  const arrived = Promise.withResolvers<void>(); const release = Promise.withResolvers<void>();
  hold = { arrived: arrived.resolve, released: release.promise };
  const firstRun = deliverWebhookDeliveries(db.app!);
  try {
    // If the run ends without sending anything, stop waiting and let the assertions below report it.
    await Promise.race([arrived.promise, firstRun]);
    const mid = await one('select status, claimed_at from rock.webhook_delivery where endpoint_id=$1 order by id desc limit 1', [ep.body.id]);
    assert.equal(mid.status, 'processing'); assert.ok(mid.claimed_at);
    const concurrent = await deliverWebhookDeliveries(db.app!);
    assert.equal(concurrent.delivered + concurrent.pending + concurrent.failed, 0, 'a concurrent worker skips in-flight processing rows');
  } finally { hold = null; release.resolve(); }
  const first = await firstRun;
  assert.equal(first.delivered, 1); assert.equal(received.length, 1);
  // A row stranded in processing (crash simulation) is recovered after the stale threshold and delivered exactly once.
  await call(USER.director, 'POST', '/webhooks/' + ep.body.id + '/test', {});
  const stuck = await one('select id from rock.webhook_delivery where endpoint_id=$1 order by id desc limit 1', [ep.body.id]);
  await db.write((q) => q("update rock.webhook_delivery set status='processing', claimed_at=now()-interval '20 minutes' where id=$1", [stuck.id]));
  received = [];
  const recovered = await deliverWebhookDeliveries(db.app!);
  assert.equal(recovered.delivered, 1); assert.equal(received.length, 1);
  const done = await one('select status, attempts, claimed_at from rock.webhook_delivery where id=$1', [stuck.id]);
  assert.deepEqual([done.status, done.attempts, done.claimed_at], ['delivered', 1, null]);
});
