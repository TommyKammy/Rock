import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { resolveAppDbConfig } from '../src/index.ts';

test('resolveAppDbConfig preserves SSL, application_name, and IPv6 host normalization while rejecting routing overrides', () => {
  const sslCfg = resolveAppDbConfig('rock_mvp', {
    ROCK_APP_URL: 'postgres://db.example.test:5432/other?sslmode=verify-full&application_name=rock&connect_timeout=5',
    ROCK_APP_PASSWORD: 'test-password-only',
  });
  assert.equal(sslCfg.host, 'db.example.test');
  assert.equal(sslCfg.port, 5432);
  assert.equal(sslCfg.database, 'rock_mvp');
  assert.equal(sslCfg.user, 'rock_app');

  const sslClient = new pg.Client({ connectionString: sslCfg.connectionString });
  assert.ok(sslClient.ssl, 'sslmode=verify-full must remain enabled on pg.Client');
  assert.equal((sslClient as any).connectionParameters.application_name, 'rock');
  assert.equal(sslClient.database, 'rock_mvp');
  assert.equal(sslClient.user, 'rock_app');

  const v6Cfg = resolveAppDbConfig('rock_mvp_test_v6', {
    ROCK_APP_URL: 'postgres://[::1]:55440/rock_mvp_test_v6?application_name=rock-v6',
  });
  assert.equal(v6Cfg.host, '::1');
  const v6Client = new pg.Client({ connectionString: v6Cfg.connectionString });
  assert.equal(v6Client.host, '::1');
  assert.equal((v6Client as any).connectionParameters.application_name, 'rock-v6');

  for (const bad of [
    'postgres://127.0.0.1:55440/rock?host=db.remote.example',
    'postgres://127.0.0.1:55440/rock?HOST=db.remote.example',
    'postgres://127.0.0.1:55440/rock?hostaddr=10.0.0.1',
    'postgres://127.0.0.1:55440/rock?port=6543',
    'postgres://127.0.0.1:55440/rock?dbname=other',
    'postgres://127.0.0.1:55440/rock?service=prod',
    'postgres://127.0.0.1:55440/rock?passfile=/tmp/p',
    'postgres://127.0.0.1,127.0.0.2:55440/rock',
    'postgres://127.0.0.1%2c127.0.0.2:55440/rock',
    'http://127.0.0.1:55440/rock',
  ]) {
    assert.throws(() => resolveAppDbConfig('rock_mvp', { ROCK_APP_URL: bad }), `should reject ${bad}`);
  }
});
