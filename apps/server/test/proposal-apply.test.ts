import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant, type Db, type Q } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { createSession } from '../src/request-auth.ts';
import { applyProposal, purgeProposals, rejectProposal, reviseProposal } from '../src/modules/proposals.ts';
import { cookieHeader } from './helpers/http.ts';
import { clearTestPolicyEnv, enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_proposal_apply';
process.env.ROCK_DB = DB;
const PROPOSALS = 'ROCK_P0_3_PROPOSALS_ENABLED'; const APPLY = 'ROCK_P0_3_APPLY_ENABLED'; const LEGACY = 'ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED';
const ORIGIN = 'http://127.0.0.1:8790';
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let token: string;

before(async () => {
  for (const k of [PROPOSALS, APPLY, LEGACY, 'ROCK_AUTH_MODE', 'ROCK_PUBLIC_URL']) delete process.env[k];
  process.env[PROPOSALS] = 'true'; process.env[APPLY] = 'true'; process.env.ROCK_AUTH_MODE = 'sso'; process.env.ROCK_PUBLIC_URL = ORIGIN; enableSyntheticTestPolicy();
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  const sess = await db.write((q) => createSession(q, { tenantId: TENANT, userId: USER.aoki, authMethod: 'oidc', provider: 'wp5-test' })); token = sess.token;
  await db.write((q) => q("insert into rock.ai_proposal_control (tenant_id, enabled, updated_by, reason_code) values ($1,true,$2,'WP5_TEST') on conflict (tenant_id) do update set enabled=true, stop_kind=null, stopped_by=null, stopped_at=null, incident_ref=null, reason_code='WP5_TEST', updated_by=$2, updated_at=clock_timestamp()", [TENANT, USER.director]));
});
after(async () => { for (const k of [PROPOSALS, APPLY, LEGACY, 'ROCK_AUTH_MODE', 'ROCK_PUBLIC_URL']) delete process.env[k]; clearTestPolicyEnv(); await db.close(); });

async function req(method: string, path: string, body?: unknown, overrideToken = token): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = { cookie: cookieHeader(overrideToken), origin: ORIGIN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await app.request('/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const one = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows[0];
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const today = async () => String((await one('select current_date::text as d')).d);
const addDays = (iso: string, n: number) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isoPlus = (ms: number) => new Date(Date.now() + ms).toISOString();

async function createDeal(name: string, over: { stage?: string; nextStep?: string; nextStepDueDate?: string | null; owner?: string } = {}): Promise<{ id: string; version: number }> {
  const owner = over.owner ?? USER.aoki;
  const account = (await one('select id from rock.account where tenant_id=$1 and owner_id=$2 and archived_at is null order by id limit 1', [TENANT, owner])) ?? (await one('select id from rock.account where tenant_id=$1 and archived_at is null order by id limit 1', [TENANT]));
  return (await db.write((q) => q(
    `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, next_step_due_date, owner_id) values ($1,$2,$3,$4,1000000,current_date+30,$5,$6,$7) returning id, version`,
    [TENANT, account.id, name, over.stage ?? 'discovery', over.nextStep ?? '初回ヒアリング', over.nextStepDueDate ?? null, owner],
  ))).rows[0];
}

async function generate(dealId: string, text: string): Promise<any[]> {
  const r = await req('POST', '/deals/' + dealId + '/proposals', { text });
  assert.equal(r.status, 201, r.text); return r.body.result.created;
}

async function insertOpenProposal(dealId: string, over: Record<string, any> = {}): Promise<string> {
  const id = over.id ?? randomUUID();
  const effectKind = over.effect_kind ?? 'task.create';
  const proposed = over.proposed_values ?? { title: '手動検証タスク', kind: 'todo', priority: 'normal' };
  const fieldNames = over.field_names ?? Object.keys(proposed);
  await db.write((q) => q(
    `insert into rock.ai_change_proposal (id, tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, derived_from_id, human_edited_fields, status, decision_reason_code, expires_at, created_by)
     values ($1,$2,'deal',$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::text[],$10::jsonb,'rule',null,'{}'::text[],'open',null,$11,$12)`,
    [id, TENANT, dealId, effectKind, over.base_version ?? 1, JSON.stringify(over.base_values ?? {}), JSON.stringify(proposed), JSON.stringify(over.evidence ?? { inputSha256: 'a'.repeat(64), inputChars: 12, sourceDealVersion: 1 }), fieldNames, JSON.stringify(over.generator ?? { ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['task_line_v3'] }), over.expires_at ?? isoPlus(7 * 86400000), over.created_by ?? USER.aoki],
  ));
  return id;
}
const apply = (id: string, idempotencyKey: unknown = randomUUID()) => req('POST', '/proposals/' + id + '/apply', { idempotencyKey });
const auditCount = async (action: string, outcome?: string) => Number((await one("select count(*)::int as n from rock.audit_event where action=$1" + (outcome ? " and outcome=$2" : ''), outcome ? [action, outcome] : [action])).n);
const latestApplyDenial = async () => (await one("select actor_id, object_type, object_id, outcome, detail from rock.audit_event where action='ai_proposal.apply' and outcome='denied' order by id desc limit 1"));

test('WP5 deal.update: atomic apply updates deal/events/audit/outbox/apply ledger; same-key replay is read-only; different key/proposal, stopped tenant and apply flag off are 409', async () => {
  const t = await today(); const due = addDays(t, 10);
  const deal = await createDeal('WP5適用成功');
  const created = await generate(deal.id, '次回: 見積書を送付する\n次の一手期限: ' + due);
  assert.equal(created.length, 1); const p = created[0]; assert.equal(p.effectKind, 'deal.update');
  const before = { deal: await one('select version, next_step, next_step_due_date::text as next_step_due_date from rock.deal where id=$1', [deal.id]), events: Number((await one('select count(*)::int as n from rock.deal_event where deal_id=$1', [deal.id])).n), outbox: Number((await one('select count(*)::int as n from rock.outbox_event')).n), audits: Number((await one('select count(*)::int as n from rock.audit_event')).n) };
  const applied = await apply(p.id, 'wp5-deal-key-1');
  assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.body.applied, true); assert.equal(applied.body.status, 'applied'); assert.equal(applied.body.idempotentReplay, false);
  assert.equal(applied.body.resultVersion, before.deal.version + 1); assert.equal(applied.body.resultRef, null); assert.equal(applied.body.proposal.status, 'applied');
  const afterDeal = await one('select version, next_step, next_step_due_date::text as next_step_due_date from rock.deal where id=$1', [deal.id]);
  assert.deepEqual(afterDeal, { version: before.deal.version + 1, next_step: '見積書を送付する', next_step_due_date: due });
  const eventsAfter = await rows('select kind, old_value, new_value from rock.deal_event where deal_id=$1 order by id', [deal.id]);
  assert.equal(eventsAfter.length, before.events + 2, 'next_step and due date are recorded through the existing updateDeal logic');
  assert.deepEqual(eventsAfter.slice(-2).map((e: any) => [e.kind, e.old_value, e.new_value]), [['next_step', '初回ヒアリング', '見積書を送付する'], ['next_step', '', due]]);
  const dealAudit = await one("select actor_id, detail from rock.audit_event where action='deal.update' and object_id=$1 order by id desc limit 1", [deal.id]);
  assert.equal(dealAudit.actor_id, USER.aoki); assert.deepEqual(dealAudit.detail.fields, ['next_step', 'next_step_due_date']);
  const outboxRows = await rows("select event_type, aggregate_id, payload from rock.outbox_event where event_type='deal.updated' and aggregate_id=$1", [deal.id]);
  assert.equal(outboxRows.length, 1); assert.deepEqual(outboxRows[0].payload.fields, ['next_step', 'next_step_due_date']);
  assert.equal(Number((await one('select count(*)::int as n from rock.task where deal_id=$1', [deal.id])).n), 0, 'deal.update creates no task');
  const applyRow = await one('select * from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$2', [TENANT, p.id]);
  assert.equal(applyRow.applied_by, USER.aoki); assert.equal(applyRow.base_version, before.deal.version); assert.equal(applyRow.result_version, before.deal.version + 1); assert.equal(applyRow.result_ref, null); assert.equal(applyRow.idempotency_key, 'wp5-deal-key-1'); assert.equal(applyRow.stale_evidence_applied, false); assert.deepEqual(applyRow.result, { effectKind: 'deal.update', status: 'applied', resultVersion: before.deal.version + 1, resultRef: null });
  const appliedProposal = await one('select * from rock.ai_change_proposal where id=$1', [p.id]);
  assert.equal(appliedProposal.status, 'applied'); assert.equal(appliedProposal.decided_by, USER.aoki); assert.equal(appliedProposal.applied_by, USER.aoki); assert.ok(appliedProposal.applied_at); assert.ok(appliedProposal.decided_at); assert.ok(appliedProposal.retention_until); assert.ok(new Date(appliedProposal.applied_at).getTime() <= new Date(appliedProposal.decided_at).getTime());
  const appliedAudit = await one("select actor_id, detail from rock.audit_event where action='ai_proposal.applied' and object_id=$1", [p.id]);
  assert.equal(appliedAudit.actor_id, USER.aoki); assert.equal(appliedAudit.detail.resultVersion, before.deal.version + 1); assert.equal(appliedAudit.detail.resultRef, null); assert.equal(appliedAudit.detail.effectKind, 'deal.update'); assert.equal(appliedAudit.detail.result, 'applied');
  const appliedAuditText = JSON.stringify(appliedAudit.detail); for (const forbidden of ['見積書を送付する', '初回ヒアリング', due]) assert.equal(appliedAuditText.includes(forbidden), false, 'apply audit has no values');

  // Same key + same proposal: read-only replay; no new business/event/outbox/apply/audit rows.
  const snap = async () => ({ deal: await one('select version, next_step, next_step_due_date::text as next_step_due_date, updated_at from rock.deal where id=$1', [deal.id]), events: Number((await one('select count(*)::int as n from rock.deal_event where deal_id=$1', [deal.id])).n), outbox: Number((await one('select count(*)::int as n from rock.outbox_event')).n), applies: Number((await one('select count(*)::int as n from rock.ai_proposal_apply')).n), audits: Number((await one('select count(*)::int as n from rock.audit_event')).n) });
  const s1 = await snap(); const replay = await apply(p.id, 'wp5-deal-key-1');
  assert.equal(replay.status, 200, replay.text); assert.equal(replay.body.idempotentReplay, true); assert.equal(replay.body.resultVersion, before.deal.version + 1); assert.deepEqual(replay.body.result, { effectKind: 'deal.update', status: 'applied', resultVersion: before.deal.version + 1, resultRef: null });
  assert.deepEqual(await snap(), s1, 'replay adds no writes or audits');
  // Same proposal with a different key: 409 and denial audit only.
  const diffKey = await apply(p.id, 'wp5-deal-key-other'); assert.equal(diffKey.status, 409, diffKey.text); assert.equal(diffKey.body.code, 'PROPOSAL_ALREADY_APPLIED');
  assert.deepEqual(await snap(), { ...s1, audits: s1.audits + 1 });
  let denial = await latestApplyDenial(); assert.equal(denial.actor_id, USER.aoki); assert.equal(denial.object_id, p.id); assert.deepEqual(denial.detail, { reason: 'PROPOSAL_ALREADY_APPLIED' });
  // Same key on a different proposal: 409 IDEMPOTENCY_KEY_CONFLICT, target proposal remains open and untouched.
  const deal2 = await createDeal('WP5キー衝突先'); const p2 = (await generate(deal2.id, '次回: 別提案の次の一手'))[0];
  const d2Before = await one('select version, next_step from rock.deal where id=$1', [deal2.id]);
  const keyConflict = await apply(p2.id, 'wp5-deal-key-1'); assert.equal(keyConflict.status, 409, keyConflict.text); assert.equal(keyConflict.body.code, 'IDEMPOTENCY_KEY_CONFLICT');
  assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [p2.id])).status, 'open'); assert.deepEqual(await one('select version, next_step from rock.deal where id=$1', [deal2.id]), d2Before);
  denial = await latestApplyDenial(); assert.deepEqual(denial.detail, { reason: 'IDEMPOTENCY_KEY_CONFLICT' });

  // D30: tenant stop wins over idempotent replay; normal resume restores read-only replay.
  await db.write((q) => q("update rock.ai_proposal_control set enabled=false, stop_kind='normal', stopped_by=$2, stopped_at=clock_timestamp(), reason_code='WP5_STOP' where tenant_id=$1", [TENANT, USER.director]));
  const stoppedReplay = await apply(p.id, 'wp5-deal-key-1'); assert.equal(stoppedReplay.status, 409, stoppedReplay.text); assert.equal(stoppedReplay.body.code, 'PROPOSALS_TENANT_DISABLED');
  denial = await latestApplyDenial(); assert.deepEqual(denial.detail, { reason: 'PROPOSALS_TENANT_DISABLED' });
  await db.write((q) => q("update rock.ai_proposal_control set enabled=true, stop_kind=null, stopped_by=null, stopped_at=null, reason_code='WP5_RESUMED' where tenant_id=$1", [TENANT]));
  // D41: apply flag OFF also wins over idempotent replay; the proposal flag stays ON so the code is APPLY_DISABLED.
  process.env[APPLY] = 'false'; const flagOffReplay = await apply(p.id, 'wp5-deal-key-1'); assert.equal(flagOffReplay.status, 409, flagOffReplay.text); assert.equal(flagOffReplay.body.code, 'APPLY_DISABLED'); process.env[APPLY] = 'true';
  assert.equal((await apply(p.id, 'wp5-deal-key-1')).body.idempotentReplay, true);

  // D30 also blocks replay when the legacy flag is on (entry guard) and when synthetic declaration is invalid.
  process.env[LEGACY] = 'true'; const legacyReplay = await apply(p.id, 'wp5-deal-key-1'); assert.equal(legacyReplay.status, 409, legacyReplay.text); assert.equal(legacyReplay.body.code, 'LEGACY_ASSISTANT_ENABLED'); delete process.env[LEGACY];
  process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT = '2000-01-01T00:00:00Z'; const syntheticReplay = await apply(p.id, 'wp5-deal-key-1'); assert.equal(syntheticReplay.status, 403, syntheticReplay.text); assert.equal(syntheticReplay.body.code, 'SYNTHETIC_ONLY_REQUIRED'); enableSyntheticTestPolicy();
});

test('WP5 task.create: apply creates one task atomically with existing task validation/audit/outbox; D5 duplicate check runs after deal lock with normalized titles and commits conflict', async () => {
  const deal = await createDeal('WP5タスク適用');
  const created = await generate(deal.id, 'タスク[電話]: 見積条件を確認する'); assert.equal(created.length, 1); assert.equal(created[0].effectKind, 'task.create');
  const beforeDeal = await one('select version, next_step from rock.deal where id=$1', [deal.id]);
  const applied = await apply(created[0].id, 'wp5-task-key-1'); assert.equal(applied.status, 200, applied.text);
  assert.equal(applied.body.resultVersion, null); assert.ok(applied.body.resultRef); assert.equal(applied.body.idempotentReplay, false);
  const task = await one('select id, title, kind, priority, due_date, status, assignee_id, created_by, deal_id, account_id, contact_id, lead_id from rock.task where id=$1', [applied.body.resultRef]);
  assert.equal(task.title, '見積条件を確認する'); assert.equal(task.kind, 'call'); assert.equal(task.priority, 'normal'); assert.equal(task.due_date, null); assert.equal(task.status, 'open'); assert.equal(task.assignee_id, USER.aoki); assert.equal(task.created_by, USER.aoki); assert.equal(task.deal_id, deal.id); assert.equal(task.account_id, null); assert.equal(task.contact_id, null); assert.equal(task.lead_id, null);
  assert.deepEqual(await one('select version, next_step from rock.deal where id=$1', [deal.id]), beforeDeal, 'task.create does not bump deal version or change next step');
  const taskAudit = await one("select actor_id, detail from rock.audit_event where action='task.create' and object_id=$1", [task.id]); assert.equal(taskAudit.actor_id, USER.aoki); assert.deepEqual(taskAudit.detail, { kind: 'call', priority: 'normal', assigneeId: USER.aoki, dealId: deal.id });
  assert.equal((await rows("select 1 from rock.outbox_event where event_type='task.created' and aggregate_id=$1", [task.id])).length, 1);
  const applyRow = await one('select base_version, result_version, result_ref, result from rock.ai_proposal_apply where proposal_id=$1', [created[0].id]);
  assert.equal(applyRow.base_version, beforeDeal.version); assert.equal(applyRow.result_version, null); assert.equal(applyRow.result_ref, task.id); assert.deepEqual(applyRow.result, { effectKind: 'task.create', status: 'applied', resultVersion: null, resultRef: task.id });
  // Replay returns the same task reference and writes nothing.
  const counts = async () => ({ tasks: Number((await one('select count(*)::int as n from rock.task')).n), applies: Number((await one('select count(*)::int as n from rock.ai_proposal_apply')).n), audits: Number((await one('select count(*)::int as n from rock.audit_event')).n) });
  const c1 = await counts(); const replay = await apply(created[0].id, 'wp5-task-key-1'); assert.equal(replay.status, 200, replay.text); assert.equal(replay.body.idempotentReplay, true); assert.equal(replay.body.resultRef, task.id); assert.deepEqual(await counts(), c1);

  // D5: proposal was generated before an equivalent open task existed; a full-width-space variant must still conflict at apply time.
  const deal2 = await createDeal('WP5 D5適用競合'); const p2 = (await generate(deal2.id, 'タスク: 重複確認 タスク')).find((x: any) => x.effectKind === 'task.create'); assert.ok(p2);
  const account = (await one('select id from rock.account where tenant_id=$1 and archived_at is null limit 1', [TENANT])).id;
  const existingId = randomUUID(); await db.write((q) => q("insert into rock.task (id, tenant_id, title, kind, priority, status, notes, assignee_id, created_by, deal_id) values ($1,$2,$3,'todo','normal','open','',$4,$4,$5)", [existingId, TENANT, '重複確認　タスク', USER.aoki, deal2.id]));
  const d5Before = await one('select version, next_step from rock.deal where id=$1', [deal2.id]); const tasksBefore = Number((await one('select count(*)::int as n from rock.task')).n);
  const d5 = await apply(p2.id, 'wp5-task-key-d5'); assert.equal(d5.status, 409, d5.text); assert.equal(d5.body.code, 'conflict');
  const d5Prop = await one('select status, decided_by, decided_at, retention_until, applied_at, applied_by from rock.ai_change_proposal where id=$1', [p2.id]); assert.equal(d5Prop.status, 'conflict'); assert.equal(d5Prop.decided_by, USER.aoki); assert.ok(d5Prop.decided_at); assert.ok(d5Prop.retention_until); assert.equal(d5Prop.applied_at, null); assert.equal(d5Prop.applied_by, null);
  assert.deepEqual(await one('select version, next_step from rock.deal where id=$1', [deal2.id]), d5Before); assert.equal(Number((await one('select count(*)::int as n from rock.task')).n), tasksBefore); assert.equal((await rows('select 1 from rock.ai_proposal_apply where proposal_id=$1', [p2.id])).length, 0);
  const d5Audit = await one("select detail from rock.audit_event where action='ai_proposal.conflict' and object_id=$1", [p2.id]); assert.equal(d5Audit.detail.result, 'conflict'); assert.equal(d5Audit.detail.effectKind, 'task.create');
  const d5Denial = await latestApplyDenial(); assert.equal(d5Denial.object_id, p2.id); assert.deepEqual(d5Denial.detail, { reason: 'conflict' });
});

test('WP5 conflicts/expiry/D32/D13/archived: version and value CAS, closed stage, expired (410), old rule/unknown evidence (state unchanged), archived target (404), and invalid extra keys', async () => {
  const denyCount = async () => auditCount('ai_proposal.apply', 'denied');
  // version mismatch
  const dv = await createDeal('WP5版競合'); const pv = (await generate(dv.id, '次回: 版競合の次の一手'))[0];
  await db.write((q) => q("update rock.deal set next_step='手動で先に更新', version=version+1 where id=$1", [dv.id]));
  const outboxBefore = Number((await one('select count(*)::int as n from rock.outbox_event')).n);
  const rv = await apply(pv.id, 'wp5-version'); assert.equal(rv.status, 409, rv.text); assert.equal(rv.body.code, 'conflict');
  assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pv.id])).status, 'conflict'); assert.equal((await one('select next_step, version from rock.deal where id=$1', [dv.id])).next_step, '手動で先に更新'); assert.equal(Number((await one('select count(*)::int as n from rock.outbox_event')).n), outboxBefore);
  assert.equal((await latestApplyDenial()).detail.reason, 'conflict');
  // value mismatch at the same version
  const dval = await createDeal('WP5値競合'); const pval = (await generate(dval.id, '次回: 値競合の次の一手'))[0];
  await db.write((q) => q("update rock.deal set next_step='同版のまま手動変更' where id=$1", [dval.id]));
  const rval = await apply(pval.id, 'wp5-value'); assert.equal(rval.status, 409, rval.text); assert.equal(rval.body.code, 'conflict'); assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pval.id])).status, 'conflict'); assert.equal((await one('select next_step from rock.deal where id=$1', [dval.id])).next_step, '同版のまま手動変更');
  // closed stage (won) after generation
  const dc = await createDeal('WP5受注済み競合'); const pc = (await generate(dc.id, '次回: 受注後の次の一手'))[0];
  await db.write((q) => q("update rock.deal set stage='won', version=version+1 where id=$1", [dc.id]));
  const rc = await apply(pc.id, 'wp5-closed'); assert.equal(rc.status, 409, rc.text); assert.equal(rc.body.code, 'conflict'); assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pc.id])).status, 'conflict'); assert.equal((await one('select stage from rock.deal where id=$1', [dc.id])).stage, 'won');
  // archived target: 404, proposal stays open and no state/write changes
  const da = await createDeal('WP5アーカイブ済み'); const pa = (await generate(da.id, '次回: アーカイブ後の次の一手'))[0];
  await db.write((q) => q('update rock.deal set archived_at=now() where id=$1', [da.id]));
  const ra = await apply(pa.id, 'wp5-archived'); assert.equal(ra.status, 404, ra.text); assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pa.id])).status, 'open'); assert.equal((await rows('select 1 from rock.ai_proposal_apply where proposal_id=$1', [pa.id])).length, 0);
  // D32: ruleVersion=3 is not enough when a ruleId belongs to v2; proposal stays open and is not applied.
  const dold = await createDeal('WP5旧ルール'); const pold = await insertOpenProposal(dold.id, { generator: { ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['task_line_v2'] } });
  const rold = await apply(pold, 'wp5-old-rule'); assert.equal(rold.status, 409, rold.text); assert.equal(rold.body.code, 'UNSUPPORTED_RULE_VERSION'); assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pold])).status, 'open'); assert.equal(Number((await one('select count(*)::int as n from rock.task where deal_id=$1', [dold.id])).n), 0); assert.equal((await latestApplyDenial()).detail.reason, 'UNSUPPORTED_RULE_VERSION');
  // Also reject ruleVersion=2 even with a _v3-looking ID (exact version check).
  const dold2 = await createDeal('WP5旧ルール2');
  const pold2 = await insertOpenProposal(dold2.id, { generator: { ruleSet: 'proposal-rules', ruleVersion: 2, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['task_line_v3'] } });
  const rold2 = await apply(pold2, 'wp5-old-rule-2'); assert.equal(rold2.status, 409, rold2.text); assert.equal(rold2.body.code, 'UNSUPPORTED_RULE_VERSION'); assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pold2])).status, 'open');
  // D13: evidence with an extra key is rejected with INVALID_EVIDENCE and no state change.
  const dev = await createDeal('WP5根拠検証'); const pev = await insertOpenProposal(dev.id, { evidence: { inputSha256: 'a'.repeat(64), inputChars: 12, sourceDealVersion: 1, note_document: { id: 'not-allowed' } } });
  const rev = await apply(pev, 'wp5-evidence'); assert.equal(rev.status, 422, rev.text); assert.equal(rev.body.code, 'INVALID_EVIDENCE'); assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pev])).status, 'open'); assert.equal((await latestApplyDenial()).detail.reason, 'INVALID_EVIDENCE');
  // Unknown request keys (including acknowledgeEvidenceDigest), missing/non-string/too-long idempotency keys: 422 INVALID_VALUE, proposal unchanged.
  for (const body of [{ idempotencyKey: 'x', acknowledgeEvidenceDigest: 'abc' }, {}, { idempotencyKey: 'x', proposalValues: { title: '上書き' } }, { idempotencyKey: 'k'.repeat(201) }, { idempotencyKey: '   ' }]) {
    const r = await req('POST', '/proposals/' + pev + '/apply', body); assert.equal(r.status, 422, JSON.stringify(body) + ' ' + r.text); assert.equal(r.body.code, 'INVALID_VALUE');
  }
  assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pev])).status, 'open'); assert.equal((await latestApplyDenial()).detail.reason, 'INVALID_VALUE');
  // Expired open proposal: 410 PROPOSAL_EXPIRED and the expired state/retention/audit are committed in the same tx; no apply record.
  const de = await createDeal('WP5期限切れ'); const pe = await insertOpenProposal(de.id, { expires_at: isoPlus(-60000) }); const beforeCount = await denyCount();
  const re = await apply(pe, 'wp5-expired'); assert.equal(re.status, 410, re.text); assert.equal(re.body.code, 'PROPOSAL_EXPIRED');
  const exp = await one('select status, retention_until, decided_at from rock.ai_change_proposal where id=$1', [pe]); assert.equal(exp.status, 'expired'); assert.ok(exp.retention_until); assert.ok(exp.decided_at);
  assert.equal((await rows("select 1 from rock.audit_event where action='ai_proposal.expired' and object_id=$1", [pe])).length, 1); assert.equal((await rows('select 1 from rock.ai_proposal_apply where proposal_id=$1', [pe])).length, 0); assert.equal((await latestApplyDenial()).detail.reason, 'PROPOSAL_EXPIRED'); assert.equal(await denyCount(), beforeCount + 1);
  // Past due date at apply time is a conflict (not a 422): state conflict committed, no task written.
  const y = addDays(await today(), -1); const dp = await createDeal('WP5過去日期限'); const pp = await insertOpenProposal(dp.id, { proposed_values: { title: '過去日タスク', kind: 'todo', priority: 'normal', due_date: y }, field_names: ['title', 'kind', 'priority', 'due_date'] });
  const rp = await apply(pp, 'wp5-past-due'); assert.equal(rp.status, 409, rp.text); assert.equal(rp.body.code, 'conflict'); assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pp])).status, 'conflict'); assert.equal(Number((await one('select count(*)::int as n from rock.task where deal_id=$1', [dp.id])).n), 0);
});

test('WP5 concurrency: simultaneous applies with the same idempotency key produce one applied record, one business change and one success audit', async () => {
  const deal = await createDeal('WP5同時適用'); const p = (await generate(deal.id, '次回: 同時適用の次の一手'))[0];
  const before = await one('select version from rock.deal where id=$1', [deal.id]);
  const [a, b] = await Promise.all([apply(p.id, 'wp5-concurrent-key'), apply(p.id, 'wp5-concurrent-key')]);
  assert.deepEqual([a.status, b.status].sort(), [200, 200], a.text + ' / ' + b.text);
  assert.deepEqual([a.body.idempotentReplay, b.body.idempotentReplay].sort(), [false, true]);
  assert.equal((await one('select version, next_step from rock.deal where id=$1', [deal.id])).version, before.version + 1); assert.equal((await one('select next_step from rock.deal where id=$1', [deal.id])).next_step, '同時適用の次の一手');
  assert.equal(Number((await one('select count(*)::int as n from rock.ai_proposal_apply where proposal_id=$1', [p.id])).n), 1);
  assert.equal(Number((await one("select count(*)::int as n from rock.audit_event where action='ai_proposal.applied' and object_id=$1", [p.id])).n), 1);
  assert.equal(Number((await one("select count(*)::int as n from rock.outbox_event where event_type='deal.updated' and aggregate_id=$1", [deal.id])).n), 1);
});

async function withFailTrigger(table: 'ai_proposal_apply' | 'audit_event', condition: string, fn: () => Promise<void>, errcode = 'P0001'): Promise<void> {
  const tag = 'tf_' + randomUUID().replaceAll('-', '').slice(0, 20); const fnName = 'rock.' + tag;
  await db.write(async (q) => {
    await q(`create function ${fnName}() returns trigger language plpgsql as $$ begin raise exception 'INJECTED_FAILURE' using errcode = '${errcode}'; end $$`);
    await q(`create trigger ${tag} before insert on rock.${table} for each row when (${condition}) execute function ${fnName}()`);
  });
  try { await fn(); } finally {
    await db.write(async (q) => { await q(`drop trigger if exists ${tag} on rock.${table}`); await q(`drop function if exists ${fnName}()`); });
  }
}
const stateSnapshot = async (dealId: string, proposalId: string) => ({
  deal: await one('select version, owner_id, next_step, next_step_due_date::text as next_step_due_date, stage from rock.deal where id=$1', [dealId]),
  tasks: await rows('select id, title, kind, priority, status, due_date::text as due_date, assignee_id from rock.task where deal_id=$1 order by id', [dealId]),
  events: Number((await one('select count(*)::int as n from rock.deal_event where deal_id=$1', [dealId])).n),
  outbox: Number((await one('select count(*)::int as n from rock.outbox_event')).n),
  audits: Number((await one('select count(*)::int as n from rock.audit_event')).n),
  applies: Number((await one('select count(*)::int as n from rock.ai_proposal_apply where proposal_id=$1', [proposalId])).n),
  applyRows: await rows('select applied_by, base_version, result_version, result_ref, result, idempotency_key, human_edited_fields, stale_evidence_applied from rock.ai_proposal_apply where proposal_id=$1 order by idempotency_key', [proposalId]),
  proposal: await one('select status, decided_at, applied_at, applied_by, retention_until from rock.ai_change_proposal where id=$1', [proposalId]),
});
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const deferred = <T = void>() => { let resolve!: (value: T | PromiseLike<T>) => void; let reject!: (reason?: unknown) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
async function waitForBlockedBy(blockerPid: number, minCount = 1, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const n = Number((await one(
      'select count(*)::int as n from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))',
      [blockerPid],
    )).n);
    if (n >= minCount) return;
    await delay(15);
  }
  throw new Error(`timed out waiting for ${minCount} session(s) blocked by pid ${blockerPid}`);
}
function wrapDbPauseAfterSql(base: Db, sqlMatch: string, onReached: (pid: number) => void, gate: Promise<void>): Db {
  let paused = false;
  const wrapCore = (core: NonNullable<Db['app']>): NonNullable<Db['app']> => ({
    read: core.read.bind(core),
    close: core.close.bind(core),
    write: (fn) => core.write((q: Q) => fn(async (sql, params) => {
      const res = await q(sql, params);
      if (!paused && sql.includes(sqlMatch)) {
        paused = true;
        const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
        onReached(pid);
        await gate;
      }
      return res;
    })),
  });
  return { ...wrapCore(base), app: base.app ? wrapCore(base.app) : undefined };
}
const objectAuditCount = async (action: string, objectId: string, outcome?: string) => Number((await one(
  "select count(*)::int as n from rock.audit_event where action=$1 and object_id=$2" + (outcome ? " and outcome=$3" : ''),
  outcome ? [action, objectId, outcome] : [action, objectId],
)).n);
const revisedAuditForParentCount = async (parentId: string) => Number((await one(
  "select count(*)::int as n from rock.audit_event where action='ai_proposal.revised' and outcome='success' and detail->>'derivedFromId'=$1",
  [parentId],
)).n);
const aokiSsoCtx = { tenantId: TENANT, userId: USER.aoki, name: '青木 陽', isAdmin: false, roles: ['rep'], authMethod: 'oidc' as const };

test('WP5 M4: no permission returns 403 before past-date/stage conflict and leaves the proposal open', async () => {
  const noGrant = { tenantId: TENANT, userId: USER.aoki, isAdmin: false, roles: [] } as any;
  const dPast = await createDeal('WP5 M4 過去日と権限なし');
  const pPast = await insertOpenProposal(dPast.id, { proposed_values: { title: '権限なし過去日', kind: 'todo', priority: 'normal', due_date: addDays(await today(), -1) }, field_names: ['title', 'kind', 'priority', 'due_date'] });
  await assert.rejects(() => applyProposal(db, noGrant, pPast, { idempotencyKey: 'wp5-m4-past' }), (e: any) => e?.status === 403 && e?.code === 'NO_GRANT');
  assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pPast])).status, 'open');
  assert.equal((await rows('select 1 from rock.ai_proposal_apply where proposal_id=$1', [pPast])).length, 0);
  assert.equal((await rows("select 1 from rock.audit_event where action='ai_proposal.conflict' and object_id=$1", [pPast])).length, 0);
  const dClosed = await createDeal('WP5 M4 受注済みと権限なし', { stage: 'won' });
  const pClosed = await insertOpenProposal(dClosed.id);
  await assert.rejects(() => applyProposal(db, noGrant, pClosed, { idempotencyKey: 'wp5-m4-closed' }), (e: any) => e?.status === 403 && e?.code === 'NO_GRANT');
  assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [pClosed])).status, 'open');
  assert.equal((await rows('select 1 from rock.ai_proposal_apply where proposal_id=$1', [pClosed])).length, 0);
  assert.equal((await latestApplyDenial()).detail.reason, 'NO_GRANT');
});

test('WP5 M1 rollback: ledger failure, success-audit failure, conflict-audit failure and expired-audit failure leave no partial state', async () => {
  // 1) Failure while inserting the append-only apply ledger after the business update.
  const d1 = await createDeal('WP5 失敗注入 台帳'); const p1 = (await generate(d1.id, '次回: 台帳失敗の次の一手'))[0];
  const b1 = await stateSnapshot(d1.id, p1.id);
  await withFailTrigger('ai_proposal_apply', `NEW.proposal_id = '${p1.id}'::uuid`, async () => {
    const r = await apply(p1.id, 'wp5-fail-ledger'); assert.ok(r.status >= 500, 'ledger failure must not report success: ' + r.status);
  });
  assert.deepEqual(await stateSnapshot(d1.id, p1.id), b1, 'ledger failure rolls back deal, event, outbox, ledger, proposal and audit');
  const ok1 = await apply(p1.id, 'wp5-fail-ledger-retry'); assert.equal(ok1.status, 200, ok1.text);
  // 2) Failure while inserting the success audit after ledger/proposal update.
  const d2 = await createDeal('WP5 失敗注入 成功監査'); const p2 = (await generate(d2.id, '次回: 成功監査失敗の次の一手'))[0];
  const b2 = await stateSnapshot(d2.id, p2.id);
  await withFailTrigger('audit_event', `NEW.action = 'ai_proposal.applied' AND NEW.object_id = '${p2.id}'`, async () => {
    const r = await apply(p2.id, 'wp5-fail-success-audit'); assert.ok(r.status >= 500, 'success audit failure must not report success: ' + r.status);
  });
  assert.deepEqual(await stateSnapshot(d2.id, p2.id), b2, 'success-audit failure rolls back business, events, outbox, ledger and proposal');
  // 3) Failure while inserting the conflict audit after the proposal conflict update.
  const d3 = await createDeal('WP5 失敗注入 競合監査'); const p3 = (await generate(d3.id, '次回: 競合監査失敗の次の一手'))[0];
  await db.write((q) => q("update rock.deal set next_step='手動で更新済み', version=version+1 where id=$1", [d3.id]));
  const b3 = await stateSnapshot(d3.id, p3.id);
  await withFailTrigger('audit_event', `NEW.action = 'ai_proposal.conflict' AND NEW.object_id = '${p3.id}'`, async () => {
    const r = await apply(p3.id, 'wp5-fail-conflict-audit'); assert.ok(r.status >= 500, 'conflict audit failure must not report success: ' + r.status);
  });
  assert.deepEqual(await stateSnapshot(d3.id, p3.id), b3, 'conflict-audit failure rolls back the conflict state and proposal');
  const conflict = await apply(p3.id, 'wp5-fail-conflict-audit-retry'); assert.equal(conflict.status, 409, conflict.text); assert.equal(conflict.body.code, 'conflict');
  // 4) Failure while inserting the expired audit after the expiry transition.
  const d4 = await createDeal('WP5 失敗注入 期限切れ監査'); const p4 = await insertOpenProposal(d4.id, { expires_at: isoPlus(-60000) });
  const b4 = await stateSnapshot(d4.id, p4);
  await withFailTrigger('audit_event', `NEW.action = 'ai_proposal.expired' AND NEW.object_id = '${p4}'`, async () => {
    const r = await apply(p4, 'wp5-fail-expired-audit'); assert.ok(r.status >= 500, 'expired audit failure must not report success: ' + r.status);
  });
  assert.deepEqual(await stateSnapshot(d4.id, p4), b4, 'expired-audit failure rolls back the expired state and proposal');
  const expired = await apply(p4, 'wp5-fail-expired-audit-retry'); assert.equal(expired.status, 410, expired.text); assert.equal(expired.body.code, 'PROPOSAL_EXPIRED');
});

test('WP5 M1 concurrency: manual update vs apply, same proposal with two keys, and stop vs apply allow exactly one winner', async () => {
  // manual update vs apply: one wins, the other gets a version/conflict error; no partial overwrite.
  const d1 = await createDeal('WP5 並行 手動と適用'); const p1 = (await generate(d1.id, '次回: 並行適用の次の一手'))[0];
  const v1 = Number((await one('select version from rock.deal where id=$1', [d1.id])).version);
  const [manual, applied] = await Promise.all([
    req('PATCH', '/deals/' + d1.id, { version: v1, nextStep: '手動更新が勝った場合' }),
    apply(p1.id, 'wp5-race-manual'),
  ]);
  const manualWon = manual.status === 200; const applyWon = applied.status === 200;
  assert.equal(Number(manualWon) + Number(applyWon), 1, JSON.stringify({ manual: [manual.status, manual.body], apply: [applied.status, applied.body] }));
  if (manualWon) { assert.equal(applied.status, 409); assert.equal(applied.body.code, 'conflict'); assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [p1.id])).status, 'conflict'); assert.equal((await one('select next_step from rock.deal where id=$1', [d1.id])).next_step, '手動更新が勝った場合'); }
  else { assert.equal(manual.status, 409); assert.equal(applied.body.applied, true); assert.equal((await one('select next_step from rock.deal where id=$1', [d1.id])).next_step, '並行適用の次の一手'); }

  // same proposal with two different keys: exactly one applied; the loser is PROPOSAL_ALREADY_APPLIED.
  const d2 = await createDeal('WP5 並行 同じ提案に別キー'); const p2 = (await generate(d2.id, '次回: 別キー競合の次の一手'))[0];
  const v2 = Number((await one('select version from rock.deal where id=$1', [d2.id])).version);
  const [k1, k2] = await Promise.all([apply(p2.id, 'wp5-race-key-1'), apply(p2.id, 'wp5-race-key-2')]);
  const wins = [k1, k2].filter((r) => r.status === 200); const losses = [k1, k2].filter((r) => r.status !== 200);
  assert.equal(wins.length, 1, k1.text + ' / ' + k2.text); assert.equal(losses.length, 1); assert.equal(losses[0].status, 409); assert.equal(losses[0].body.code, 'PROPOSAL_ALREADY_APPLIED');
  assert.equal((await one('select version from rock.deal where id=$1', [d2.id])).version, v2 + 1);
  assert.equal((await one('select next_step from rock.deal where id=$1', [d2.id])).next_step, '別キー競合の次の一手');
  assert.equal(Number((await one('select count(*)::int as n from rock.ai_proposal_apply where proposal_id=$1', [p2.id])).n), 1);
  assert.equal(Number((await one("select count(*)::int as n from rock.audit_event where action='ai_proposal.applied' and object_id=$1", [p2.id])).n), 1);

  // different proposals using the same idempotency key concurrently: one succeeds, the other conflicts and rolls back.
  const d3 = await createDeal('WP5 並行 同じキー別提案A'); const d4 = await createDeal('WP5 並行 同じキー別提案B');
  const p3 = (await generate(d3.id, '次回: キー別提案Aの次の一手'))[0]; const p4 = (await generate(d4.id, '次回: キー別提案Bの次の一手'))[0];
  const [a, b] = await Promise.all([apply(p3.id, 'wp5-race-shared-key'), apply(p4.id, 'wp5-race-shared-key')]);
  const sharedWins = [a, b].filter((r) => r.status === 200); const sharedLoss = [a, b].find((r) => r.status !== 200);
  assert.equal(sharedWins.length, 1, a.text + ' / ' + b.text); assert.ok(sharedLoss); assert.equal(sharedLoss.status, 409); assert.equal(sharedLoss.body.code, 'IDEMPOTENCY_KEY_CONFLICT');
  const winnerId = a.status === 200 ? p3.id : p4.id; const loserId = a.status === 200 ? p4.id : p3.id;
  const winnerIsA = a.status === 200;
  assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [winnerId])).status, 'applied');
  assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [loserId])).status, 'open');
  assert.equal((await one('select next_step from rock.deal where id=$1', [winnerIsA ? d3.id : d4.id])).next_step, winnerIsA ? 'キー別提案Aの次の一手' : 'キー別提案Bの次の一手');
  assert.equal((await one('select next_step from rock.deal where id=$1', [winnerIsA ? d4.id : d3.id])).next_step, '初回ヒアリング');
  assert.equal((await rows("select 1 from rock.ai_proposal_apply where idempotency_key='wp5-race-shared-key'")).length, 1);

  // stop vs apply: stop always wins eventually; either apply succeeded before the stop or was rejected; never a partial write.
  const admin = await db.write((q) => createSession(q, { tenantId: TENANT, userId: USER.director, authMethod: 'oidc', provider: 'wp5-admin-test' }));
  const d5 = await createDeal('WP5 並行 停止と適用'); const p5 = (await generate(d5.id, '次回: 停止並行の次の一手'))[0];
  const [stopRes, raceApply] = await Promise.all([
    req('PUT', '/proposal-control', { enabled: false, reasonCode: 'WP5_CONCURRENT_STOP' }, admin.token),
    apply(p5.id, 'wp5-race-stop'),
  ]);
  assert.equal(stopRes.status, 200, stopRes.text);
  const ctlAfter = await one('select enabled, stop_kind from rock.ai_proposal_control where tenant_id=$1', [TENANT]);
  assert.equal(ctlAfter.enabled, false); assert.equal(ctlAfter.stop_kind, 'normal');
  assert.ok([200, 409].includes(raceApply.status), raceApply.text);
  if (raceApply.status === 200) {
    assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [p5.id])).status, 'applied');
    assert.equal((await one('select next_step from rock.deal where id=$1', [d5.id])).next_step, '停止並行の次の一手');
    assert.equal(Number((await one('select count(*)::int as n from rock.ai_proposal_apply where proposal_id=$1', [p5.id])).n), 1);
  } else {
    assert.equal(raceApply.body.code, 'PROPOSALS_TENANT_DISABLED');
    assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [p5.id])).status, 'open');
    assert.equal((await one('select next_step from rock.deal where id=$1', [d5.id])).next_step, '初回ヒアリング');
    assert.equal((await rows('select 1 from rock.ai_proposal_apply where proposal_id=$1', [p5.id])).length, 0);
  }
  await db.write((q) => q("update rock.ai_proposal_control set enabled=true, stop_kind=null, stopped_by=null, stopped_at=null, reason_code='WP5_RESTORED', updated_by=$2 where tenant_id=$1", [TENANT, USER.director]));
});

test('WP5 M1 replay guards: replay rechecks permissions and target visibility without writing', async () => {
  const deal = await createDeal('WP5 再送権限喪失'); const p = (await generate(deal.id, '次回: 再送時権限確認の次の一手'))[0];
  const ok = await apply(p.id, 'wp5-replay-guard-key'); assert.equal(ok.status, 200, ok.text);
  const after = await stateSnapshot(deal.id, p.id);
  const noGrant = { tenantId: TENANT, userId: USER.aoki, isAdmin: false, roles: [] } as any;
  await assert.rejects(() => applyProposal(db, noGrant, p.id, { idempotencyKey: 'wp5-replay-guard-key' }), (e: any) => e?.status === 403 && e?.code === 'NO_GRANT');
  const afterDenied = await stateSnapshot(deal.id, p.id);
  assert.deepEqual({ ...afterDenied, audits: after.audits }, after, 'replay permission denial leaves business rows, apply ledger and proposal unchanged');
  assert.equal(afterDenied.audits, after.audits + 1, 'only the separate denied-audit row is added for NO_GRANT');
  assert.equal((await latestApplyDenial()).detail.reason, 'NO_GRANT');
  await db.write((q) => q('update rock.deal set archived_at=now() where id=$1', [deal.id]));
  const hidden = await apply(p.id, 'wp5-replay-guard-key'); assert.equal(hidden.status, 404, hidden.text);
  assert.deepEqual(await stateSnapshot(deal.id, p.id), afterDenied, 'replay visibility loss adds no audit and changes no row');
});

test('WP5 M2: generation pre-locks open proposals in UUID order and completes concurrently with purge when two open effects have reversed IDs', async () => {
  const deal = await createDeal('WP5 M2 ロック順序');
  const ids = [randomUUID(), randomUUID()].sort(); const lowId = ids[0]!; const highId = ids[1]!;
  // Candidate order is deal.update first, task.create second. Put the higher UUID on deal.update and lower on task.create,
  // the reverse of purge's id order, to exercise the pre-lock path (old per-effect locking could deadlock).
  await insertOpenProposal(deal.id, { id: lowId, proposed_values: { title: '既存の並行タスク', kind: 'todo', priority: 'normal' }, field_names: ['title', 'kind', 'priority'] });
  await insertOpenProposal(deal.id, { id: highId, effect_kind: 'deal.update', base_version: 1, base_values: { next_step: '初回ヒアリング' }, proposed_values: { next_step: '既存の並行提案' }, field_names: ['next_step'], generator: { ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_line_v3'] } });
  const [gen, purged] = await Promise.all([
    req('POST', '/deals/' + deal.id + '/proposals', { text: '次回: 並行ロック検証の次の一手\nタスク: 並行ロック検証タスク' }),
    purgeProposals(db, { tenantId: TENANT, userId: USER.director } as any),
  ]);
  assert.equal(gen.status, 201, gen.text);
  assert.ok(purged && typeof purged.purged === 'number');
  assert.equal((await rows('select 1 from rock.ai_change_proposal where id=$1 or id=$2', [lowId, highId])).length, 2, 'generation must not delete prior proposals');
});

test('L2: deadlock and lock/statement timeout during apply return a fixed retryable 503 with a denial audit and no partial state', async () => {
  for (const [errcode, key] of [['40P01', 'l2-deadlock-key'], ['57014', 'l2-timeout-key']] as const) {
    const d = await createDeal('L2 ' + errcode); const p = await insertOpenProposal(d.id);
    const before = await stateSnapshot(d.id, p); const deniedBefore = await auditCount('ai_proposal.apply', 'denied');
    let res: any;
    await withFailTrigger('ai_proposal_apply', `NEW.proposal_id = '${p}'::uuid`, async () => { res = await apply(p, key); }, errcode);
    assert.equal(res.status, 503, res.text); assert.equal(res.body.code, 'APPLY_RETRY_REQUIRED');
    const after = await stateSnapshot(d.id, p);
    assert.deepEqual({ ...after, audits: before.audits }, before, errcode + ': deal/event/outbox/apply/proposal rolled back');
    assert.equal(await auditCount('ai_proposal.apply', 'denied'), deniedBefore + 1, errcode + ': one denial audit committed separately');
    const denial = await latestApplyDenial();
    assert.equal(denial.actor_id, USER.aoki); assert.equal(denial.object_id, p); assert.equal(denial.outcome, 'denied'); assert.deepEqual(denial.detail, { reason: 'APPLY_RETRY_REQUIRED' });
  }
});

test('L5/H1/M1: malformed proposal payload/base/date shapes return 422 INVALID_VALUE and stay open instead of conflict-terminalizing', async () => {
  const t = await today();
  const y = addDays(t, -1);
  const f = addDays(t, 5);
  const cases: { name: string; dealDue?: string | null; over: Record<string, any>; expectedCode: string }[] = [
    { name: 'extra field with past due', expectedCode: 'FIELD_NOT_ALLOWED', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step: '初回ヒアリング', next_step_due_date: null }, proposed_values: { next_step: '不正な項目付き提案', next_step_due_date: y, amount: 100 }, field_names: ['next_step', 'next_step_due_date', 'amount'] } },
    { name: 'missing base field with past due', expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step: '初回ヒアリング' }, proposed_values: { next_step: '基準値欠落提案', next_step_due_date: y }, field_names: ['next_step', 'next_step_due_date'] } },
    { name: 'wrong base type', expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step: 42 }, proposed_values: { next_step: '基準型不正提案' }, field_names: ['next_step'] } },
    { name: 'oversized task title with past due', expectedCode: 'INVALID_VALUE', over: { proposed_values: { title: 'x'.repeat(151), kind: 'todo', priority: 'normal', due_date: y }, field_names: ['title', 'kind', 'priority', 'due_date'] } },
    // H1: strict calendar-day validation on base_values.next_step_due_date (including trailing garbage matching current date's first 10 chars).
    { name: 'base due non-existent calendar date with past due', dealDue: f, expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step_due_date: '2026-02-30' }, proposed_values: { next_step_due_date: y }, field_names: ['next_step_due_date'] } },
    { name: 'base due non-date string with past due', dealDue: f, expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step_due_date: 'invalid' }, proposed_values: { next_step_due_date: y }, field_names: ['next_step_due_date'] } },
    { name: 'base due empty string with past due', dealDue: null, expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step_due_date: '' }, proposed_values: { next_step_due_date: y }, field_names: ['next_step_due_date'] } },
    { name: 'base due trailing garbage matching current deal date', dealDue: f, expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step_due_date: f + 'garbage' }, proposed_values: { next_step_due_date: f }, field_names: ['next_step_due_date'] } },
    { name: 'base due trailing garbage with past proposed due', dealDue: f, expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step_due_date: f + 'garbage' }, proposed_values: { next_step_due_date: y }, field_names: ['next_step_due_date'] } },
    // M1: exact key-set match on base_values for both deal.update and task.create.
    { name: 'deal extra base field (normal due)', expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step: '初回ヒアリング', amount: 100 }, proposed_values: { next_step: '余分基準項目あり' }, field_names: ['next_step'] } },
    { name: 'deal extra base field (past due)', expectedCode: 'INVALID_VALUE', over: { effect_kind: 'deal.update', base_version: 1, base_values: { next_step: '初回ヒアリング', next_step_due_date: null, amount: 100 }, proposed_values: { next_step: '余分基準項目と過去日', next_step_due_date: y }, field_names: ['next_step', 'next_step_due_date'] } },
    { name: 'task non-empty base_values (normal due)', expectedCode: 'INVALID_VALUE', over: { base_values: { extra: 1 }, proposed_values: { title: 'タスク非空基準値', kind: 'todo', priority: 'normal', due_date: f }, field_names: ['title', 'kind', 'priority', 'due_date'] } },
    { name: 'task non-empty base_values (past due)', expectedCode: 'INVALID_VALUE', over: { base_values: { extra: 1 }, proposed_values: { title: 'タスク非空基準値過去日', kind: 'todo', priority: 'normal', due_date: y }, field_names: ['title', 'kind', 'priority', 'due_date'] } },
  ];
  for (const [i, c] of cases.entries()) {
    const d = await createDeal('L5 ' + c.name, { nextStepDueDate: c.dealDue ?? null }); const p = await insertOpenProposal(d.id, c.over);
    const before = await stateSnapshot(d.id, p);
    const r = await apply(p, 'l5-invalid-' + i);
    assert.equal(r.status, 422, c.name + ': ' + r.text); assert.equal(r.body.code, c.expectedCode, c.name);
    const after = await stateSnapshot(d.id, p);
    assert.deepEqual({ ...after, audits: before.audits }, before, c.name + ': business rows, events, outbox, apply ledger and proposal stay unchanged');
    assert.equal(after.proposal.status, 'open', c.name + ': not terminalized'); assert.equal(after.audits, before.audits + 1, c.name + ': only the denied audit is added');
    assert.equal((await rows("select 1 from rock.audit_event where action='ai_proposal.conflict' and object_id=$1", [p])).length, 0);
    assert.equal((await latestApplyDenial()).detail.reason, c.expectedCode);
  }
  // Valid past base due date (strict YYYY-MM-DD) is still accepted for CAS comparison.
  const dPastBase = await createDeal('H1 過去の正当な基準日付', { nextStepDueDate: y });
  const pPastBase = await insertOpenProposal(dPastBase.id, { effect_kind: 'deal.update', base_version: 1, base_values: { next_step_due_date: y }, proposed_values: { next_step_due_date: f }, field_names: ['next_step_due_date'] });
  const okPastBase = await apply(pPastBase, 'h1-valid-past-base');
  assert.equal(okPastBase.status, 200, okPastBase.text);
  assert.equal((await one('select next_step_due_date::text as d from rock.deal where id=$1', [dPastBase.id])).d, f);
});

test('WP5 residual/M5: reassignment blocks apply and replay (404) for both deal.update and task.create without writes', async () => {
  // deal.update reassigned before first apply: creator loses visibility, proposal stays open and deal is untouched.
  const d1 = await createDeal('WP5 担当替え後初回適用'); const p1 = (await generate(d1.id, '次回: 担当替え後は適用不可'))[0];
  await db.write((q) => q('update rock.deal set owner_id=$2 where id=$1', [d1.id, USER.fujino]));
  const before1 = await stateSnapshot(d1.id, p1.id);
  const r1 = await apply(p1.id, 'wp5-reassigned-first');
  assert.equal(r1.status, 404, r1.text);
  const after1 = await stateSnapshot(d1.id, p1.id);
  assert.deepEqual(after1, before1, 'deal.update reassigned-before-apply: no business/apply/proposal/audit writes');
  assert.equal(after1.deal.owner_id, USER.fujino);
  assert.equal(after1.proposal.status, 'open');

  // deal.update applied, then reassigned, then replay with the same key: snapshot taken AFTER reassignment right before replay.
  const d2 = await createDeal('WP5 担当替え後再送'); const p2 = (await generate(d2.id, '次回: 担当替え後は再送不可'))[0];
  const ok = await apply(p2.id, 'wp5-reassigned-replay'); assert.equal(ok.status, 200, ok.text);
  await db.write((q) => q('update rock.deal set owner_id=$2 where id=$1', [d2.id, USER.fujino]));
  const beforeReplay = await stateSnapshot(d2.id, p2.id);
  const replay = await apply(p2.id, 'wp5-reassigned-replay');
  assert.equal(replay.status, 404, replay.text);
  assert.deepEqual(await stateSnapshot(d2.id, p2.id), beforeReplay, 'deal.update replay after reassignment changes no row, owner, apply record or audit');

  // task.create reassigned before first apply.
  const d3 = await createDeal('WP5 タスク担当替え後初回適用');
  const p3 = (await generate(d3.id, 'タスク: 担当替え後は作成不可'))[0];
  assert.equal(p3.effectKind, 'task.create');
  await db.write((q) => q('update rock.deal set owner_id=$2 where id=$1', [d3.id, USER.fujino]));
  const before3 = await stateSnapshot(d3.id, p3.id);
  const r3 = await apply(p3.id, 'wp5-task-reassigned-first');
  assert.equal(r3.status, 404, r3.text);
  assert.deepEqual(await stateSnapshot(d3.id, p3.id), before3, 'task.create reassigned-before-apply: no task/apply/proposal/audit writes');

  // task.create applied, then reassigned, then replay.
  const d4 = await createDeal('WP5 タスク担当替え後再送');
  const p4 = (await generate(d4.id, 'タスク: 担当替え後は再送不可'))[0];
  assert.equal(p4.effectKind, 'task.create');
  const ok4 = await apply(p4.id, 'wp5-task-reassigned-replay'); assert.equal(ok4.status, 200, ok4.text);
  await db.write((q) => q('update rock.deal set owner_id=$2 where id=$1', [d4.id, USER.fujino]));
  const before4Replay = await stateSnapshot(d4.id, p4.id);
  assert.equal(before4Replay.tasks.length, 1);
  const replay4 = await apply(p4.id, 'wp5-task-reassigned-replay');
  assert.equal(replay4.status, 404, replay4.text);
  assert.deepEqual(await stateSnapshot(d4.id, p4.id), before4Replay, 'task.create replay after reassignment changes no task, owner, apply record or audit');
});

test('WP5 residual/M4-R verified lock-wait concurrency: real handlers contend on exact pg_blocking_pids in both winner orders with guaranteed release (N3)', async () => {
  // Helper guarantees release & settlement even if waiting times out or the winner exits early.
  async function runWithBlocker<W, L>(
    startWinner: (onPaused: (pid: number) => void, gate: Promise<void>) => W | Promise<W>,
    startLoser: () => L | Promise<L>,
    sqlLabel: string,
  ): Promise<{ winner: W; loser: L }> {
    const reached = deferred<number>();
    const release = deferred<void>();
    const winnerP = Promise.resolve().then(() => startWinner((pid) => reached.resolve(pid), release.promise));
    let loserP: Promise<L> | undefined;
    try {
      const blockerPid = await Promise.race([
        reached.promise,
        winnerP.then(() => { throw new Error(`winner finished before pausing on ${sqlLabel}`); }),
      ]);
      loserP = Promise.resolve().then(() => startLoser());
      await waitForBlockedBy(blockerPid, 1);
      release.resolve();
      const [winner, loser] = await Promise.all([winnerP, loserP]);
      return { winner, loser };
    } finally {
      release.resolve();
      await Promise.allSettled([winnerP, ...(loserP ? [loserP] : [])]);
    }
  }

  // 1) real applyProposal wins while HTTP reject waits on blockerPid.
  const d1 = await createDeal('M4 適用先行vs却下'); const p1 = (await generate(d1.id, '次回: 適用先行却下待ち'))[0];
  const b1 = await stateSnapshot(d1.id, p1.id);
  const c1 = await runWithBlocker(
    (onPaused, gate) => {
      const wdb = wrapDbPauseAfterSql(db, 'insert into rock.ai_proposal_apply', onPaused, gate);
      return runWithTenant(TENANT, () => applyProposal(wdb.app ?? wdb, aokiSsoCtx, p1.id, { idempotencyKey: 'm4-apply-before-reject' }));
    },
    () => req('POST', '/proposals/' + p1.id + '/reject', {}),
    'insert into rock.ai_proposal_apply',
  );
  assert.equal(c1.winner.ok, true); assert.equal(c1.loser.status, 409, c1.loser.text);
  const a1 = await stateSnapshot(d1.id, p1.id);
  assert.equal(a1.proposal.status, 'applied'); assert.equal(a1.deal.version, b1.deal.version + 1); assert.equal(a1.deal.next_step, '適用先行却下待ち');
  assert.equal(a1.events, b1.events + 1); assert.equal(a1.outbox, b1.outbox + 1); assert.equal(a1.applies, 1);
  assert.equal(await objectAuditCount('ai_proposal.applied', p1.id, 'success'), 1);
  assert.equal(await objectAuditCount('ai_proposal.rejected', p1.id), 0);

  // 2) real rejectProposal wins while HTTP apply waits on blockerPid.
  const d2 = await createDeal('M4 却下先行vs適用'); const p2 = (await generate(d2.id, '次回: 却下先行適用待ち'))[0];
  const b2 = await stateSnapshot(d2.id, p2.id);
  const c2 = await runWithBlocker(
    (onPaused, gate) => {
      const wdb = wrapDbPauseAfterSql(db, "set status = 'rejected'", onPaused, gate);
      return runWithTenant(TENANT, () => rejectProposal(wdb.app ?? wdb, aokiSsoCtx, p2.id));
    },
    () => apply(p2.id, 'm4-reject-before-apply'),
    "set status = 'rejected'",
  );
  assert.equal(c2.winner.ok, true); assert.equal(c2.loser.status, 409, c2.loser.text); assert.equal(c2.loser.body.code, 'PROPOSAL_NOT_OPEN');
  const a2 = await stateSnapshot(d2.id, p2.id);
  assert.equal(a2.proposal.status, 'rejected'); assert.equal(a2.deal.version, b2.deal.version); assert.equal(a2.deal.next_step, '初回ヒアリング');
  assert.equal(a2.events, b2.events); assert.equal(a2.outbox, b2.outbox); assert.equal(a2.applies, 0);
  assert.equal(await objectAuditCount('ai_proposal.rejected', p2.id, 'success'), 1);
  assert.equal(await objectAuditCount('ai_proposal.applied', p2.id), 0);
  assert.equal(await objectAuditCount('ai_proposal.apply', p2.id, 'denied'), 1);
  assert.equal((await latestApplyDenial()).detail.reason, 'PROPOSAL_NOT_OPEN');

  // 3) real applyProposal wins while HTTP revision waits on blockerPid.
  const d3 = await createDeal('M4 適用先行vs修正版'); const p3 = (await generate(d3.id, '次回: 適用先行修正待ち'))[0];
  const b3 = await stateSnapshot(d3.id, p3.id);
  const c3 = await runWithBlocker(
    (onPaused, gate) => {
      const wdb = wrapDbPauseAfterSql(db, 'insert into rock.ai_proposal_apply', onPaused, gate);
      return runWithTenant(TENANT, () => applyProposal(wdb.app ?? wdb, aokiSsoCtx, p3.id, { idempotencyKey: 'm4-apply-before-revise' }));
    },
    () => req('POST', '/proposals/' + p3.id + '/revision', { proposedValues: { next_step: '遅れて到着した修正版' } }),
    'insert into rock.ai_proposal_apply',
  );
  assert.equal(c3.winner.ok, true); assert.equal(c3.loser.status, 409, c3.loser.text);
  const a3 = await stateSnapshot(d3.id, p3.id);
  assert.equal(a3.proposal.status, 'applied'); assert.equal(a3.deal.version, b3.deal.version + 1); assert.equal(a3.deal.next_step, '適用先行修正待ち');
  assert.equal(a3.events, b3.events + 1); assert.equal(a3.outbox, b3.outbox + 1); assert.equal(a3.applies, 1);
  assert.equal((await rows('select id from rock.ai_change_proposal where derived_from_id=$1', [p3.id])).length, 0);
  assert.equal(await objectAuditCount('ai_proposal.applied', p3.id, 'success'), 1);
  assert.equal(await revisedAuditForParentCount(p3.id), 0);

  // 4) real reviseProposal wins while HTTP apply waits on blockerPid.
  const d4 = await createDeal('M4 修正版先行vs適用'); const p4 = (await generate(d4.id, '次回: 修正先行適用待ち'))[0];
  const b4 = await stateSnapshot(d4.id, p4.id);
  const c4 = await runWithBlocker(
    (onPaused, gate) => {
      const wdb = wrapDbPauseAfterSql(db, "set status = 'superseded'", onPaused, gate);
      return runWithTenant(TENANT, () => reviseProposal(wdb.app ?? wdb, aokiSsoCtx, p4.id, { proposedValues: { next_step: '先に確定した修正版' } }));
    },
    () => apply(p4.id, 'm4-revise-before-apply'),
    "set status = 'superseded'",
  );
  assert.equal(c4.winner.ok, true); assert.equal(c4.loser.status, 409, c4.loser.text); assert.equal(c4.loser.body.code, 'PROPOSAL_NOT_OPEN');
  const childId4 = c4.winner.ok ? c4.winner.proposal.id : '';
  const a4 = await stateSnapshot(d4.id, p4.id);
  assert.equal(a4.proposal.status, 'superseded'); assert.equal(a4.deal.version, b4.deal.version); assert.equal(a4.deal.next_step, '初回ヒアリング');
  assert.equal(a4.events, b4.events); assert.equal(a4.outbox, b4.outbox); assert.equal(a4.applies, 0);
  const children4 = await rows('select id, status from rock.ai_change_proposal where derived_from_id=$1', [p4.id]);
  assert.equal(children4.length, 1); assert.equal(children4[0].id, childId4); assert.equal(children4[0].status, 'open');
  assert.equal(await objectAuditCount('ai_proposal.revised', childId4, 'success'), 1);
  assert.equal(await revisedAuditForParentCount(p4.id), 1);
  assert.equal(await objectAuditCount('ai_proposal.applied', p4.id), 0);
  assert.equal(await objectAuditCount('ai_proposal.apply', p4.id, 'denied'), 1);

  // 5a) expired open proposal: real purgeProposals wins while HTTP apply waits on blockerPid.
  const d5a = await createDeal('M4 期限切れパージ先行vs適用');
  const p5a = await insertOpenProposal(d5a.id, { expires_at: new Date(Date.now() - 60_000).toISOString() });
  const b5a = await stateSnapshot(d5a.id, p5a);
  const c5a = await runWithBlocker(
    (onPaused, gate) => {
      const wdb = wrapDbPauseAfterSql(db, "set status = 'expired'", onPaused, gate);
      return purgeProposals(wdb, { tenantId: TENANT, userId: USER.director } as any);
    },
    () => apply(p5a, 'm4-purge-before-apply'),
    "set status = 'expired'",
  );
  assert.ok(c5a.winner.expired >= 1, 'purge must actually expire the overdue proposal');
  assert.equal(c5a.loser.status, 409, c5a.loser.text); assert.equal(c5a.loser.body.code, 'PROPOSAL_NOT_OPEN');
  const a5a = await stateSnapshot(d5a.id, p5a);
  assert.equal(a5a.proposal.status, 'expired'); assert.equal(a5a.deal.version, b5a.deal.version);
  assert.equal(a5a.events, b5a.events); assert.equal(a5a.outbox, b5a.outbox); assert.equal(a5a.applies, 0);
  assert.equal(await objectAuditCount('ai_proposal.expired', p5a, 'success'), 1);
  assert.equal(await objectAuditCount('ai_proposal.apply', p5a, 'denied'), 1);

  // 5b) expired open proposal: real applyProposal expires row and holds lock while real purgeProposals waits on blockerPid.
  const d5b = await createDeal('M4 期限切れ適用先行vsパージ');
  const p5b = await insertOpenProposal(d5b.id, { expires_at: new Date(Date.now() - 60_000).toISOString() });
  const b5b = await stateSnapshot(d5b.id, p5b);
  const c5b = await runWithBlocker(
    (onPaused, gate) => {
      const wdb = wrapDbPauseAfterSql(db, "set status = 'expired'", onPaused, gate);
      return runWithTenant(TENANT, () => applyProposal(wdb.app ?? wdb, aokiSsoCtx, p5b, { idempotencyKey: 'm4-apply-expires-before-purge' }));
    },
    () => purgeProposals(db, { tenantId: TENANT, userId: USER.director } as any),
    "set status = 'expired'",
  );
  assert.equal(c5b.winner.ok, false);
  if (!c5b.winner.ok) { assert.equal(c5b.winner.status, 410); assert.equal(c5b.winner.code, 'PROPOSAL_EXPIRED'); }
  assert.equal(c5b.loser.expired, 0, 'purge must not double-expire a row already expired by apply');
  const a5b = await stateSnapshot(d5b.id, p5b);
  assert.equal(a5b.proposal.status, 'expired'); assert.equal(a5b.deal.version, b5b.deal.version);
  assert.equal(a5b.events, b5b.events); assert.equal(a5b.outbox, b5b.outbox); assert.equal(a5b.applies, 0);
  assert.equal(await objectAuditCount('ai_proposal.expired', p5b, 'success'), 1);
  assert.equal(await objectAuditCount('ai_proposal.apply', p5b, 'denied'), 1);

  // 6) unexpired open proposal: real applyProposal holds lock while real purgeProposals waits on blockerPid; no deadlock, exact side-effect counts.
  const dp = await createDeal('WP5 並行 パージと適用'); const pp = (await generate(dp.id, '次回: パージとの並行'))[0];
  const bp = await stateSnapshot(dp.id, pp.id);
  const c6 = await runWithBlocker(
    (onPaused, gate) => {
      const wdb = wrapDbPauseAfterSql(db, 'insert into rock.ai_proposal_apply', onPaused, gate);
      return runWithTenant(TENANT, () => applyProposal(wdb.app ?? wdb, aokiSsoCtx, pp.id, { idempotencyKey: 'wp5-race-purge-key' }));
    },
    () => purgeProposals(db, { tenantId: TENANT, userId: USER.director } as any),
    'insert into rock.ai_proposal_apply',
  );
  assert.equal(c6.winner.ok, true); assert.equal(c6.loser.expired, 0);
  const apAfter = await stateSnapshot(dp.id, pp.id);
  assert.equal(apAfter.proposal.status, 'applied'); assert.equal(apAfter.deal.next_step, 'パージとの並行'); assert.equal(apAfter.deal.version, bp.deal.version + 1);
  assert.equal(apAfter.events, bp.events + 1); assert.equal(apAfter.outbox, bp.outbox + 1); assert.equal(apAfter.applies, 1);
  assert.equal(await objectAuditCount('ai_proposal.applied', pp.id, 'success'), 1);
});
