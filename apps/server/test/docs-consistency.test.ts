import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const REPO_ROOT = new URL('../../../', import.meta.url).pathname;

function latestMigrationFile(): string {
  const dir = join(REPO_ROOT, 'packages/db/migrations');
  const files = readdirSync(dir)
    .filter((f) => /^\d{3}_.+\.sql$/.test(f))
    .sort();
  assert.ok(files.length > 0, 'expected at least one migration file');
  return files[files.length - 1]!;
}

test('docs consistency: latest migration and schema counts stay aligned across canonical docs', () => {
  const latest = latestMigrationFile();
  const latestNum = latest.slice(0, 3);

  const dataOwnership = readFileSync(join(REPO_ROOT, 'docs/data-ownership.md'), 'utf8');
  assert.ok(
    dataOwnership.includes(latest),
    `docs/data-ownership.md must reference latest migration ${latest}`,
  );
  const doTotal = dataOwnership.match(/全 \*\*(\d+) テーブル\*\*/)?.[1];
  const doRls = dataOwnership.match(/RLS 有効 \*\*(\d+)\*\*/)?.[1];
  assert.ok(doTotal && doRls, 'docs/data-ownership.md must declare total and RLS table counts');

  const operations = readFileSync(join(REPO_ROOT, 'docs/operations.md'), 'utf8');
  assert.ok(
    operations.includes(`移行 \`${latestNum}\``),
    `docs/operations.md must reference migration ${latestNum}`,
  );
  assert.ok(
    operations.includes(`全${doRls}表`) && operations.includes(`全${doTotal}表`),
    `docs/operations.md table counts must match docs/data-ownership.md (RLS ${doRls} / total ${doTotal})`,
  );

  const handoff = readFileSync(join(REPO_ROOT, 'docs/handoff.md'), 'utf8');
  assert.ok(
    handoff.includes(latest),
    `docs/handoff.md must reference latest migration ${latest}`,
  );
  assert.ok(
    handoff.includes(`全${doTotal}表`) || handoff.includes(`全${doTotal}テーブル`) || handoff.includes(`全 ${doTotal} テーブル`),
    `docs/handoff.md must match docs/data-ownership.md total table count (${doTotal})`,
  );

  const securityMd = readFileSync(join(REPO_ROOT, 'SECURITY.md'), 'utf8');
  assert.ok(
    securityMd.includes(`移行 \`${latestNum}\``),
    `SECURITY.md must reference latest migration ${latestNum}`,
  );
  assert.ok(
    securityMd.includes(`**${doRls}表**`) && securityMd.includes(`全${doTotal}表`),
    `SECURITY.md table counts must match docs/data-ownership.md (RLS ${doRls} / total ${doTotal})`,
  );

  for (const envVar of [
    'ROCK_PUBLIC_API_ENABLED',
    'ROCK_WEBHOOK_EGRESS_ENABLED',
    'ROCK_EXTERNAL_SYNC_ENABLED',
    'ROCK_EXTERNAL_SYNC_ALLOW_IN_SYNTHETIC',
  ]) {
    assert.ok(operations.includes(envVar), `docs/operations.md must document ${envVar}`);
  }
});

test('docs consistency: OpenFGA is not listed as an active dependency or active feature in canonical docs', () => {
  const serverPkg = readFileSync(join(REPO_ROOT, 'apps/server/package.json'), 'utf8');
  assert.equal(/openfga/i.test(serverPkg), false);
  const ops = readFileSync(join(REPO_ROOT, 'docs/operations.md'), 'utf8');
  assert.equal(/ROCK_OPENFGA_/i.test(ops), false);
  const securityMd = readFileSync(join(REPO_ROOT, 'SECURITY.md'), 'utf8');
  assert.equal(/任意の OpenFGA|OpenFGA 同期は二次投影/.test(securityMd), false);
  const dataOwnership = readFileSync(join(REPO_ROOT, 'docs/data-ownership.md'), 'utf8');
  assert.equal(/任意の OpenFGA|OpenFGA 同期/.test(dataOwnership), false);
});
