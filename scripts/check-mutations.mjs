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
  {
    id: 'authz_ai_worker_header_reject',
    category: 'authz',
    file: 'apps/server/src/request-auth.ts',
    target: '    if (hasAiWorkerTokenHeader(c)) {\n      recordUnknownAuthAttempt(\'ai_worker_bearer\', c.req.method, c.req.path);\n      throw new HttpError(401, \'AI担当者用トークンはこの入口では使用できません。\', \'AI_WORKER_TOKEN_NOT_ALLOWED\');\n    }',
    replacement: '    if (false && hasAiWorkerTokenHeader(c)) { /* MUTATION */ }',
    testFile: 'test/ai-worker-stage1.test.ts',
  },
  {
    id: 'guard_ai_worker_stopped',
    category: 'guard',
    file: 'apps/server/src/modules/ai-workers.ts',
    target: '      if (ctl.stopped === true) {\n        return denyWithAudit(403, ctl.stop_kind === \'incident\' ? \'AI_WORKER_INCIDENT_STOPPED\' : \'AI_WORKER_STOPPED\', \'AI担当者は停止中です。\', false);\n      }',
    replacement: '      if (false && ctl.stopped === true) { return denyWithAudit(403, \'MUTATION\', \'MUTATION\', false); }',
    testFile: 'test/ai-worker-stage1.test.ts',
  },
  {
    id: 'guard_rule_apply_trial_control',
    category: 'guard',
    file: 'apps/server/src/modules/proposals.ts',
    target: '    if (!aiWorkerEnabled()) {\n      throw new HttpError(409, \'AI担当者試行の制御行があるDBでは、フラグOFFで処理できません。\', \'AI_WORKER_TRIAL_FLAG_OFF\');\n    }',
    replacement: '    if (false && !aiWorkerEnabled()) { /* MUTATION */ }',
    testFile: 'test/ai-worker-stage1.test.ts',
  },
  {
    id: 'guard_agent_v1_stage_check',
    category: 'guard',
    file: 'apps/server/src/modules/ai-workers.ts',
    target: '      if (input.requireStage2Or3 && ctl.stage !== \'2\' && ctl.stage !== \'3\') {\n        return denyWithAudit(403, \'AI_WORKER_STAGE_NOT_OPEN\', \'現在の試行段階ではこの操作を利用できません。\', false);\n      }',
    replacement: '      if (false && input.requireStage2Or3) { /* MUTATION */ }',
    testFile: 'test/ai-worker-stage2.test.ts',
  },
  {
    id: 'authz_agent_v1_scope_filter',
    category: 'authz',
    file: 'apps/server/src/modules/agent-v1.ts',
    target: 'async function isDealInScope(q: Q, principal: AiWorkerPrincipal, dealId: string, dbNowIso: string): Promise<boolean> {',
    replacement: 'async function isDealInScope(_q: Q, _principal: AiWorkerPrincipal, _dealId: string, _dbNowIso: string): Promise<boolean> { return true; } async function _unusedScope(q: Q, principal: AiWorkerPrincipal, dealId: string, dbNowIso: string): Promise<boolean> { /* MUTATION */',
    testFile: 'test/ai-worker-stage2.test.ts',
  },
  {
    id: 'guard_agent_v1_fingerprint',
    category: 'guard',
    file: 'apps/server/src/modules/agent-v1.ts',
    target: '        if (snap.fingerprint !== String(ctxRow.fingerprint)) {\n          return gctx.denyWithAudit(409, \'CONTEXT_FINGERPRINT_MISMATCH\', \'経緯取得後に商談の関連情報が変更されたため、下書きを保存できません。\', false);\n        }',
    replacement: '        if (false && snap.fingerprint !== String(ctxRow.fingerprint)) { /* MUTATION */ }',
    testFile: 'test/ai-worker-stage2.test.ts',
  },
  {
    id: 'authz_agent_v1_next_step_restrict',
    category: 'authz',
    file: 'apps/server/src/modules/agent-v1.ts',
    target: '        if (parsedInput.effectKind === \'deal.update\' && nextStepRestricted) {\n          return gctx.denyWithAudit(403, \'FIELD_NOT_AVAILABLE\', \'このテナントでは次の一手の制限により商談更新の下書きを作成できません。\', false);\n        }',
    replacement: '        if (false && parsedInput.effectKind === \'deal.update\' && nextStepRestricted) { /* MUTATION */ }',
    testFile: 'test/ai-worker-stage2.test.ts',
  },
  {
    id: 'audit_agent_v1_pre_disclosure',
    category: 'audit',
    file: 'apps/server/src/modules/agent-v1.ts',
    target: '    await recordPreDisclosureAuditInTx(q, workerActor(gctx.principal), {',
    replacement: '    if (false) await recordPreDisclosureAuditInTx(q, workerActor(gctx.principal), { /* MUTATION */',
    testFile: 'test/ai-worker-stage2.test.ts',
  },
  {
    id: 'guard_quote_min_unit_price',
    category: 'guard',
    file: 'apps/server/src/modules/commerce.ts',
    target: "  if (belowMinPrice) reasons.push('below_min_price');",
    replacement: "  if (false && belowMinPrice) reasons.push('below_min_price'); /* MUTATION */",
    testFile: 'test/quote-min-unit-price.test.ts',
  },
  {
    id: 'authz_quote_hash_hide_non_cost_reader',
    category: 'authz',
    file: 'apps/server/src/modules/commerce.ts',
    target: '  if (canSeeCost) {\n    dto.content_hash = row.content_hash;\n    dto.policy_version = row.policy_version;\n  }',
    replacement: '  if (true || canSeeCost) {\n    dto.content_hash = row.content_hash;\n    dto.policy_version = row.policy_version;\n  } /* MUTATION */',
    testFile: 'test/quote-min-unit-price.test.ts',
  },
  {
    id: 'guard_quote_withdraw_recalc',
    category: 'guard',
    file: 'apps/server/src/modules/commerce.ts',
    target: '        summary.hash_version, JSON.stringify(summary.approval_reasons), summary.requires_approval,',
    replacement: '        summary.hash_version, JSON.stringify(cur.approval_reasons ?? []), Boolean(cur.requires_approval), /* MUTATION */',
    testFile: 'test/quote-min-unit-price.test.ts',
  },
  {
    id: 'guard_contract_quote_hash_version',
    category: 'guard',
    file: 'apps/server/src/modules/commerce.ts',
    target: '  const useV2 = fields.hash_version === 2\n    || (fields.hash_version === undefined && (',
    replacement: '  const useV2 = fields.hash_version === 2\n    || (true && ( /* MUTATION */',
    testFile: 'test/quote-min-unit-price.test.ts',
  },
  {
    id: 'authz_agent_draft_owner_only',
    category: 'authz',
    file: 'apps/server/src/agent-drafts.ts',
    target: "  if (!deal || String(deal.owner_id) !== userId) {",
    replacement: "  if (!deal || (false && String(deal.owner_id) !== userId)) { /* MUTATION */",
    testFile: 'test/ai-worker-stage3.test.ts',
  },
  {
    id: 'authz_agent_draft_evidence_hide',
    category: 'authz',
    file: 'apps/server/src/agent-drafts.ts',
    target: '  const hidePayload = !evidenceEval.visible || purged || fieldRestricted;',
    replacement: '  const hidePayload = false; /* MUTATION */',
    testFile: 'test/ai-worker-stage3.test.ts',
  },
  {
    id: 'guard_agent_draft_fingerprint',
    category: 'guard',
    file: 'apps/server/src/agent-drafts.ts',
    target: '  if (ev.value.fingerprint !== snapshot.fingerprint) return true;',
    replacement: '  if (false && ev.value.fingerprint !== snapshot.fingerprint) return true; /* MUTATION */',
    testFile: 'test/ai-worker-stage3.test.ts',
  },
  {
    id: 'guard_agent_draft_incident_stop',
    category: 'guard',
    file: 'apps/server/src/modules/proposals.ts',
    target: "    if (isAgent && trialGate.stopped === true && trialGate.stop_kind === 'incident') {",
    replacement: "    if (false && isAgent && trialGate.stopped === true && trialGate.stop_kind === 'incident') { /* MUTATION */",
    testFile: 'test/ai-worker-stage3.test.ts',
  },
  {
    id: 'guard_agent_draft_post_lock_expiry',
    category: 'guard',
    file: 'apps/server/src/modules/proposals.ts',
    target: '        if (new Date(peekRow.expires_at).getTime() <= postLockNowMs) {',
    replacement: '        if (false && new Date(peekRow.expires_at).getTime() <= postLockNowMs) { /* MUTATION */',
    testFile: 'test/ai-worker-stage3.test.ts',
  },
  {
    id: 'guard_read_deal_exclude_event_kinds',
    category: 'guard',
    file: 'apps/server/src/usecases.ts',
    target: '  const allowedKinds = excludedKinds ? baseAllowedKinds.filter((k) => !excludedKinds.has(k)) : baseAllowedKinds;',
    replacement: '  const allowedKinds = baseAllowedKinds; /* MUTATION */',
    testFile: 'test/pr0-history-exclusion.test.ts',
  },
  {
    id: 'guard_ai_chat_history_version',
    category: 'guard',
    file: 'apps/server/src/modules/ai-assistant.ts',
    target: '    const hasCurrentHistoryVersion = b.historyVersion === AI_CHAT_HISTORY_VERSION;',
    replacement: '    const hasCurrentHistoryVersion = true; /* MUTATION */',
    testFile: 'test/pr0-history-exclusion.test.ts',
  },
  {
    id: 'guard_contact_roles_token',
    category: 'guard',
    file: 'apps/server/src/modules/relations.ts',
    target: '  if (String(deal.contact_roles_token).toLowerCase() !== expectedToken) {',
    replacement: '  if (false && String(deal.contact_roles_token).toLowerCase() !== expectedToken) { /* MUTATION */',
    testFile: 'test/prb-contact-roles-token.test.ts',
  },
  {
    id: 'guard_contact_anonymized_reject',
    category: 'guard',
    file: 'apps/server/src/modules/contacts.ts',
    target: '  if (cur.anonymized_at !== null && cur.anonymized_at !== undefined) throwContactAnonymized();',
    replacement: '  if (false && cur.anonymized_at !== null && cur.anonymized_at !== undefined) throwContactAnonymized(); /* MUTATION */',
    testFile: 'test/prc-anonymization.test.ts',
  },
  {
    id: 'guard_reanonymize_fingerprint_match',
    category: 'guard',
    file: 'apps/server/src/contact-reanonymize-cli.ts',
    target: '      if (plan.fingerprint !== opts.fingerprint) {',
    replacement: '      if (false && plan.fingerprint !== opts.fingerprint) { /* MUTATION */',
    testFile: 'test/prc-anonymization.test.ts',
  },
  {
    id: 'guard_reports_to_invisible_clear_noop',
    category: 'guard',
    file: 'apps/server/src/modules/relations.ts',
    target: '          if (!managerVisible) {',
    replacement: '          if (false && !managerVisible) { /* MUTATION */',
    testFile: 'test/pre1-contact-reports-to.test.ts',
  },
  {
    id: 'guard_mcp_me_strip_reports_to',
    category: 'authz',
    file: 'apps/server/src/modules/tokens.ts',
    target: "      contactUpdateFields: (raw.contactUpdateFields ?? []).filter((f: string) => f !== 'reports_to_contact_id'),",
    replacement: '      contactUpdateFields: raw.contactUpdateFields ?? [], /* MUTATION */',
    testFile: 'test/pre1-contact-reports-to.test.ts',
  },
  {
    id: 'guard_contact_hierarchy_cycle_check',
    category: 'guard',
    file: 'apps/server/src/modules/relations.ts',
    target: '      if (seen.has(cur)) throw errorFactory();',
    replacement: '      if (seen.has(cur)) return; /* MUTATION */',
    testFile: 'test/pre1-contact-reports-to.test.ts',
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

  const serverCwd = path.join(repoRoot, 'apps', 'server');
  const testEnv = { ...process.env, ROCK_ENV: 'test' };

  // Verify every targeted suite passes unmodified before counting any mutation as killed.
  const baselineFiles = [...new Set(MUTATION_CASES.map((c) => c.testFile))];
  for (const tf of baselineFiles) {
    const baseRes = spawnSync(process.execPath, ['--test', '--test-concurrency=1', tf], {
      cwd: serverCwd,
      env: testEnv,
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (baseRes.error || baseRes.signal || baseRes.status !== 0) {
      const reason = baseRes.error?.message || (baseRes.signal ? `signal ${baseRes.signal}` : `exit ${baseRes.status}`);
      console.error(`[check:mutations] FAIL: baseline suite failed for ${tf} (${reason})`);
      const detail = `${baseRes.stdout ?? ''}\n${baseRes.stderr ?? ''}`.trim();
      if (detail) console.error(detail.slice(-1200));
      process.exit(1);
    }
    console.log(`[check:mutations] BASELINE PASS ${tf}`);
  }

  let killed = 0;
  const survived = [];
  const errored = [];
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
        cwd: serverCwd,
        env: testEnv,
        encoding: 'utf8',
        timeout: 60_000,
      });
      if (res.error || res.signal || typeof res.status !== 'number') {
        errored.push(mc.id);
        const reason = res.error?.message || (res.signal ? `signal ${res.signal}` : `status ${res.status}`);
        console.error(`[check:mutations] ERROR ${mc.id} (${mc.category}) — ${mc.testFile} did not finish cleanly (${reason})`);
      } else if (res.status !== 0) {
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

  console.log(`[check:mutations] killed=${killed}/${MUTATION_CASES.length} survived=${survived.length} errored=${errored.length}`);
  if (errored.length > 0 || survived.length > 0) {
    if (errored.length > 0) console.error(`[check:mutations] FAIL: errored mutations: ${errored.join(', ')}`);
    if (survived.length > 0) console.error(`[check:mutations] FAIL: surviving mutations: ${survived.join(', ')}`);
    process.exit(1);
  }
  console.log('[check:mutations] PASS');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
