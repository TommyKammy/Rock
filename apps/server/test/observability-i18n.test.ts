import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { createRedactedLogger, resetHttpLatencyForTest } from '../src/observability.ts';

const DB = 'rock_mvp_test_obs_i18n';
process.env.ROCK_DB = DB;
process.env.ROCK_MONITOR_TOKEN = 'test-monitor-token-at-least-16-chars';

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

test('Pino logger redacts sensitive fields and credentials from JSON output', () => {
  const chunks: string[] = [];
  const dest = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString('utf8'));
      cb();
    },
  });
  const testLogger = createRedactedLogger(dest);
  testLogger.info({
    email: 'root@example.com',
    management_note: 'root memo',
    req: { headers: { authorization: 'Bearer top-secret-token', cookie: 'sid=super-secret' } },
    deep: { nested: { access_token: 'oauth-acc', refresh_token: 'oauth-ref' } },
    payload: {
      token: 'tok-123',
      accessToken: 'acc-456',
      apiKey: 'key-789',
      secret: 'sec-000',
      password: 'pw-xyz',
      management_note: 'confidential memo',
      email: 'alice@example.com',
      safe: 'visible',
    },
  }, 'audit log');

  const raw = chunks.join('');
  for (const needle of ['root@example.com', 'root memo', 'oauth-acc', 'oauth-ref', 'top-secret-token', 'super-secret', 'tok-123', 'acc-456', 'key-789', 'sec-000', 'pw-xyz', 'confidential memo', 'alice@example.com']) {
    assert.ok(!raw.includes(needle), `Expected redacted output not to contain ${needle}`);
  }
  const parsed = JSON.parse(raw.trim());
  assert.equal(parsed.payload.safe, 'visible');
  assert.equal(parsed.email, '[REDACTED]');
  assert.equal(parsed.deep.nested.access_token, '[REDACTED]');
  assert.equal(parsed.req.headers.authorization, '[REDACTED]');
  assert.equal(parsed.payload.management_note, '[REDACTED]');
});

test('HTTP tracing sets X-Rock-Trace-Id and ops monitor reports numeric p50/p95 latency', async () => {
  resetHttpLatencyForTest();
  const h = await app.request('/api/healthz');
  assert.equal(h.status, 200);
  const traceId = h.headers.get('x-rock-trace-id');
  assert.ok(traceId && traceId.length >= 16);

  const mon = await app.request('/api/ops/monitor', {
    headers: { authorization: `Bearer ${process.env.ROCK_MONITOR_TOKEN}` },
  });
  assert.equal(mon.status, 200);
  const body = await mon.json() as any;
  assert.ok(body.latency);
  assert.equal(typeof body.latency.samples, 'number');
  assert.ok(body.latency.samples >= 1);
  assert.equal(typeof body.latency.p95Ms, 'number');
});

test('i18next endpoint resolves ja default, en query, Accept-Language, and falls back safely', async () => {
  const jaRes = await app.request('/api/i18n/messages');
  assert.equal(jaRes.status, 200);
  const ja = await jaRes.json() as any;
  assert.equal(ja.locale, 'ja');
  assert.equal(ja.messages['stage.won'], '受注');

  const enQuery = await app.request('/api/i18n/messages?lang=en');
  const en = await enQuery.json() as any;
  assert.equal(en.locale, 'en');
  assert.equal(en.messages['stage.won'], 'Won');

  const enHeader = await app.request('/api/i18n/messages', {
    headers: { 'accept-language': 'en-US,en;q=0.9' },
  });
  const enH = await enHeader.json() as any;
  assert.equal(enH.locale, 'en');
  assert.equal(enH.messages['nav.deals'], 'Deals');

  const weightedRes = await app.request('/api/i18n/messages', {
    headers: { 'accept-language': 'en;q=0, ja;q=0.8' },
  });
  const w = await weightedRes.json() as any;
  assert.equal(w.locale, 'ja');
  assert.equal(weightedRes.headers.get('vary'), 'Accept-Language');

  const unknownRes = await app.request('/api/i18n/messages?lang=fr');
  const fb = await unknownRes.json() as any;
  assert.equal(fb.locale, 'ja');
  assert.equal(fb.messages['nav.deals'], '商談');
});
