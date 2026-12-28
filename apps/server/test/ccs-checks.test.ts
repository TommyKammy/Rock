import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  extractMountedEntries,
  findCodeExecOrBoundaryViolations,
  findDirectDbDriverViolations,
  findMissingProfileEntries,
  findTxOutboundViolations,
} from '../../../scripts/check-architecture.mjs';
import { maskLocalUrls, scanTextForSecrets } from '../../../scripts/check-secrets.mjs';

test('C-09a: check-secrets detects shaped and unshaped secrets and masks only explicit local dev DB URLs', () => {
  const shaped = scanTextForSecrets('const k = "AKIA1234567890ABCDEF";', 'sample.ts');
  assert.ok(shaped.some((h) => h.kind === 'aws_access_key'));

  const unshaped = scanTextForSecrets('const clientSecret = "r4nD0m_A9b8C7d6E5f4G3h2";', 'sample.ts');
  assert.ok(unshaped.some((h) => h.kind === 'unshaped_secret'));

  const masked = maskLocalUrls('postgres://postgres:rock_local_only@127.0.0.1:55440/rock_mvp');
  assert.equal(masked.includes('rock_local_only'), false);

  const remote = maskLocalUrls('postgres://admin:S3cr3tPass12345@db.prod.example.com:5432/rock');
  assert.equal(remote.includes('S3cr3tPass12345'), true);

  const urlHits = scanTextForSecrets('ROCK_ADMIN_URL=postgres://admin:S3cr3tPass12345@db.prod.example.com:5432/rock', 'sample.env');
  assert.ok(urlHits.some((h) => h.kind === 'db_url_credential'));
  assert.equal(scanTextForSecrets('postgres://postgres:rock_local_only@127.0.0.1:55440/rock_mvp', 'sample.env').length, 0);
  assert.equal(scanTextForSecrets('postgres://rock_app:...@host/db', 'docs.md').length, 0);
});

test('C-01b/C-02a/C-02b/C-07a: check-architecture catches DB, boundary, eval, tx-outbound, and profile gaps', () => {
  assert.ok(findDirectDbDriverViolations({ dependencies: { mysql2: '^3.0.0' } }).length > 0);
  assert.equal(findDirectDbDriverViolations({ dependencies: { pg: '^8.23.1' } }).length, 0);

  assert.ok(findCodeExecOrBoundaryViolations("import { openDb } from '@rock/db';", 'apps/web/src/bad.ts').length > 0);
  assert.ok(findCodeExecOrBoundaryViolations("await q('delete from rock.deal');", 'apps/server/src/app.ts').length > 0);
  assert.ok(findCodeExecOrBoundaryViolations("const fn = new Function('return 1');", 'apps/server/src/mod.ts').length > 0);
  assert.equal(findCodeExecOrBoundaryViolations("const msg = 'eval(x) in string';", 'apps/server/src/mod.ts').length, 0);

  assert.ok(findTxOutboundViolations("await db.write(async (q) => { await fetch('https://evil.test'); });", 'x.ts').length > 0);
  assert.ok(findTxOutboundViolations("await db.read(async (q) => { await storage.get('k'); });", 'x.ts').length > 0);
  assert.equal(findTxOutboundViolations("await db.write(async (q) => { await q('select 1'); });", 'x.ts').length, 0);

  const entries = extractMountedEntries('mountAlpha(app, db); mountBeta(app, db);');
  assert.ok(entries.includes('mountAlpha') && entries.includes('mountBeta'));
  assert.ok(findMissingProfileEntries(entries, '| 入口 | 認証 |\n|---|---|\n| mountAlpha | session |').some((e) => e.includes('mountBeta')));
});
