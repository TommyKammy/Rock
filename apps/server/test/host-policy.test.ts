import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLoopbackHostname, isPrivateHostname } from '../src/host-policy.ts';
import { validateWebhookUrl } from '../src/modules/webhooks.ts';

test('host policy classifies loopback, private, mapped IPv6, single-label hosts and public fc/fd domains correctly', () => {
  for (const h of ['localhost', '127.0.0.1', '127.8.9.10', '::1', '[::1]']) assert.equal(isLoopbackHostname(h), true, h);
  for (const h of ['example.com', '10.0.0.1', '8.8.8.8']) assert.equal(isLoopbackHostname(h), false, h);
  for (const h of ['localhost', 'foo.localhost', 'api.auth.local', 'svc.internal', 'litellm', '10.0.0.1', '172.31.255.255', '192.168.1.2', '169.254.169.254', '100.64.0.1', '::1', 'fd00::1', 'fc00::1', 'fe80::1', '[::ffff:10.0.0.1]', '::ffff:a00:1', '::ffff:192.168.1.5']) {
    assert.equal(isPrivateHostname(h), true, h);
  }
  for (const h of ['example.com', 'fc-corp.example', 'fd-consulting.jp', '8.8.8.8', '172.32.0.1', '100.128.0.1', '2001:db8::1']) assert.equal(isPrivateHostname(h), false, h);
  const saved = { ROCK_ENV: process.env.ROCK_ENV, NODE_ENV: process.env.NODE_ENV };
  try {
    process.env.ROCK_ENV = 'production'; delete process.env.NODE_ENV;
    for (const url of ['https://[::ffff:10.0.0.1]:4000/hook', 'https://litellm/hook', 'https://metadata.internal/hook']) assert.throws(() => validateWebhookUrl(url), (e: any) => e.status === 422, url);
    assert.equal(validateWebhookUrl('https://fc-corp.example/hook'), 'https://fc-corp.example/hook');
  } finally {
    if (saved.ROCK_ENV === undefined) delete process.env.ROCK_ENV; else process.env.ROCK_ENV = saved.ROCK_ENV;
    if (saved.NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.NODE_ENV;
  }
});
