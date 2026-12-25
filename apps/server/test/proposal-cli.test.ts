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

test('WP6 M6: approval date cannot be future, approval number is pinned to its first audit/target/expiry, and output includes investigation context', async () => {
  const jstDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const futureDay = jstDay(new Date(Date.now() + 2 * 86400000)).replaceAll('-', '');
  await assert.rejects(() => runProposalInvestigationCli(['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-' + futureDay + '-01', '--target-id', targetId, '--expires-at', new Date(Date.now() + 3600000).toISOString()], { ROCK_DB: DB }), /未来日/);
  const before = await auditCount();
  const firstExpiry = new Date(Date.now() + 1800000).toISOString();
  const first = await runProposalInvestigationCli(['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261225-02', '--target-id', targetId, '--expires-at', firstExpiry], { ROCK_DB: DB });
  assert.ok(typeof first.viewingAuditId === 'number'); assert.ok(first.auditEventIds.includes(first.viewingAuditId)); assert.ok(first.currentValues && typeof first.currentValues === 'object'); assert.deepEqual(Object.keys(first.currentValues).sort(), ['next_step', 'next_step_due_date']); assert.equal(first.applyRecord, null); assert.deepEqual(first.historyEvents, []); assert.equal(first.createdTaskId, null);
  assert.equal(await auditCount(), before + 1);
  // Repeating the same approval cannot extend the expiry; the rejection happens before any audit or payload read.
  await assert.rejects(() => runProposalInvestigationCli(['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261225-02', '--target-id', targetId, '--expires-at', new Date(Date.parse(firstExpiry) + 60000).toISOString()], { ROCK_DB: DB }), /最初の閲覧監査で指定された期限/);
  assert.equal(await auditCount(), before + 1);
  // Reusing the approval number for a different target is rejected as well.
  const otherId = randomUUID();
  await db.write((q) => q("insert into rock.ai_change_proposal (id, tenant_id, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, created_by, expires_at) values ($1,$2,$3,'task.create',1,$4::jsonb,$5::jsonb,$6::jsonb,ARRAY['title','kind','priority'],$7::jsonb,$8,now()+interval '7 days')", [otherId, TENANT, dealId, JSON.stringify({}), JSON.stringify({ title: '別提案', kind: 'todo', priority: 'normal' }), JSON.stringify({ inputSha256: 'c'.repeat(64), inputChars: 4, sourceDealVersion: 1 }), JSON.stringify({ ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['task_line_v3'] }), USER.aoki]));
  await assert.rejects(() => runProposalInvestigationCli(['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261225-02', '--target-id', otherId, '--expires-at', firstExpiry], { ROCK_DB: DB }), /別の提案ID/);
  assert.equal(await auditCount(), before + 1);
  // Audit write failure: CLI rejects and no investigation audit is committed; payload was never queried/returned.
  const tag = 'inv_fail_' + randomUUID().replaceAll('-', '').slice(0, 16);
  await db.write(async (q) => {
    await q(`create function rock.${tag}() returns trigger language plpgsql as $$ begin raise exception 'INVESTIGATION_AUDIT_FAILED'; end $$`);
    await q(`create trigger ${tag} before insert on rock.audit_event for each row when (NEW.action = 'ai_proposal.investigation_viewed') execute function rock.${tag}()`);
  });
  try {
    await assert.rejects(() => runProposalInvestigationCli(['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261225-03', '--target-id', targetId, '--expires-at', new Date(Date.now() + 3600000).toISOString()], { ROCK_DB: DB }), /INVESTIGATION_AUDIT_FAILED/);
  } finally {
    await db.write(async (q) => { await q(`drop trigger if exists ${tag} on rock.audit_event`); await q(`drop function if exists rock.${tag}()`); });
  }
  assert.equal(await auditCount(), before + 1);
});

test('WP6 M5: reconcile separates legitimate post-apply task edits as infos and reports result/audit/event inconsistencies as errors', async () => {
  const token = randomUUID().slice(0, 8); const taskProp = randomUUID(); const taskId = randomUUID();
  await db.write(async (q) => {
    await q("insert into rock.ai_change_proposal (id, tenant_id, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, created_by, expires_at, status, decided_by, decided_at, applied_at, applied_by, retention_until) values ($1,$2,$3,'task.create',1,$4::jsonb,$5::jsonb,$6::jsonb,ARRAY['title','kind','priority'],$7::jsonb,$8,now()+interval '7 days','applied',$8,now(),now(),$8,now()+interval '90 days')", [taskProp, TENANT, dealId, JSON.stringify({}), JSON.stringify({ title: '元のタイトル', kind: 'todo', priority: 'normal' }), JSON.stringify({ inputSha256: 'd'.repeat(64), inputChars: 10, sourceDealVersion: 1 }), JSON.stringify({ ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['task_line_v3'] }), USER.aoki]);
    await q("insert into rock.task (id, tenant_id, title, kind, priority, status, notes, assignee_id, created_by, deal_id) values ($1,$2,'正当に変更されたタイトル','todo','normal','open','',$3,$3,$4)", [taskId, TENANT, USER.aoki, dealId]);
    await q("insert into rock.ai_proposal_apply (tenant_id, proposal_id, applied_by, applied_at, base_version, result_version, result_ref, result, idempotency_key) select tenant_id, id, applied_by, applied_at, 1, null, $2::uuid, $3::jsonb, $4 from rock.ai_change_proposal where tenant_id=$1 and id=$5", [TENANT, taskId, JSON.stringify({ effectKind: 'task.create', status: 'applied', resultVersion: null, resultRef: taskId }), 'reconcile-info-task-' + token, taskProp]);
    await q("insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'ai_proposal.applied','ai_proposal',$3,'success','{}'::jsonb)", [TENANT, USER.aoki, taskProp]);
  });
  const cleanInfos = await runProposalReconcileCli(['--tenant-id', TENANT], { ROCK_DB: DB });
  assert.equal(cleanInfos.ok, true, JSON.stringify(cleanInfos.discrepancies));
  assert.ok(cleanInfos.infos.some((f: any) => f.proposalId === taskProp && f.code === 'TASK_TITLE_CHANGED_AFTER_APPLY'));
  // Error fixture: applied_by != created_by, resultVersion not base+1, event value mismatch, success audit missing.
  const badProp = randomUUID(); const badId = randomUUID();
  await db.write(async (q) => {
    await q("insert into rock.ai_change_proposal (id, tenant_id, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, created_by, expires_at, status, decided_by, decided_at, applied_at, applied_by, retention_until) values ($1,$2,$3,'deal.update',1,$4::jsonb,$5::jsonb,$6::jsonb,ARRAY['next_step'],$7::jsonb,$8,now()+interval '7 days','applied',$9,now(),now(),$9,now()+interval '90 days')", [badProp, TENANT, dealId, JSON.stringify({ next_step: '旧値' }), JSON.stringify({ next_step: '提案値' }), JSON.stringify({ inputSha256: 'e'.repeat(64), inputChars: 10, sourceDealVersion: 1 }), JSON.stringify({ ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_line_v3'] }), USER.fujino, USER.aoki]);
    await q("insert into rock.ai_proposal_apply (tenant_id, proposal_id, applied_by, applied_at, base_version, result_version, result_ref, result, idempotency_key) select tenant_id, id, applied_by, applied_at, 1, 3, null, $2::jsonb, $3 from rock.ai_change_proposal where tenant_id=$1 and id=$4", [TENANT, JSON.stringify({ effectKind: 'deal.update', status: 'applied', resultVersion: 3, resultRef: null }), 'reconcile-error-deal-' + token, badProp]);
    await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, old_value, new_value) values ($1,$2,$3,'next_step','旧値','実際の履歴値')", [TENANT, dealId, USER.aoki]);
    await q("insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'ai_proposal.applied','ai_proposal',$3,'success','{}'::jsonb)", [TENANT, USER.aoki, badId]);
  });
  const bad = await runProposalReconcileCli(['--tenant-id', TENANT], { ROCK_DB: DB });
  assert.equal(bad.ok, false);
  const codes = new Set(bad.discrepancies.filter((f: any) => f.proposalId === badProp).map((f: any) => f.code));
  for (const expected of ['APPLIED_BY_NOT_CREATOR', 'SUCCESS_AUDIT_MISSING', 'RESULT_VERSION_NOT_INCREMENTED', 'DEAL_EVENT_VALUE_MISMATCH']) assert.ok(codes.has(expected), 'missing error ' + expected + ': ' + JSON.stringify([...codes]));
  assert.ok(bad.discrepancies.some((f: any) => f.proposalId === badId && f.code === 'SUCCESS_AUDIT_FOR_NON_APPLIED'));
});

test('WP6 N2/N4: investigation output is limited to proposal/base values, apply ledger, two target current fields, history IDs/kinds and audit IDs; uppercase UUIDs normalize', async () => {
  const invPropId = randomUUID();
  await db.write(async (q) => {
    await q("update rock.deal set amount=987654321, management_note='SENSITIVE_MANAGEMENT_NOTE_XYZ', next_step='調査用の適用値' where tenant_id=$1 and id=$2", [TENANT, dealId]);
    await q("insert into rock.ai_change_proposal (id, tenant_id, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, created_by, expires_at, status, decided_by, decided_at, applied_at, applied_by, retention_until) values ($1,$2,$3,'deal.update',1,$4::jsonb,$5::jsonb,$6::jsonb,ARRAY['next_step'],$7::jsonb,$8,now()+interval '7 days','applied',$8,now(),now(),$8,now()+interval '90 days')", [invPropId, TENANT, dealId, JSON.stringify({ next_step: 'SENSITIVE_BASE_VALUE' }), JSON.stringify({ next_step: '調査用の適用値' }), JSON.stringify({ inputSha256: 'f'.repeat(64), inputChars: 12, sourceDealVersion: 1 }), JSON.stringify({ ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_line_v3'] }), USER.aoki]);
    await q("insert into rock.ai_proposal_apply (tenant_id, proposal_id, applied_by, applied_at, base_version, result_version, result, idempotency_key) select tenant_id, id, applied_by, applied_at, 1, 2, $2::jsonb, $3 from rock.ai_change_proposal where tenant_id=$1 and id=$4", [TENANT, JSON.stringify({ effectKind: 'deal.update', status: 'applied', resultVersion: 2, resultRef: null }), 'investigate-sensitive-' + invPropId.slice(0, 8), invPropId]);
    await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, old_value, new_value, created_at) select a.tenant_id, p.target_id, a.applied_by, 'next_step', 'SENSITIVE_HISTORY_OLD', '調査用の適用値', a.applied_at from rock.ai_proposal_apply a join rock.ai_change_proposal p on p.tenant_id=a.tenant_id and p.id=a.proposal_id where a.tenant_id=$1 and a.proposal_id=$2", [TENANT, invPropId]);
    await q("insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, old_value, new_value) values ($1,$2,$3,'amount','1','SENSITIVE_AMOUNT_HISTORY_987654321')", [TENANT, dealId, USER.aoki]);
    await q("insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'ai_proposal.applied','ai_proposal',$3,'success','{}'::jsonb)", [TENANT, USER.aoki, invPropId]);
  });
  const exp = new Date(Date.now() + 1800000).toISOString();
  const upperArgs = ['--tenant-id', TENANT.toUpperCase(), '--requested-by', USER.aoki.toUpperCase(), '--approval-ref', 'PO-INV-20261225-04', '--target-id', invPropId.toUpperCase(), '--expires-at', exp];
  const res = await runProposalInvestigationCli(upperArgs, { ROCK_DB: DB });
  assert.equal(res.tenantId, TENANT); assert.equal(res.requestedBy, USER.aoki); assert.equal(res.targetId, invPropId, 'N4: uppercase UUIDs normalize to lowercase');
  assert.ok(res.auditEventIds.includes(Number(res.viewingAuditId)));
  assert.ok(res.applyRecord && typeof res.applyRecord === 'object');
  assert.equal(res.createdTaskId, null);
  assert.equal(res.currentValues?.next_step, '調査用の適用値');
  assert.ok(res.historyEvents.length >= 1);
  assert.ok(res.historyEvents.every((e: any) => Object.keys(e).sort().join(',') === 'id,kind' && e.kind === 'next_step'), 'history output is only related next_step IDs/kinds');
  const serialized = JSON.stringify(res);
  for (const forbidden of ['SENSITIVE_MANAGEMENT_NOTE_XYZ', 'SENSITIVE_AMOUNT_HISTORY_987654321', '987654321', 'SENSITIVE_HISTORY_OLD']) assert.equal(serialized.includes(forbidden), false, 'forbidden value leaked: ' + forbidden);
  assert.equal(res.proposal.base_values && (res.proposal.base_values as any).next_step, 'SENSITIVE_BASE_VALUE', 'base values are explicitly allowed for investigation');
  assert.equal(Object.keys(res.proposal).includes('evidence'), false, 'raw evidence/generator columns are outside the allowed investigation output');
  assert.equal(Object.keys(res.proposal).includes('generator'), false);
  // The same approval with lowercase UUIDs and the same pinned expiry is the same investigation, not a different target.
  const lowerArgs = ['--tenant-id', TENANT, '--requested-by', USER.aoki, '--approval-ref', 'PO-INV-20261225-04', '--target-id', invPropId, '--expires-at', exp];
  const second = await runProposalInvestigationCli(lowerArgs, { ROCK_DB: DB });
  assert.equal(second.targetId, invPropId); assert.ok(second.viewingAuditId !== res.viewingAuditId);
});

test('WP6 N3: reconcile reads applied proposals, apply ledger, events, tasks and success audits from one repeatable-read snapshot even when an apply commits mid-run', async () => {
  const orphanId = randomUUID(); let hooked = false;
  const first = await runProposalReconcileCli(['--tenant-id', TENANT], { ROCK_DB: DB }, {
    afterAppliedRead: async () => {
      hooked = true;
      await db.write((q) => q("insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail) values ($1,$2,'ai_proposal.applied','ai_proposal',$3,'success','{}'::jsonb)", [TENANT, USER.aoki, orphanId]));
    },
  });
  assert.equal(hooked, true);
  assert.equal(first.discrepancies.some((f: any) => f.proposalId === orphanId && f.code === 'SUCCESS_AUDIT_FOR_NON_APPLIED'), false, 'the concurrent commit is invisible inside the snapshot');
  // A later run gets a new snapshot and does see the orphan audit, proving the concurrent write really committed.
  const second = await runProposalReconcileCli(['--tenant-id', TENANT], { ROCK_DB: DB });
  assert.ok(second.discrepancies.some((f: any) => f.proposalId === orphanId && f.code === 'SUCCESS_AUDIT_FOR_NON_APPLIED'));
});
