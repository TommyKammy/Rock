import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { runProposalInvestigationCli } from '../src/proposal-investigate-cli.ts';
import { runProposalReconcileCli } from '../src/proposal-reconcile-cli.ts';

const DB = 'rock_mvp_test_proposal_cli'; let db: ReturnType<typeof openDb>; let dealId: string; let targetId: string;
before(async () => {
  await setup(DB, true); db = openDb(DB);
  const d = (await db.read((q) => q('select id from rock.deal where tenant_id=$1 and archived_at is null limit 1', [TENANT]))).rows[0]; dealId = d.id; targetId = randomUUID();
  await db.write((q) => q("insert into rock.ai_change_proposal (id, tenant_id, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, created_by, expires_at) values ($1,$2,$3,'deal.update',1,$4::jsonb,$5::jsonb,$6::jsonb,ARRAY['next_step'],$7::jsonb,$8, now()+interval '7 days')", [targetId, TENANT, dealId, JSON.stringify({ next_step: '旧次の一手' }), JSON.stringify({ next_step: '調査対象の提案値' }), JSON.stringify({ inputSha256: 'a'.repeat(64), inputChars: 12, sourceDealVersion: 1 }), JSON.stringify({ ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_line_v3'] }), USER.aoki]));
});
after(async () => { await db.close(); });
const auditCount = async () => Number((await db.read((q) => q("select count(*)::int as n from rock.audit_event where action='ai_proposal.investigation_viewed'"))).rows[0].n);
const baseArgs = () => { const expires = new Date(Date.now() + 3600 * 1000).toISOString(); return ['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261225-01', '--target-id', targetId, '--expires-at', expires]; };

test('WP6/D26/D34 investigation CLI records the viewing audit before returning payload; reconcile CLI is read-only and N4 requires ROCK_DB', async () => {
  await assert.rejects(() => runProposalInvestigationCli(baseArgs(), {}), /ROCK_DB/);
  await assert.rejects(() => runProposalInvestigationCli(['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261301-01', '--target-id', targetId, '--expires-at', new Date(Date.now() + 3600000).toISOString()], { ROCK_DB: DB }), /実在する日付/);
  await assert.rejects(() => runProposalInvestigationCli(['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261225-01', '--target-id', targetId, '--expires-at', new Date(Date.now() + 73 * 3600000).toISOString()], { ROCK_DB: DB }), /72時間/);
  await assert.rejects(() => runProposalInvestigationCli(['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261225-01', '--target-id', targetId, '--expires-at', new Date(Date.now() - 1000).toISOString()], { ROCK_DB: DB }), /未来/);
  assert.equal(await auditCount(), 0, 'rejected CLI invocations never read or audit the payload');
  const result = await runProposalInvestigationCli(baseArgs(), { ROCK_DB: DB });
  assert.equal(result.db, DB); assert.equal(result.requestedBy, USER.aoki); assert.equal(result.auditAction, 'ai_proposal.investigation_viewed');
  assert.deepEqual(result.proposal.proposed_values, { next_step: '調査対象の提案値' });
  const audit = (await db.read((q) => q("select actor_id, object_type, object_id, outcome, detail from rock.audit_event where action='ai_proposal.investigation_viewed' order by id desc limit 1"))).rows[0];
  assert.equal(audit.actor_id, USER.aoki); assert.equal(audit.object_type, 'ai_proposal'); assert.equal(audit.object_id, targetId); assert.equal(audit.outcome, 'success');
  assert.deepEqual(Object.keys(audit.detail).sort(), ['approvalRef', 'expiresAt']); assert.equal(JSON.stringify(audit.detail).includes('調査対象の提案値'), false, 'payload values never enter the viewing audit');
  assert.equal(await auditCount(), 1);
  await db.write((q) => q('update rock.app_user set active=false where id=$1', [USER.aoki]));
  try { await assert.rejects(() => runProposalInvestigationCli(baseArgs(), { ROCK_DB: DB }), /有効な利用者/); } finally { await db.write((q) => q('update rock.app_user set active=true where id=$1', [USER.aoki])); }
  assert.equal(await auditCount(), 1);
  await assert.rejects(() => runProposalReconcileCli(['--tenant-id', TENANT], {}), /ROCK_DB/);
  const rec = await runProposalReconcileCli(['--tenant-id', TENANT], { ROCK_DB: DB });
  assert.equal(rec.db, DB); assert.equal(rec.tenantId, TENANT); assert.equal(rec.appliedChecked, 0); assert.equal(rec.ok, true); assert.deepEqual(rec.discrepancies, []); assert.equal(typeof rec.executedAt, 'string');
  assert.equal((await db.read((q) => q('select count(*)::int as n from rock.ai_proposal_apply'))).rows[0].n, 0, 'reconcile CLI never writes');
});

test('WP6 reconcile matches deal_event by exact PostgreSQL timestamps (microseconds) and reports a clean applied proposal', async () => {
  const appliedId = randomUUID();
  await db.write(async (q) => {
    await q("insert into rock.ai_change_proposal (id, tenant_id, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, created_by, expires_at, status, decision_reason_code, decided_by, decided_at, applied_at, applied_by, retention_until) values ($1,$2,$3,'deal.update',1,$4::jsonb,$5::jsonb,$6::jsonb,ARRAY['next_step'],$7::jsonb,$8,now()+interval '7 days','applied',null,$8,now(),now(),$8,now()+interval '90 days')", [appliedId, TENANT, dealId, JSON.stringify({ next_step: '旧値' }), JSON.stringify({ next_step: '新値' }), JSON.stringify({ inputSha256: 'b'.repeat(64), inputChars: 10, sourceDealVersion: 1 }), JSON.stringify({ ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_line_v3'] }), USER.aoki]);
    await q("insert into rock.ai_proposal_apply (tenant_id, proposal_id, applied_by, applied_at, base_version, result_version, result, idempotency_key) select tenant_id, id, applied_by, applied_at, 1, 2, $2::jsonb, 'reconcile-precision-key' from rock.ai_change_proposal where tenant_id=$1 and id=$3", [TENANT, JSON.stringify({ effectKind: 'deal.update', status: 'applied', resultVersion: 2, resultRef: null }), appliedId]);
    await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, old_value, new_value) values ($1,$2,$3,'next_step','旧値','新値')", [TENANT, dealId, USER.aoki]);
    await q("insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'ai_proposal.applied','ai_proposal',$3,'success','{\"resultVersion\":2,\"resultRef\":null}'::jsonb)", [TENANT, USER.aoki, appliedId]);
  });
  const rec = await runProposalReconcileCli(['--tenant-id', TENANT], { ROCK_DB: DB });
  assert.equal(rec.db, DB); assert.equal(rec.appliedChecked, 1); assert.equal(rec.ok, true, JSON.stringify(rec.discrepancies)); assert.deepEqual(rec.discrepancies, []);
});
