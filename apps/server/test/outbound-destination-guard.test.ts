import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { RedirectNotAllowedError, UnsafeProviderHostError, safeRequest } from '../src/ai-safe-http.ts';
import { buildOidcSafeFetch } from '../src/modules/auth.ts';
import { deliverWebhookDeliveries, validateWebhookUrl } from '../src/modules/webhooks.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_outbound_guard';
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy();

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
let targetServer: http.Server;
let targetPort = 0;
let targetHits = 0;
let redirectServer: http.Server;
let redirectPort = 0;
let okServer: http.Server;
let okPort = 0;
let okHits = 0;

function withEnv(patch: Record<string, string | undefined>, fn: () => void | Promise<void>) {
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(patch)) {
    prev[k] = process.env[k];
    if (patch[k] === undefined) delete process.env[k];
    else process.env[k] = patch[k];
  }
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<void>).then === 'function') {
      return (out as Promise<void>).finally(restore);
    }
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);

  targetServer = http.createServer((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', r));
  targetPort = (targetServer.address() as any).port;

  redirectServer = http.createServer((_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/stolen` });
    res.end('redirect');
  });
  await new Promise<void>((r) => redirectServer.listen(0, '127.0.0.1', r));
  redirectPort = (redirectServer.address() as any).port;

  okServer = http.createServer((_req, res) => {
    okHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"issuer":"https://issuer.example"}');
  });
  await new Promise<void>((r) => okServer.listen(0, '127.0.0.1', r));
  okPort = (okServer.address() as any).port;
});

after(async () => {
  await new Promise<void>((r) => targetServer.close(() => r()));
  await new Promise<void>((r) => redirectServer.close(() => r()));
  await new Promise<void>((r) => okServer.close(() => r()));
  await db.close();
});

test('validateWebhookUrl blocks private and single-label hosts in non-production unless allowlisted', () => {
  withEnv({ ROCK_ENV: 'test', NODE_ENV: undefined, ROCK_WEBHOOK_ALLOWED_HOSTS: undefined }, () => {
    for (const url of [
      'https://10.0.0.5/hook',
      'https://172.16.0.1/hook',
      'https://192.168.1.10/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://metadata.internal/hook',
      'https://litellm/hook',
      'https://[::ffff:10.0.0.1]:4000/hook',
    ]) {
      assert.throws(() => validateWebhookUrl(url), (e: any) => e.status === 422, url);
    }
    assert.equal(validateWebhookUrl(`http://127.0.0.1:${okPort}/hook`), `http://127.0.0.1:${okPort}/hook`);
    assert.equal(validateWebhookUrl('https://hooks.example.com/rock'), 'https://hooks.example.com/rock');
  });
  withEnv({ ROCK_ENV: 'test', NODE_ENV: undefined, ROCK_WEBHOOK_ALLOWED_HOSTS: 'internal-hook.internal:8443' }, () => {
    assert.equal(validateWebhookUrl('https://internal-hook.internal:8443/hook'), 'https://internal-hook.internal:8443/hook');
    assert.throws(() => validateWebhookUrl('https://other.internal/hook'), (e: any) => e.status === 422);
  });
  withEnv({ ROCK_ENV: 'production', NODE_ENV: undefined, ROCK_WEBHOOK_ALLOWED_HOSTS: undefined }, () => {
    assert.throws(() => validateWebhookUrl(`http://127.0.0.1:${okPort}/hook`), (e: any) => e.status === 422);
    assert.throws(() => validateWebhookUrl('https://127.0.0.1/hook'), (e: any) => e.status === 422);
  });
});

test('deliverWebhookDeliveries blocks DNS rebinding permanently with zero hits and rejects 302 redirects', async () => {
  await withEnv({ ROCK_ENV: 'test', NODE_ENV: undefined, ROCK_WEBHOOK_ALLOWED_HOSTS: undefined }, async () => {
    // DNS rebinding webhook: hostname looks public at registration time, resolves to loopback/private at connect time.
    const rebindEpRes = await app.request('/api/webhooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rock-user': USER.director },
      body: JSON.stringify({ name: 'Rebind', url: 'https://rebind.example.com/hook', events: ['webhook.ping'] }),
    });
    assert.equal(rebindEpRes.status, 201);
    const rebindEp = await rebindEpRes.json() as any;
    await app.request(`/api/webhooks/${rebindEp.id}/test`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-rock-user': USER.director }, body: '{}' });

    targetHits = 0;
    let lookupCalls = 0;
    const rebindResult = await deliverWebhookDeliveries(db.app!, {
      lookupImpl: ((_host: string, _opts: any, cb: any) => {
        lookupCalls += 1;
        cb(null, [{ address: '127.0.0.1', family: 4 }]);
      }) as any,
    });
    assert.equal(rebindResult.failed, 1);
    assert.ok(lookupCalls >= 1);
    assert.equal(targetHits, 0);
    const rebindRow = (await db.read((q) => q('select status, attempts, next_attempt_at, last_error from rock.webhook_delivery where endpoint_id = $1 order by id desc limit 1', [rebindEp.id]))).rows[0];
    assert.equal(rebindRow.status, 'failed');
    assert.equal(rebindRow.attempts, 1);
    assert.equal(rebindRow.next_attempt_at, null);
    assert.match(String(rebindRow.last_error), /^配信先が許可されていません（WEBHOOK_DESTINATION_BLOCKED \/ err_[0-9a-f]{16}）$/);

    // Deactivate rebind endpoint to isolate redirect test.
    await app.request(`/api/webhooks/${rebindEp.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-rock-user': USER.director }, body: JSON.stringify({ active: false }) });

    // Redirect webhook: 302 must NOT be followed and must record WEBHOOK_REDIRECT_REJECTED HTTP 302.
    const redirEpRes = await app.request('/api/webhooks', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-rock-user': USER.director },
      body: JSON.stringify({ name: 'Redirect', url: `http://127.0.0.1:${redirectPort}/hook`, events: ['webhook.ping'] }),
    });
    assert.equal(redirEpRes.status, 201);
    const redirEp = await redirEpRes.json() as any;
    await app.request(`/api/webhooks/${redirEp.id}/test`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-rock-user': USER.director }, body: '{}' });

    targetHits = 0;
    const redirResult = await deliverWebhookDeliveries(db.app!);
    assert.equal(redirResult.pending, 1);
    assert.equal(targetHits, 0, '302 target must never be requested');
    const redirRow = (await db.read((q) => q('select status, response_status, last_error from rock.webhook_delivery where endpoint_id = $1 order by id desc limit 1', [redirEp.id]))).rows[0];
    assert.equal(redirRow.status, 'pending');
    assert.equal(redirRow.response_status, 302);
    assert.match(String(redirRow.last_error), /^配信先のリダイレクトは拒否されました（WEBHOOK_REDIRECT_REJECTED HTTP 302 \/ err_[0-9a-f]{16}）$/);
  });
});

test('safeRequest rejects 302 redirects immediately when rejectRedirects is true', async () => {
  targetHits = 0;
  await assert.rejects(
    () => safeRequest(`http://127.0.0.1:${redirectPort}/v1/models`, {
      timeoutMs: 2000,
      maxBytes: 1024,
      policy: { allowExplicitLoopback: true, rejectRedirects: true },
    }),
    (e: unknown) => e instanceof RedirectNotAllowedError && e.status === 302,
  );
  assert.equal(targetHits, 0);
});

test('buildOidcSafeFetch allows configured issuer host, rejects 302 redirects, and blocks cross-host private DNS', async () => {
  await withEnv({ ROCK_ENV: 'production', NODE_ENV: undefined, ROCK_OIDC_ALLOWED_HOSTS: undefined }, async () => {
    // 1. Operator-fixed issuer host (even loopback when explicitly configured as ROCK_OIDC_ISSUER) is permitted.
    okHits = 0;
    const issuerFetch = buildOidcSafeFetch(new URL(`http://127.0.0.1:${okPort}`));
    const res = await issuerFetch(`http://127.0.0.1:${okPort}/.well-known/openid-configuration`, { method: 'GET' });
    assert.equal(res.status, 200);
    assert.equal(okHits, 1);
    const json = await res.json() as any;
    assert.equal(json.issuer, 'https://issuer.example');

    // 2. Redirect from issuer host is rejected without hitting target.
    targetHits = 0;
    const redirFetch = buildOidcSafeFetch(new URL(`http://127.0.0.1:${redirectPort}`));
    await assert.rejects(
      () => redirFetch(`http://127.0.0.1:${redirectPort}/.well-known/openid-configuration`, { method: 'GET' }),
      (e: unknown) => e instanceof RedirectNotAllowedError && e.status === 302,
    );
    assert.equal(targetHits, 0);

    // 3. Cross-host request to a hostname resolving to a private IP is blocked.
    await assert.rejects(
      () => buildOidcSafeFetch(
        new URL(`http://127.0.0.1:${okPort}`),
        ((_h: string, _opts: any, cb: any) => cb(null, [{ address: '10.0.0.8', family: 4 }])) as any,
      )('https://attacker-jwks.example.com/jwks', { method: 'GET' }),
      (e: unknown) => e instanceof UnsafeProviderHostError,
    );

    // 4. Cross-host literal loopback IP is blocked in production mode.
    await assert.rejects(
      () => issuerFetch(`http://127.0.0.1:${targetPort}/other`, { method: 'GET' }),
      (e: unknown) => e instanceof UnsafeProviderHostError,
    );
  });
});

test('P3-01: buildOidcSafeFetch preserves binary request bodies byte-for-byte, Headers, URLSearchParams, and 204 empty responses', async () => {
  const captured: { method: string; headers: http.IncomingHttpHeaders; body: Buffer }[] = [];
  let nextCode = 200;
  const echo = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      captured.push({ method: req.method ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(nextCode, nextCode === 204 ? {} : { 'content-type': 'application/json' });
      res.end(nextCode === 204 ? undefined : '{"ok":true}');
    });
  });
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
  const echoPort = (echo.address() as any).port;
  try {
    const oidcFetch = buildOidcSafeFetch(new URL(`http://127.0.0.1:${echoPort}`));
    const binary = new Uint8Array([0xff, 0x00, 0xfe, 0x80, 0x7f, 0xc3]);
    const headers = new Headers({ 'x-custom-test': 'yes', 'content-type': 'application/octet-stream' });
    const rBin = await oidcFetch(`http://127.0.0.1:${echoPort}/bin`, { method: 'POST', headers, body: binary });
    assert.equal(rBin.status, 200);
    assert.deepEqual([...captured[0].body], [...binary]);
    assert.equal(captured[0].headers['x-custom-test'], 'yes');

    const params = new URLSearchParams({ grant_type: 'authorization_code', code: 'abc' });
    const rForm = await oidcFetch(`http://127.0.0.1:${echoPort}/token`, { method: 'POST', body: params });
    assert.equal(rForm.status, 200);
    assert.equal(captured[1].body.toString('utf8'), 'grant_type=authorization_code&code=abc');
    assert.match(String(captured[1].headers['content-type']), /^application\/x-www-form-urlencoded/);

    nextCode = 204;
    const rEmpty = await oidcFetch(`http://127.0.0.1:${echoPort}/empty`, { method: 'GET' });
    assert.equal(rEmpty.status, 204);
    assert.equal(await rEmpty.text(), '');

    await assert.rejects(
      () => oidcFetch(`http://127.0.0.1:${echoPort}/bad`, { method: 'POST', body: { invalid: true } }),
      (e: unknown) => e instanceof TypeError,
    );
  } finally {
    await new Promise<void>((r) => echo.close(() => r()));
  }
});
