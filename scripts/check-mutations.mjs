#!/usr/bin/env node
// Composable Core Standard v1.0 C-12d mutation check runner.
// Temporarily disables one security/audit/runtime guard at a time and asserts that the targeted test suite fails.
// Always restores the original file contents in a finally block.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MUTATION_CASES = [
  {
    id: 'authz_automation_admin',
    category: 'authz',
    file: 'apps/server/src/modules/automation.ts',
    target: 'return Boolean(ctx.isAdmin || roles.includes(\'manager\'));',
    replacement: 'return true; /* MUTATION */',
    testFile: 'test/automation.test.ts',
  },
  {
    id: 'authz_csrf_origin_bypass',
    category: 'authz',
    file: 'apps/server/src/request-auth.ts',
    target: '  if (parsed.origin !== expected || origin !== expected) {\n    throw new HttpError(403, \'リクエスト元を確認できませんでした。\');\n  }',
    replacement: '  if (false) { /* MUTATION */ }',
    testFile: 'test/ccs-phase-a.test.ts',
  },
  {
    id: 'audit_automation_next_step',
    category: 'audit',
    file: 'apps/server/src/modules/automation.ts',
    target: "            await recordAudit(q, systemActor, {\n              action: 'automation.update_deal_next_step',",
    replacement: "            if (false) await recordAudit(q, systemActor, {\n              action: 'automation.update_deal_next_step',",
    testFile: 'test/automation.test.ts',
  },
  {
    id: 'audit_mcp_pre_disclosure_fail_closed',
    category: 'audit',
    file: 'apps/server/src/modules/tokens.ts',
    target: '          await runWithTenant(token.tenantId, () => recordPreDisclosureAudit(db, token, {',
    replacement: '          if (false) await runWithTenant(token.tenantId, () => recordPreDisclosureAudit(db, token, {',
    testFile: 'test/pre-disclosure-audit.test.ts',
  },
  {
    id: 'guard_runtime_db_role_owner',
    category: 'guard',
    file: 'apps/server/src/runtime-config.ts',
    target: '  if (row.is_table_owner) errors.push(`実行用DBロール（${roleName}）が対象スキーマの表を所有しています（RLS をバイパスする恐れがあります）。`);',
    replacement: '  if (false && row.is_table_owner) errors.push(`MUTATION`);',
    testFile: 'test/ccs-phase-a.test.ts',
  },
  {
    id: 'guard_webhook_egress_gate',
    category: 'guard',
    file: 'apps/server/src/modules/webhooks.ts',
    target: '    if (!egressGate.allowed) continue;',
    replacement: '    if (false && !egressGate.allowed) continue; /* MUTATION */',
    testFile: 'test/egress-policy.test.ts',
  },
];

function runCli() {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const allowDirty = process.argv.includes('--allow-dirty');
  if (!allowDirty) {
    const targetFiles = [...new Set(MUTATION_CASES.map((c) => c.file))];
    const status = spawnSync('git', ['status', '--porcelain', '--', ...targetFiles], { cwd: repoRoot, encoding: 'utf8' });
    if (status.stdout.trim().length > 0) {
      console.error('[check:mutations] FAIL: target files have uncommitted changes; commit or pass --allow-dirty');
      process.exit(1);
    }
  }

  let killed = 0;
  const survived = [];
  for (const mc of MUTATION_CASES) {
    const absFile = path.join(repoRoot, mc.file);
    const original = fs.readFileSync(absFile, 'utf8');
    if (!original.includes(mc.target)) {
      console.error(`[check:mutations] FAIL: anchor not found for ${mc.id} in ${mc.file}`);
      process.exit(1);
    }
    const mutated = original.replace(mc.target, mc.replacement);
    try {
      fs.writeFileSync(absFile, mutated, 'utf8');
      const res = spawnSync(process.execPath, ['--test', '--test-concurrency=1', mc.testFile], {
        cwd: path.join(repoRoot, 'apps', 'server'),
        env: { ...process.env, ROCK_ENV: 'test' },
        encoding: 'utf8',
        timeout: 60_000,
      });
      if (res.status !== 0) {
        killed += 1;
        console.log(`[check:mutations] KILLED ${mc.id} (${mc.category}) by ${mc.testFile}`);
      } else {
        survived.push(mc.id);
        console.error(`[check:mutations] SURVIVED ${mc.id} (${mc.category}) — ${mc.testFile} still passed!`);
      }
    } finally {
      fs.writeFileSync(absFile, original, 'utf8');
    }
  }

  console.log(`[check:mutations] killed=${killed}/${MUTATION_CASES.length} survived=${survived.length}`);
  if (survived.length > 0) {
    console.error(`[check:mutations] FAIL: surviving mutations: ${survived.join(', ')}`);
    process.exit(1);
  }
  console.log('[check:mutations] PASS');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
