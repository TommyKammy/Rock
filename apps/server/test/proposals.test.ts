import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { p03ProposalsEnabled } from '../src/features.ts';
import { buildGenerator, generateRuleCandidates, validateProposalValues } from '../src/proposal-rules.ts';
import { applyProposal, generateProposals, reviseProposal } from '../src/modules/proposals.ts';
import { runProposalPurgeCli } from '../src/proposal-purge-cli.ts';
import { clearTestPolicyEnv, enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_proposals_api';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
const FLAG = 'ROCK_P0_3_PROPOSALS_ENABLED';
before(async () => { delete process.env[FLAG]; enableSyntheticTestPolicy(); await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { clearTestPolicyEnv(); delete process.env[FLAG]; await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + r.text); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];
const today = async () => (await one('select current_date::text as d')).d as string;
const addDays = (iso: string, n: number) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const isoPlus = (ms: number) => new Date(Date.now() + ms).toISOString();

async function createDeal(owner = USER.aoki, name = '提案API検証', over: { stage?: string; nextStep?: string; nextStepDueDate?: string | null } = {}): Promise<{ id: string; version: number }> {
  const account = (await one('select id from rock.account where tenant_id=$1 limit 1', [TENANT])) as { id: string };
  return (await db.write((q) => q(
    `insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, next_step, next_step_due_date, owner_id) values ($1,$2,$3,$4,1000000,current_date+30,$5,$6,$7) returning id, version`,
    [TENANT, account.id, name, over.stage ?? 'discovery', over.nextStep ?? '初回ヒアリング', over.nextStepDueDate ?? null, owner],
  ))).rows[0];
}

async function insertProposalRow(over: Record<string, any> = {}): Promise<string> {
  const id = String(over.id ?? randomUUID());
  const v = {
    tenant_id: TENANT, target_id: over.target_id, effect_kind: over.effect_kind ?? 'deal.update', base_version: over.base_version ?? 1,
    base_values: over.base_values !== undefined ? over.base_values : { next_step: '旧メモ' }, proposed_values: over.proposed_values !== undefined ? over.proposed_values : { next_step: '提案メモ' },
    evidence: over.evidence !== undefined ? over.evidence : { inputSha256: 'b'.repeat(64), inputChars: 20, sourceDealVersion: 1 },
    field_names: over.field_names ?? ['next_step'], generator: over.generator ?? { ruleSet: 'proposal-rules', ruleVersion: 1, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_line_v1'] },
    derived_from_id: over.derived_from_id ?? null, human_edited_fields: over.human_edited_fields ?? [], status: over.status ?? 'open', decision_reason_code: over.decision_reason_code ?? null,
    expires_at: over.expires_at ?? isoPlus(7 * 86400000), payload_purged_at: over.payload_purged_at ?? null,
    retention_until: over.retention_until !== undefined ? over.retention_until : (['applied', 'rejected', 'expired', 'conflict'].includes(over.status ?? 'open') ? isoPlus(30 * 86400000) : null),
    created_by: over.created_by ?? USER.aoki, created_at: over.created_at ?? isoPlus(-1000), updated_at: over.updated_at ?? isoPlus(-1000),
    applied_at: over.applied_at ?? (over.status === 'applied' ? isoPlus(-1000) : null),
    applied_by: over.applied_by ?? (over.status === 'applied' ? USER.aoki : null),
  };
  await db.write((q) => q(
    `insert into rock.ai_change_proposal
      (id, tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, derived_from_id, human_edited_fields, status, decision_reason_code, expires_at, payload_purged_at, retention_until, created_by, created_at, updated_at, applied_at, applied_by)
     values ($1,$2,'deal',$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::text[],$10::jsonb,'rule',$11,$12::text[],$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
    [id, v.tenant_id, v.target_id, v.effect_kind, v.base_version, v.base_values === null ? null : JSON.stringify(v.base_values), v.proposed_values === null ? null : JSON.stringify(v.proposed_values), v.evidence === null ? null : JSON.stringify(v.evidence), v.field_names, JSON.stringify(v.generator), v.derived_from_id, v.human_edited_fields, v.status, v.decision_reason_code, v.expires_at, v.payload_purged_at, v.retention_until, v.created_by, v.created_at, v.updated_at, v.applied_at, v.applied_by],
  ));
  return id;
}

test('stage 1 flag, availability and admin tenant-control API are default-off and audited', async () => {
  assert.equal(p03ProposalsEnabled({}), false);
  assert.equal(p03ProposalsEnabled({ ROCK_P0_3_PROPOSALS_ENABLED: '1' }), false);
  assert.equal(p03ProposalsEnabled({ ROCK_P0_3_PROPOSALS_ENABLED: 'true ' }), false);
  assert.equal(p03ProposalsEnabled({ ROCK_P0_3_PROPOSALS_ENABLED: 'true' }), true);
  const dummy = randomUUID();
  assert.equal((await call(null, 'GET', '/proposals/availability')).status, 401);
  assert.equal((await call(USER.aoki, 'GET', '/deals/' + dummy + '/proposals')).status, 404);
  assert.equal((await call(USER.aoki, 'GET', '/proposal-control')).status, 404);
  assert.deepEqual(await get(USER.aoki, '/proposals/availability'), { available: false, tenantEnabled: false, syntheticDeclarationValid: true, applyEnabled: false, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
  process.env[FLAG] = 'true';
  const avail = await get(USER.aoki, '/proposals/availability');
  assert.deepEqual(avail, { available: true, tenantEnabled: false, syntheticDeclarationValid: true, applyEnabled: false, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
  assert.equal('stage' in avail, false);
  const deal = await createDeal(USER.aoki, '制御既定OFF検証');
  const denied = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: '次回: 電話する' });
  assert.equal(denied.status, 409); assert.equal(denied.body.code, 'PROPOSALS_TENANT_DISABLED');
  assert.equal((await one('select count(*)::int as n from rock.ai_change_proposal where target_id=$1', [deal.id])).n, 0);
  const nonAdminGet = await call(USER.east, 'GET', '/proposal-control');
  assert.equal(nonAdminGet.status, 403); assert.equal(nonAdminGet.body.code, 'NOT_ADMIN');
  assert.equal((await call(USER.aoki, 'PUT', '/proposal-control', { enabled: true })).status, 403);
  assert.equal((await call(USER.director, 'PUT', '/proposal-control', { enabled: 'yes' })).status, 422);
  assert.equal((await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'lowercase_bad' })).status, 422);
  const enabled = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'STAGE1_SYNTHETIC' });
  assert.equal(enabled.status, 200, enabled.text);
  assert.deepEqual({ enabled: enabled.body.enabled, reasonCode: enabled.body.reasonCode }, { enabled: true, reasonCode: 'STAGE1_SYNTHETIC' });
  assert.equal((await get(USER.aoki, '/proposals/availability')).tenantEnabled, true);
  const controlAudit = await one("select detail from rock.audit_event where action='ai_proposal.control_enabled' order by id desc limit 1");
  assert.equal(controlAudit.detail.reasonCode, 'STAGE1_SYNTHETIC');
  assert.equal((await call(USER.aoki, 'POST', '/proposals/purge', { confirm: true })).status, 403);
  assert.equal((await call(USER.director, 'POST', '/proposals/purge', {})).status, 422);
});

test('stage 1 generation saves only allow-listed inert proposals; no business rows change and audits carry no values', async () => {
  const t = await today(); const due = addDays(t, 10); const taskDue = addDays(t, 5); const close = addDays(t, 30);
  const deal = await createDeal(USER.aoki, '保存提案の生成検証', { nextStep: '初回ヒアリング', nextStepDueDate: null });
  const before = { deal: (await one('select version, stage, amount, close_date::text as close_date, next_step, next_step_due_date::text as next_step_due_date from rock.deal where id=$1', [deal.id])), events: (await one('select count(*)::int as n from rock.deal_event where deal_id=$1', [deal.id])).n, tasks: (await one('select count(*)::int as n from rock.task where deal_id=$1', [deal.id])).n, outbox: (await one('select count(*)::int as n from rock.outbox_event')).n };
  const text = `ヒアリング実施。提案書を提出予定。金額は1,500万円へ変更。受注見込み。完了予定日: ${close}\n次回: 見積書を送付する\n次の一手期限: ${due}\nタスク[電話]: 見積条件を確認する ${taskDue} 【至急】\n失注理由: 予算不足`;
  const res = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.result.created.length, 2); assert.equal(res.body.result.replaced.length, 0); assert.equal(res.body.result.unchanged.length, 0);
  assert.equal(res.body.openProposals.length, 2);
  const dealProp = res.body.result.created.find((p: any) => p.effectKind === 'deal.update');
  const taskProp = res.body.result.created.find((p: any) => p.effectKind === 'task.create');
  assert.ok(dealProp && taskProp);
  assert.deepEqual(dealProp.fieldNames, ['next_step', 'next_step_due_date']);
  assert.deepEqual(dealProp.proposedValues, { next_step: '見積書を送付する', next_step_due_date: due });
  assert.deepEqual(dealProp.baseValues, { next_step: '初回ヒアリング', next_step_due_date: null });
  assert.equal(dealProp.baseVersion, deal.version); assert.equal(dealProp.status, 'open'); assert.equal(dealProp.originKind, 'rule'); assert.equal(dealProp.isExpired, false);
  assert.equal(dealProp.derivedFromId, null); assert.deepEqual(dealProp.humanEditedFields, []);
  assert.ok(dealProp.reasons.length > 0 && dealProp.reasons.every((r: string) => r.includes('定型ルール')));
  assert.equal(JSON.stringify(dealProp.reasons).includes('見積書'), false, 'reasons are static labels');
  assert.deepEqual(taskProp.proposedValues, { title: '見積条件を確認する', kind: 'call', priority: 'high', due_date: taskDue });
  assert.deepEqual(taskProp.baseValues, {}); assert.deepEqual(taskProp.fieldNames, ['title', 'kind', 'priority', 'due_date']);

  const stored = await rows('select * from rock.ai_change_proposal where target_id=$1 order by created_at, id', [deal.id]);
  assert.equal(stored.length, 2);
  for (const r of stored) {
    assert.equal(r.origin_kind, 'rule'); assert.equal(r.created_by, USER.aoki); assert.equal(r.status, 'open'); assert.equal(r.decision_reason_code, null);
    assert.equal(r.evidence.inputSha256.length, 64); assert.equal(r.evidence.inputChars, text.trim().length);
    const metadata = JSON.stringify(r.generator) + JSON.stringify(r.evidence);
    for (const forbidden of ['1,500万円', '見積書を送付する', '受注見込み', '次回:', '議事録']) assert.equal(metadata.includes(forbidden), false, 'metadata does not retain pasted text: ' + forbidden);
    assert.equal(JSON.stringify(r.generator).includes(r.evidence.inputSha256), false, 'hash lives in evidence, not generator');
    const keys = Object.keys(r.proposed_values).sort();
    const allowed = r.effect_kind === 'deal.update' ? ['next_step', 'next_step_due_date'] : ['due_date', 'kind', 'priority', 'title'];
    assert.deepEqual(keys, allowed);
    const days = (new Date(r.expires_at).getTime() - Date.now()) / 86400000;
    assert.ok(days > 6.9 && days <= 7.01, 'expiry is seven days: ' + days);
  }
  // No business-table, event, task or outbox writes.
  const after = { deal: (await one('select version, stage, amount, close_date::text as close_date, next_step, next_step_due_date::text as next_step_due_date from rock.deal where id=$1', [deal.id])), events: (await one('select count(*)::int as n from rock.deal_event where deal_id=$1', [deal.id])).n, tasks: (await one('select count(*)::int as n from rock.task where deal_id=$1', [deal.id])).n, outbox: (await one('select count(*)::int as n from rock.outbox_event')).n };
  assert.deepEqual(after, before);
  // Only proposal audit events were added; details contain whitelisted keys only and no proposal values or pasted text.
  const audits = await rows("select action, detail from rock.audit_event where action like 'ai_proposal.%' order by id");
  const allowedKeys = new Set(['effectKind', 'fields', 'originKind', 'result', 'decisionReasonCode', 'derivedFromId', 'humanEditedFields', 'reasonCode', 'reason', 'stopKind', 'incidentRef']);
  const allowedActions = new Set(['ai_proposal.generated', 'ai_proposal.created', 'ai_proposal.rejected', 'ai_proposal.expired', 'ai_proposal.revised', 'ai_proposal.superseded', 'ai_proposal.purged', 'ai_proposal.control_enabled', 'ai_proposal.control_disabled', 'ai_proposal.control_view', 'ai_proposal.control_update', 'ai_proposal.purge', 'ai_proposal.generate', 'ai_proposal.revise', 'ai_proposal.apply']);
  for (const a of audits) {
    assert.ok(allowedActions.has(a.action), a.action);
    for (const k of Object.keys(a.detail)) assert.ok(allowedKeys.has(k), 'unexpected audit detail key ' + k + ' for ' + a.action);
  }
  const auditText = JSON.stringify(audits);
  for (const forbidden of ['1,500万円', '見積書を送付する', '電話で見積条件を確認する', '初回ヒアリング', '次回:', 'ユーザー入力']) assert.equal(auditText.includes(forbidden), false, 'audit has no values/pasted text: ' + forbidden);
  assert.ok(audits.some((a: any) => a.action === 'ai_proposal.created' && a.detail.fields.includes('next_step')));
  // Listing and detail are creator-only. D35/WP4: apply is mounted outside the proposal-flag gate; the proposal flag is ON here, so the dedicated apply flag OFF returns 409 APPLY_DISABLED.
  const listed = await get(USER.aoki, '/deals/' + deal.id + '/proposals');
  assert.equal(listed.proposals.length, 2); assert.deepEqual(listed.proposals.map((p: any) => p.id).sort(), res.body.openProposals.map((p: any) => p.id).sort());
  const got = await get(USER.aoki, '/proposals/' + dealProp.id); assert.equal(got.id, dealProp.id); assert.equal(got.proposedValues.next_step, '見積書を送付する');
  assert.equal((await call(USER.east, 'GET', '/proposals/' + dealProp.id)).status, 404, 'manager cannot read another creator proposal');
  assert.deepEqual((await get(USER.east, '/deals/' + deal.id + '/proposals')).proposals, [], 'creator-only list');
  assert.equal((await call(USER.koyanagi, 'GET', '/deals/' + deal.id + '/proposals')).status, 404, 'invisible deal is 404');
  assert.equal((await call(USER.director, 'GET', '/proposals/' + dealProp.id)).status, 404, 'admin does not bypass creator-only access');
  const applyOff = await call(USER.aoki, 'POST', '/proposals/' + dealProp.id + '/apply', {});
  assert.equal(applyOff.status, 409, applyOff.text); assert.equal(applyOff.body.code, 'APPLY_DISABLED');
  const applyOffAudit = await one("select actor_id, outcome, detail from rock.audit_event where action='ai_proposal.apply' and object_id=$1 order by id desc limit 1", [dealProp.id]);
  assert.equal(applyOffAudit.actor_id, USER.aoki); assert.equal(applyOffAudit.outcome, 'denied'); assert.deepEqual(applyOffAudit.detail, { reason: 'APPLY_DISABLED' });
  for (const [body, expected] of [[{ text: '' }, 422], [{ text: 'x'.repeat(5001) }, 422], [{ text: 123 }, 422], [{ text: '次回: x', extra: 1 }, 422]] as const) {
    assert.equal((await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', body)).status, expected);
  }
});

test('stage 1 rules ignore forbidden fields and past/null dates; explicit task marker is distinct from next-step line', async () => {
  const base = { id: 'deal-1', version: 3, next_step: '現在の次の一手', next_step_due_date: null };
  const past = generateRuleCandidates({ deal: base, text: '受注しました。金額は2,000万円。完了予定日: 2027-03-15\n次回: 再訪する\n次の一手期限: 2020-01-01\nタスク[メール]: 資料を送る 2020-01-02', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.equal(past.length, 2);
  assert.deepEqual(past[0].proposedValues, { next_step: '再訪する' });
  assert.equal(past[1].proposedValues.title, '資料を送る 2020-01-02');
  assert.equal(past[1].proposedValues.kind, 'email'); assert.equal('due_date' in past[1].proposedValues, false);
  const taskOnly = generateRuleCandidates({ deal: base, text: 'タスク: 見積書を準備する', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.equal(taskOnly.length, 1); assert.equal(taskOnly[0].effectKind, 'task.create'); assert.deepEqual(taskOnly[0].proposedValues, { title: '見積書を準備する', kind: 'todo', priority: 'normal' });
  const todoOnly = generateRuleCandidates({ deal: base, text: 'TODO: 電話する', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.equal(todoOnly.length, 1); assert.equal(todoOnly[0].effectKind, 'deal.update');
  assert.equal(generateRuleCandidates({ deal: base, text: '特記事項なし', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true }).length, 0);
  assert.equal(generateRuleCandidates({ deal: { ...base, next_step: '同じ' }, text: '次回: 同じ', today: '2026-12-24', canUpdateDeal: true, canCreateTask: false }).length, 0, 'no-op is not proposed');
  assert.equal(generateRuleCandidates({ deal: base, text: '次回: 案', today: '2026-12-24', canUpdateDeal: false, canCreateTask: true }).length, 0, 'permission gates generator');
  assert.throws(() => validateProposalValues('deal.update', { next_step: 'x', amount: 1 }, '2026-12-24'), /提案できない項目/);
  assert.throws(() => validateProposalValues('deal.update', { next_step: 'x', next_step_due_date: '2020-01-01' }, '2026-12-24'), /今日以降/);
  assert.throws(() => validateProposalValues('deal.update', { next_step: 'x', next_step_due_date: null }, '2026-12-24'), /YYYY-MM-DD/);
  assert.throws(() => validateProposalValues('task.create', { title: '' }, '2026-12-24'), /タスク名/);
  // F1: a year-qualified past date must not be re-read as a yearless month/day and rolled into next year.
  const yearPast = generateRuleCandidates({ deal: base, text: '次回: 約束する\n次の一手期限: 2026年3月1日', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.equal(yearPast.length, 1); assert.deepEqual(yearPast[0].proposedValues, { next_step: '約束する' });
  const yearFuture = generateRuleCandidates({ deal: base, text: '次回: 約束する\n次の一手期限: 2027年1月15日', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.deepEqual(yearFuture[0].proposedValues, { next_step: '約束する', next_step_due_date: '2027-01-15' });
  // D4: only the next-step line and explicit due lines supply the due date.
  const unrelated = generateRuleCandidates({ deal: base, text: '次回: 連絡する\n見積有効期限: 2027-01-10\n本日はありがとう', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.deepEqual(unrelated[0].proposedValues, { next_step: '連絡する' });
  const dueLine = generateRuleCandidates({ deal: base, text: '次回: 連絡する\n次回期限: 2027-01-10', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.deepEqual(dueLine[0].proposedValues, { next_step: '連絡する', next_step_due_date: '2027-01-10' });
  // D3: explicit task syntax v2; no heuristic kind/priority inference, no truncation, no duplicate of the next step.
  const v2task = generateRuleCandidates({ deal: base, text: 'タスク[電話]: 見積条件を確認する 2027-01-15 【至急】', today: '2026-12-24', canUpdateDeal: false, canCreateTask: true });
  assert.deepEqual(v2task[0].proposedValues, { title: '見積条件を確認する', kind: 'call', priority: 'high', due_date: '2027-01-15' });
  assert.deepEqual(v2task[0].ruleIds, ['task_line_v3']);
  const meetingTask = generateRuleCandidates({ deal: base, text: 'タスク[会議]: 打合せ資料を作成する 優先度:高', today: '2026-12-24', canUpdateDeal: false, canCreateTask: true });
  assert.deepEqual(meetingTask[0].proposedValues, { title: '打合せ資料を作成する', kind: 'meeting', priority: 'high' });
  const heuristicOld = generateRuleCandidates({ deal: base, text: 'タスク: 打合せ資料を作成する 重要', today: '2026-12-24', canUpdateDeal: false, canCreateTask: true });
  assert.deepEqual(heuristicOld[0].proposedValues, { title: '打合せ資料を作成する 重要', kind: 'todo', priority: 'normal' });
  const tooLong = generateRuleCandidates({ deal: base, text: 'タスク[電話]: ' + 'あ'.repeat(151), today: '2026-12-24', canUpdateDeal: false, canCreateTask: true });
  assert.equal(tooLong.length, 0);
  const overlapNext = generateRuleCandidates({ deal: base, text: '次回: 見積書を送付する\nタスク[電話]: 見積書を送付する', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.equal(overlapNext.length, 1); assert.equal(overlapNext[0].effectKind, 'deal.update');
  const overlapCurrent = generateRuleCandidates({ deal: base, text: 'タスク[電話]: 現在の次の一手', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.equal(overlapCurrent.length, 0);
  assert.equal(buildGenerator(['next_step_line_v1', 'next_step_due_date_v2', 'task_line_v3']).ruleVersion, 3);
});

test('stage 1 regeneration reuses identical open proposals, replaces changed ones as rejected(REGENERATED), and human revisions supersede with inherited evidence/expiry', async () => {
  const t = await today(); const due1 = addDays(t, 8); const due2 = addDays(t, 12); const due3 = addDays(t, 15);
  const deal = await createDeal(USER.aoki, '再生成と人間修正版検証', { nextStep: '初回', nextStepDueDate: null });
  const textA = `次回: 初回案内\n次の一手期限: ${due1}`;
  const first = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: textA }); assert.equal(first.status, 201, first.text);
  assert.equal(first.body.result.created.length, 1);
  const p1 = first.body.result.created[0]; assert.equal(p1.effectKind, 'deal.update');
  const countCreated = async () => (await one("select count(*)::int as n from rock.ai_change_proposal where target_id=$1", [deal.id])).n;
  const countAudit = async (action: string) => (await one('select count(*)::int as n from rock.audit_event where action=$1 and object_id=$2', [action, String(p1.id)])).n;
  const createdAuditsBefore = await countAudit('ai_proposal.created');
  // Identical regeneration returns the existing open proposal without extending expiry or adding rows/audits.
  const again = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: textA }); assert.equal(again.status, 201, again.text);
  assert.equal(again.body.result.created.length, 0); assert.equal(again.body.result.replaced.length, 0); assert.equal(again.body.result.unchanged.length, 1);
  assert.equal(again.body.result.unchanged[0].id, p1.id); assert.equal(again.body.result.unchanged[0].expiresAt, p1.expiresAt);
  assert.equal(await countCreated(), 1); assert.equal(await countAudit('ai_proposal.created'), createdAuditsBefore);
  // Changed content re-generates: old open becomes rejected(REGENERATED) with 30-day retention; new open is created.
  const textB = `次回: 変更後の次の一手\n次の一手期限: ${due2}`;
  const replaced = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: textB }); assert.equal(replaced.status, 201, replaced.text);
  assert.equal(replaced.body.result.replaced.length, 1); assert.equal(replaced.body.result.created.length, 1);
  const oldDto = replaced.body.result.replaced[0]; const p2 = replaced.body.result.created[0];
  assert.equal(oldDto.id, p1.id); assert.equal(oldDto.status, 'rejected'); assert.equal(oldDto.decisionReasonCode, 'REGENERATED');
  const oldRow = await one('select status, decision_reason_code, retention_until, decided_at, proposed_values from rock.ai_change_proposal where id=$1', [p1.id]);
  assert.equal(oldRow.status, 'rejected'); assert.equal(oldRow.decision_reason_code, 'REGENERATED'); assert.ok(oldRow.decided_at);
  const retentionDays = (new Date(oldRow.retention_until).getTime() - Date.now()) / 86400000; assert.ok(retentionDays > 29.9 && retentionDays <= 30.01);
  assert.ok(oldRow.proposed_values); assert.equal(p2.id === p1.id, false); assert.equal(p2.status, 'open'); assert.deepEqual(replaced.body.openProposals.map((x: any) => x.id), [p2.id]);
  assert.ok((await rows("select 1 from rock.audit_event where action='ai_proposal.rejected' and object_id=$1 and detail->>'decisionReasonCode'='REGENERATED'", [p1.id])).length === 1);
  // Human revision: parent becomes superseded, child keeps base/expiry/evidence lineage and records edited fields.
  const rev = await call(USER.aoki, 'POST', '/proposals/' + p2.id + '/revision', { proposedValues: { next_step: '人間が修正した次の一手', next_step_due_date: due3 } });
  assert.equal(rev.status, 201, rev.text);
  const child = rev.body.proposal; assert.equal(rev.body.supersededProposalId, p2.id);
  assert.equal(child.derivedFromId, p2.id); assert.deepEqual(child.humanEditedFields.sort(), ['next_step', 'next_step_due_date']);
  assert.equal(child.proposedValues.next_step, '人間が修正した次の一手'); assert.equal(child.proposedValues.next_step_due_date, due3);
  assert.equal(child.baseVersion, p2.baseVersion); assert.deepEqual(child.baseValues, p2.baseValues); assert.equal(child.expiresAt, p2.expiresAt); assert.equal(child.status, 'open');
  assert.ok(child.reasons.every((r: string) => r.includes('定型ルール')));
  const parentRow = await one('select status from rock.ai_change_proposal where id=$1', [p2.id]); assert.equal(parentRow.status, 'superseded');
  const childRow = await one('select evidence, derived_from_id, status from rock.ai_change_proposal where id=$1', [child.id]);
  assert.equal(childRow.evidence.inheritedFromProposalId, p2.id); assert.equal(childRow.evidence.basis, 'original_proposal_evidence'); assert.equal(typeof childRow.evidence.originalEvidenceDigest, 'string'); assert.equal(childRow.evidence.originalEvidenceDigest.length, 64);
  assert.ok((await rows("select 1 from rock.audit_event where action='ai_proposal.revised' and object_id=$1 and detail->>'derivedFromId'=$2", [child.id, p2.id])).length === 1);
  assert.ok((await rows("select 1 from rock.audit_event where action='ai_proposal.superseded' and object_id=$1", [p2.id])).length === 1);
  // Revision validation and authorization.
  const openList = await get(USER.aoki, '/deals/' + deal.id + '/proposals'); assert.deepEqual(openList.proposals.filter((p: any) => p.status === 'open').map((p: any) => p.id), [child.id]);
  for (const [payload, expected] of [
    [{ proposedValues: { next_step: 'x' } }, 422], [{ proposedValues: { next_step: 'x', next_step_due_date: due3, amount: 1 } }, 422],
    [{ proposedValues: { next_step: '人間が修正した次の一手', next_step_due_date: due3 } }, 422],
    [{ proposedValues: { next_step: 'OK', next_step_due_date: '2020-01-01' } }, 422],
    [{ proposedValues: { next_step: null, next_step_due_date: due3 } }, 422], [{ proposedValues: {}, extra: 1 }, 422],
  ] as const) assert.equal((await call(USER.aoki, 'POST', '/proposals/' + child.id + '/revision', payload)).status, expected, JSON.stringify(payload));
  assert.equal((await call(USER.east, 'POST', '/proposals/' + child.id + '/revision', { proposedValues: { next_step: '乗っ取り', next_step_due_date: due3 } })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/proposals/' + p2.id + '/revision', { proposedValues: { next_step: '再修正', next_step_due_date: due3 } })).status, 409);
  // Task proposals also support human revision and enforce task allow-list types.
  const tdeal = await createDeal(USER.aoki, 'タスク修正版検証');
  const tgen = await call(USER.aoki, 'POST', '/deals/' + tdeal.id + '/proposals', { text: `タスク: メールで資料を送る ${due1}` }); assert.equal(tgen.status, 201, tgen.text);
  const tp = tgen.body.result.created[0]; assert.equal(tp.effectKind, 'task.create');
  assert.equal((await call(USER.aoki, 'POST', '/proposals/' + tp.id + '/revision', { proposedValues: { title: '修正タスク', kind: 'bogus', priority: 'high', due_date: due2 } })).status, 422);
  const tr = await call(USER.aoki, 'POST', '/proposals/' + tp.id + '/revision', { proposedValues: { title: '修正タスク', kind: 'call', priority: 'low', due_date: due2 } });
  assert.equal(tr.status, 201, tr.text); assert.equal(tr.body.proposal.effectKind, 'task.create'); assert.equal(tr.body.proposal.proposedValues.title, '修正タスク');
  assert.deepEqual(tr.body.proposal.humanEditedFields.sort(), ['due_date', 'kind', 'priority', 'title']);
});

test('stage 1 reject, expiry, tenant stop behavior and generation limit', async () => {
  // Normal reject by creator is terminal and audited; others cannot see it.
  const deal = await createDeal(USER.aoki, '却下と停止検証');
  const gen = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: '次回: 却下テスト' }); assert.equal(gen.status, 201, gen.text);
  const open = gen.body.result.created[0];
  assert.equal((await call(USER.east, 'POST', '/proposals/' + open.id + '/reject', {})).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/proposals/' + open.id + '/reject', { extra: 1 })).status, 422);
  const rejected = await call(USER.aoki, 'POST', '/proposals/' + open.id + '/reject', {}); assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.body.proposal.status, 'rejected'); assert.equal(rejected.body.proposal.decisionReasonCode, 'HUMAN_REJECTED');
  const rejRow = await one('select status, decision_reason_code, decided_by, decided_at, retention_until from rock.ai_change_proposal where id=$1', [open.id]);
  assert.equal(rejRow.status, 'rejected'); assert.equal(rejRow.decision_reason_code, 'HUMAN_REJECTED'); assert.equal(rejRow.decided_by, USER.aoki); assert.ok(rejRow.decided_at);
  const rDays = (new Date(rejRow.retention_until).getTime() - Date.now()) / 86400000; assert.ok(rDays > 29.9 && rDays <= 30.01);
  assert.equal((await call(USER.aoki, 'POST', '/proposals/' + open.id + '/reject', {})).status, 409);
  assert.equal((await call(USER.aoki, 'POST', '/proposals/' + open.id + '/revision', { proposedValues: { next_step: '再修正' } })).status, 409);
  assert.equal((await get(USER.aoki, '/proposals/' + open.id)).status, 'rejected');
  // Tenant stop: generation/revision denied, existing proposals stay readable/rejectable and purges remain allowed.
  const stopDeal = await createDeal(USER.aoki, '停止中検証');
  const sg = await call(USER.aoki, 'POST', '/deals/' + stopDeal.id + '/proposals', { text: '次回: 停止前の提案' }); assert.equal(sg.status, 201);
  const stopOpen = sg.body.result.created[0];
  const disabled = await call(USER.director, 'PUT', '/proposal-control', { enabled: false, reasonCode: 'SYNTHETIC_STOP_TEST' }); assert.equal(disabled.status, 200);
  assert.equal((await get(USER.aoki, '/proposals/availability')).tenantEnabled, false);
  const genStopped = await call(USER.aoki, 'POST', '/deals/' + stopDeal.id + '/proposals', { text: '次回: 停止中の生成' }); assert.equal(genStopped.status, 409); assert.equal(genStopped.body.code, 'PROPOSALS_TENANT_DISABLED');
  const revStopped = await call(USER.aoki, 'POST', '/proposals/' + stopOpen.id + '/revision', { proposedValues: { next_step: '停止中の修正' } }); assert.equal(revStopped.status, 409); assert.equal(revStopped.body.code, 'PROPOSALS_TENANT_DISABLED');
  assert.equal((await call(USER.aoki, 'GET', '/proposals/' + stopOpen.id)).body.id, stopOpen.id, 'read allowed while stopped');
  const listStopped = await get(USER.aoki, '/deals/' + stopDeal.id + '/proposals'); assert.equal(listStopped.proposals.length, 1);
  const rejStopped = await call(USER.aoki, 'POST', '/proposals/' + stopOpen.id + '/reject', {}); assert.equal(rejStopped.status, 200, rejStopped.text); assert.equal(rejStopped.body.proposal.status, 'rejected');
  assert.equal((await call(USER.director, 'POST', '/proposals/purge', { confirm: true })).status, 200, 'admin purge works while tenant control is off');
  const reenabled = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'STAGE1_RESUMED' }); assert.equal(reenabled.status, 200);
  // Expired fixture: reject/revision commit expired + retention + audit then return 410; generation replaces expired with a fresh open.
  const expDeal = await createDeal(USER.aoki, '期限切れ却下検証'); const expId = await insertProposalRow({ target_id: expDeal.id, expires_at: new Date(Date.now() - 86400000).toISOString() });
  const expDto = await get(USER.aoki, '/proposals/' + expId); assert.equal(expDto.status, 'open'); assert.equal(expDto.isExpired, true);
  const rExp = await call(USER.aoki, 'POST', '/proposals/' + expId + '/reject', {}); assert.equal(rExp.status, 410); assert.equal(rExp.body.code, 'PROPOSAL_EXPIRED');
  const expRow = await one('select status, decision_reason_code, retention_until, decided_at from rock.ai_change_proposal where id=$1', [expId]);
  assert.equal(expRow.status, 'expired'); assert.equal(expRow.decision_reason_code, null); assert.ok(expRow.decided_at);
  const expRetDays = (new Date(expRow.retention_until).getTime() - (Date.now() - 86400000)) / 86400000; assert.ok(expRetDays > 29.9 && expRetDays <= 30.01);
  assert.equal((await call(USER.aoki, 'POST', '/proposals/' + expId + '/reject', {})).status, 409);
  assert.ok((await rows("select 1 from rock.audit_event where action='ai_proposal.expired' and object_id=$1", [expId])).length === 1);
  const expRevDeal = await createDeal(USER.aoki, '期限切れ修正検証'); const expRevId = await insertProposalRow({ target_id: expRevDeal.id, expires_at: new Date(Date.now() - 86400000).toISOString() });
  const revExp = await call(USER.aoki, 'POST', '/proposals/' + expRevId + '/revision', { proposedValues: { next_step: '期限切れ修正' } }); assert.equal(revExp.status, 410); assert.equal(revExp.body.code, 'PROPOSAL_EXPIRED');
  assert.equal((await one('select status from rock.ai_change_proposal where id=$1', [expRevId])).status, 'expired');
  const regenDeal = await createDeal(USER.aoki, '期限切れ再生成検証'); const oldExp = await insertProposalRow({ target_id: regenDeal.id, expires_at: new Date(Date.now() - 86400000).toISOString(), proposed_values: { next_step: '古い提案' } });
  const regenExp = await call(USER.aoki, 'POST', '/deals/' + regenDeal.id + '/proposals', { text: '次回: 新しい提案' }); assert.equal(regenExp.status, 201, regenExp.text);
  const oldExpRow = await one('select status, decision_reason_code, retention_until from rock.ai_change_proposal where id=$1', [oldExp]);
  assert.equal(oldExpRow.status, 'expired'); assert.equal(oldExpRow.decision_reason_code, null); assert.ok(oldExpRow.retention_until);
  assert.equal(regenExp.body.result.created.length, 1); assert.equal(regenExp.body.result.created[0].proposedValues.next_step, '新しい提案');
  // Generation rate limit: 50 generation operations in the current JST day block the next one for that user.
  const fdeal = await createDeal(USER.fujino, '上限検証');
  await db.write((q) => q("insert into rock.audit_event (tenant_id, actor_id, actor_label, action, object_type, object_id, outcome, detail) select $1, $2, '', 'ai_proposal.generated', 'ai_proposal', $3, 'success', '{\"originKind\":\"rule\",\"fields\":[]}'::jsonb from generate_series(1,50)", [TENANT, USER.fujino, fdeal.id]));
  const limited = await call(USER.fujino, 'POST', '/deals/' + fdeal.id + '/proposals', { text: '次回: 51回目' }); assert.equal(limited.status, 429); assert.equal(limited.body.code, 'GENERATION_LIMIT_REACHED');
  assert.equal((await one('select count(*)::int as n from rock.ai_change_proposal where target_id=$1', [fdeal.id])).n, 0);
});

test('stage 1 purge transitions expired opens, purges due payloads including superseded lineage, and is idempotent/admin-only', async () => {
  const d1 = await createDeal(USER.aoki, 'パージ却下期限検証'); const dueRejected = await insertProposalRow({ target_id: d1.id, status: 'rejected', decision_reason_code: 'HUMAN_REJECTED', expires_at: isoPlus(-10 * 86400000), retention_until: isoPlus(-86400000), decided_at: isoPlus(-86400000) });
  const d2 = await createDeal(USER.aoki, 'パージ系譜検証'); const lineageExp = isoPlus(5 * 86400000); const parent = await insertProposalRow({ target_id: d2.id, status: 'superseded', expires_at: lineageExp, retention_until: null });
  const child = await insertProposalRow({ target_id: d2.id, status: 'rejected', decision_reason_code: 'HUMAN_REJECTED', derived_from_id: parent, expires_at: lineageExp, retention_until: isoPlus(-86400000), decided_at: isoPlus(-86400000) });
  const d3 = await createDeal(USER.aoki, 'パージ適用済みと古い期限切れ'); const applied = await insertProposalRow({ target_id: d3.id, status: 'applied', decision_reason_code: null, expires_at: isoPlus(-20 * 86400000), retention_until: isoPlus(10 * 86400000), applied_at: isoPlus(-20 * 86400000) });
  const oldOpen = await insertProposalRow({ target_id: d3.id, effect_kind: 'task.create', field_names: ['title'], base_values: {}, proposed_values: { title: '古いタスク提案' }, expires_at: isoPlus(-40 * 86400000) });
  const d4 = await createDeal(USER.aoki, 'パージ期限前検証'); const notDue = await insertProposalRow({ target_id: d4.id, status: 'rejected', decision_reason_code: 'HUMAN_REJECTED', expires_at: isoPlus(-2 * 86400000), retention_until: isoPlus(5 * 86400000), decided_at: isoPlus(-2 * 86400000) });
  assert.equal((await call(USER.aoki, 'POST', '/proposals/purge', { confirm: true })).status, 403);
  const run = await call(USER.director, 'POST', '/proposals/purge', { confirm: true }); assert.equal(run.status, 200, run.text);
  assert.ok(run.body.expired >= 1); assert.ok(run.body.purged >= 4);
  const state = async (id: string) => one('select status, decision_reason_code, retention_until, payload_purged_at, base_values, proposed_values, evidence from rock.ai_change_proposal where id=$1', [id]);
  const s1 = await state(dueRejected); assert.ok(s1.payload_purged_at); assert.deepEqual([s1.base_values, s1.proposed_values, s1.evidence], [null, null, null]);
  const sp = await state(parent); const sc = await state(child);
  assert.equal(sp.status, 'superseded'); assert.ok(sp.payload_purged_at); assert.deepEqual([sp.base_values, sp.proposed_values, sp.evidence], [null, null, null]); assert.ok(sc.payload_purged_at);
  const sa = await state(applied); assert.equal(sa.payload_purged_at, null); assert.ok(sa.proposed_values, 'future retention keeps applied payload'); assert.equal(sa.status, 'applied');
  const so = await state(oldOpen); assert.equal(so.status, 'expired'); assert.equal(so.decision_reason_code, null); assert.ok(so.retention_until); assert.ok(so.payload_purged_at); assert.deepEqual([so.base_values, so.proposed_values, so.evidence], [null, null, null]);
  const sn = await state(notDue); assert.equal(sn.payload_purged_at, null); assert.ok(sn.proposed_values);
  const expiredAudit = await rows("select detail from rock.audit_event where action='ai_proposal.expired' and object_id=$1", [oldOpen]); assert.equal(expiredAudit.length, 1);
  const purgedAudit = await rows("select detail from rock.audit_event where action='ai_proposal.purged' and object_id = any($1::text[])", [[dueRejected, parent, child, oldOpen]]); assert.equal(purgedAudit.length, 4);
  for (const a of purgedAudit) { assert.equal(a.detail.result, 'purged'); assert.equal(JSON.stringify(a.detail).includes('古いタスク提案'), false); assert.equal(JSON.stringify(a.detail).includes('提案メモ'), false); }
  // Idempotent second run does not purge or transition anything again.
  const second = await call(USER.director, 'POST', '/proposals/purge', { confirm: true }); assert.equal(second.status, 200, second.text);
  assert.deepEqual(second.body, { expired: 0, purged: 0 });
});

test('rule v2 and fixes: F2 current values, F3 cumulative edited fields, F4 base-value rejection, F5 denial audit and D5 duplicate guard', async () => {
  const t = await today(); const due1 = addDays(t, 9); const due2 = addDays(t, 13); const due3 = addDays(t, 15);
  // F2: list exposes current deal values separately from the generation-time baseValues snapshot.
  const d2 = await createDeal(USER.aoki, 'F2現在値検証', { nextStep: '生成時の次の一手', nextStepDueDate: null });
  const g2 = await call(USER.aoki, 'POST', '/deals/' + d2.id + '/proposals', { text: `次回: 提案する次の一手\n次の一手期限: ${due1}` }); assert.equal(g2.status, 201, g2.text);
  const p2 = g2.body.result.created[0]; assert.equal(p2.effectKind, 'deal.update');
  const l2a = await get(USER.aoki, '/deals/' + d2.id + '/proposals');
  assert.deepEqual(l2a.currentValues, { next_step: '生成時の次の一手', next_step_due_date: null }); assert.equal(l2a.version, 1);
  assert.equal(l2a.proposals.find((x: any) => x.id === p2.id).baseValues.next_step, '生成時の次の一手');
  await db.write((q) => q("update rock.deal set next_step = '現在の次の一手', next_step_due_date = $2::date, version = version + 1 where id = $1", [d2.id, due2]));
  const l2b = await get(USER.aoki, '/deals/' + d2.id + '/proposals');
  assert.deepEqual(l2b.currentValues, { next_step: '現在の次の一手', next_step_due_date: due2 }); assert.equal(l2b.version, 2);
  const p2b = l2b.proposals.find((x: any) => x.id === p2.id);
  assert.equal(p2b.baseValues.next_step, '生成時の次の一手'); assert.equal(p2b.baseValues.next_step_due_date, null); assert.equal(p2b.proposedValues.next_step, '提案する次の一手');

  // F3: humanEditedFields accumulates across chained human revisions.
  const d3 = await createDeal(USER.aoki, 'F3累積検証', { nextStep: '初期値' });
  const g3 = await call(USER.aoki, 'POST', '/deals/' + d3.id + '/proposals', { text: `次回: 案A\n次の一手期限: ${due1}` }); assert.equal(g3.status, 201, g3.text);
  const p3 = g3.body.result.created[0];
  const r31 = await call(USER.aoki, 'POST', '/proposals/' + p3.id + '/revision', { proposedValues: { next_step: '案B', next_step_due_date: due1 } }); assert.equal(r31.status, 201, r31.text);
  const c31 = r31.body.proposal; assert.deepEqual(c31.humanEditedFields, ['next_step']);
  const r32 = await call(USER.aoki, 'POST', '/proposals/' + c31.id + '/revision', { proposedValues: { next_step: '案B', next_step_due_date: due2 } }); assert.equal(r32.status, 201, r32.text);
  const c32 = r32.body.proposal; assert.equal(c32.derivedFromId, c31.id); assert.deepEqual([...c32.humanEditedFields].sort(), ['next_step', 'next_step_due_date']);
  const revAudit = await one("select detail from rock.audit_event where action='ai_proposal.revised' and object_id=$1", [c32.id]);
  assert.deepEqual([...revAudit.detail.humanEditedFields].sort(), ['next_step', 'next_step_due_date']);
  assert.equal((await get(USER.aoki, '/proposals/' + c31.id)).status, 'superseded');

  // F4: a human revision may not set a field equal to the generation-time base value.
  const d4 = await createDeal(USER.aoki, 'F4基準値検証', { nextStep: '基準の値' });
  const g4 = await call(USER.aoki, 'POST', '/deals/' + d4.id + '/proposals', { text: `次回: 提案A\n次の一手期限: ${due1}` }); assert.equal(g4.status, 201, g4.text);
  const p4 = g4.body.result.created[0];
  const bad4 = await call(USER.aoki, 'POST', '/proposals/' + p4.id + '/revision', { proposedValues: { next_step: '基準の値', next_step_due_date: due2 } });
  assert.equal(bad4.status, 422); assert.equal(bad4.body.code, 'INVALID_VALUE');
  const after4 = await get(USER.aoki, '/proposals/' + p4.id); assert.equal(after4.status, 'open'); assert.equal(after4.derivedFromId, null);
  const d4b = await createDeal(USER.aoki, 'F4期限基準値検証', { nextStep: '基準の値', nextStepDueDate: due1 });
  const g4b = await call(USER.aoki, 'POST', '/deals/' + d4b.id + '/proposals', { text: `次回: 提案A\n次の一手期限: ${due2}` }); assert.equal(g4b.status, 201, g4b.text);
  const p4b = g4b.body.result.created[0];
  const bad4b = await call(USER.aoki, 'POST', '/proposals/' + p4b.id + '/revision', { proposedValues: { next_step: '提案B', next_step_due_date: due1 } });
  assert.equal(bad4b.status, 422); assert.equal(bad4b.body.code, 'INVALID_VALUE');
  assert.equal((await one("select count(*)::int as n from rock.ai_change_proposal where derived_from_id = any($1::uuid[])", [[p4.id, p4b.id]])).n, 0);

  // D5: an unfinished task for the same deal/user/title suppresses task.create; a done one does not.
  const d5 = await createDeal(USER.aoki, 'F5重複タスク検証');
  const taskRow = (await db.write((q) => q("insert into rock.task (tenant_id, title, assignee_id, created_by, deal_id) values ($1,$2,$3,$3,$4) returning id", [TENANT, '既存の未完了タスク', USER.aoki, d5.id]))).rows[0];
  const g5 = await call(USER.aoki, 'POST', '/deals/' + d5.id + '/proposals', { text: '次回: D5の次の一手\nタスク[電話]: 既存の未完了タスク' }); assert.equal(g5.status, 201, g5.text);
  assert.equal(g5.body.result.created.length, 1); assert.equal(g5.body.result.created[0].effectKind, 'deal.update');
  assert.equal((await one("select count(*)::int as n from rock.ai_change_proposal where target_id=$1 and effect_kind='task.create'", [d5.id])).n, 0);
  await db.write((q) => q("update rock.task set status = 'done', completed_at = now() where id = $1", [taskRow.id]));
  const g5b = await call(USER.aoki, 'POST', '/deals/' + d5.id + '/proposals', { text: '次回: D5の次の一手\nタスク[電話]: 既存の未完了タスク' }); assert.equal(g5b.status, 201, g5b.text);
  assert.equal(g5b.body.result.created.length, 1); assert.equal(g5b.body.result.created[0].effectKind, 'task.create'); assert.equal(g5b.body.result.created[0].proposedValues.title, '既存の未完了タスク');

  // F5: permission denials for generation and revision are audited in a separate tx with fixed-code detail only.
  const d6 = await createDeal(USER.aoki, 'F5拒否監査検証');
  const g6 = await call(USER.aoki, 'POST', '/deals/' + d6.id + '/proposals', { text: '次回: F5の提案' }); assert.equal(g6.status, 201, g6.text);
  const p6 = g6.body.result.created[0];
  const noGrantCtx = { tenantId: TENANT, userId: USER.aoki, isAdmin: false, roles: [] } as any;
  await assert.rejects(() => generateProposals(db, noGrantCtx, d6.id, { text: '次回: 権限なし生成' }), (e: any) => e?.status === 403 && e?.code === 'NO_GRANT');
  const genDenied = await one("select actor_id, outcome, detail from rock.audit_event where action='ai_proposal.generate' and object_type='deal' and object_id=$1 and outcome='denied' order by id desc limit 1", [d6.id]);
  assert.ok(genDenied); assert.equal(genDenied.actor_id, USER.aoki); assert.equal(genDenied.outcome, 'denied'); assert.deepEqual(genDenied.detail, { reason: 'NO_GRANT' });
  await assert.rejects(() => reviseProposal(db, noGrantCtx, p6.id, { proposedValues: { next_step: '権限なし修正' } }), (e: any) => e?.status === 403 && e?.code === 'NO_GRANT');
  const revDenied = await one("select actor_id, outcome, detail from rock.audit_event where action='ai_proposal.revise' and object_id=$1 and outcome='denied' order by id desc limit 1", [p6.id]);
  assert.ok(revDenied); assert.equal(revDenied.actor_id, USER.aoki); assert.equal(revDenied.outcome, 'denied'); assert.deepEqual(revDenied.detail, { reason: 'NO_GRANT' });
  assert.equal((await get(USER.aoki, '/proposals/' + p6.id)).status, 'open');
  const stoppedGen = await rows("select detail from rock.audit_event where action='ai_proposal.generate' and outcome='denied' and detail->>'reason'='PROPOSALS_TENANT_DISABLED'");
  assert.ok(stoppedGen.length >= 1, 'stopped generation denial is audited');
  const stoppedRev = await rows("select detail from rock.audit_event where action='ai_proposal.revise' and outcome='denied' and detail->>'reason'='PROPOSALS_TENANT_DISABLED'");
  assert.ok(stoppedRev.length >= 1, 'stopped revision denial is audited');
  for (const a of [...stoppedGen, ...stoppedRev]) assert.deepEqual(Object.keys(a.detail), ['reason']);
});

test('F6: host-local purge CLI needs no admin session, refuses non-admin actors and is idempotent', async () => {
  const d = await createDeal(USER.aoki, 'F6ローカルCLIパージ検証');
  const dueId = await insertProposalRow({ target_id: d.id, status: 'rejected', decision_reason_code: 'HUMAN_REJECTED', expires_at: isoPlus(-10 * 86400000), retention_until: isoPlus(-86400000) });
  // The local CLI must work while the tenant proposal control is off (a daily retention job cannot depend on an admin HTTP session).
  const off = await call(USER.director, 'PUT', '/proposal-control', { enabled: false, reasonCode: 'F6_CLI_TEST' }); assert.equal(off.status, 200);
  await assert.rejects(() => runProposalPurgeCli(['--tenant-id', TENANT, '--actor-id', USER.aoki], { ROCK_DB: DB }), /管理者/);
  assert.equal((await one('select payload_purged_at from rock.ai_change_proposal where id=$1', [dueId])).payload_purged_at, null);
  const result = await runProposalPurgeCli(['--tenant-id', TENANT, '--actor-id', USER.director], { ROCK_DB: DB });
  assert.equal(result.tenantId, TENANT); assert.equal(result.actorId, USER.director); assert.ok(result.purged >= 1);
  const purged = await one('select status, base_values, proposed_values, evidence, payload_purged_at from rock.ai_change_proposal where id=$1', [dueId]);
  assert.equal(purged.status, 'rejected'); assert.ok(purged.payload_purged_at); assert.deepEqual([purged.base_values, purged.proposed_values, purged.evidence], [null, null, null]);
  const audit = await one("select actor_id, outcome, detail from rock.audit_event where action='ai_proposal.purged' and object_id=$1 order by id desc limit 1", [dueId]);
  assert.equal(audit.actor_id, USER.director); assert.equal(audit.detail.result, 'purged');
  assert.equal(result.db, DB); assert.equal(typeof result.executedAt, 'string'); assert.ok(!Number.isNaN(Date.parse(result.executedAt)));
  const again = await runProposalPurgeCli(['--tenant-id', TENANT, '--actor-id', USER.director], { ROCK_DB: DB });
  assert.deepEqual({ tenantId: again.tenantId, actorId: again.actorId, db: again.db, expired: again.expired, purged: again.purged }, { tenantId: TENANT, actorId: USER.director, db: DB, expired: 0, purged: 0 }); assert.equal(typeof again.executedAt, 'string');
  // pnpm forwards the separator itself when invoked as `pnpm --filter @rock/server proposals:purge -- --tenant-id ...`.
  const withSeparator = await runProposalPurgeCli(['--', '--tenant-id', TENANT, '--actor-id', USER.director], { ROCK_DB: DB });
  assert.deepEqual({ tenantId: withSeparator.tenantId, actorId: withSeparator.actorId, db: withSeparator.db, expired: withSeparator.expired, purged: withSeparator.purged }, { tenantId: TENANT, actorId: USER.director, db: DB, expired: 0, purged: 0 });
  // N4: DB name is mandatory (no default to rock_mvp); N8: disabled admins cannot run the purge CLI.
  await assert.rejects(() => runProposalPurgeCli(['--tenant-id', TENANT, '--actor-id', USER.director], {}), /ROCK_DB/);
  await assert.rejects(() => runProposalPurgeCli(['--tenant-id', TENANT, '--actor-id', USER.director], { ROCK_DB: '' }), /ROCK_DB/);
  await db.write((q) => q('update rock.app_user set active=false where id=$1', [USER.director]));
  try { await assert.rejects(() => runProposalPurgeCli(['--tenant-id', TENANT, '--actor-id', USER.director], { ROCK_DB: DB }), /管理者/); }
  finally { await db.write((q) => q('update rock.app_user set active=true where id=$1', [USER.director])); }
  const on = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'F6_CLI_RESTORED' }); assert.equal(on.status, 200);
});

test('rule v3 (D31/D25/N13): first date candidate stops the search, explicit due lines win, task titles keep non-independent dates, and normalization is shared', () => {
  const base = { id: 'deal-v3', version: 4, next_step: '現在の次の一手', next_step_due_date: null };
  const gen = (text: string, extra: Record<string, unknown> = {}) => generateRuleCandidates({ deal: base, text, today: '2026-12-24', canUpdateDeal: true, canCreateTask: true, ...extra });
  // Explicit due lines: standalone 期限: is recognized; compound 見積有効期限: remains ignored by existing tests above.
  const explicit = gen('期限: 2027-01-20');
  assert.equal(explicit.length, 1); assert.deepEqual(explicit[0].proposedValues, { next_step_due_date: '2027-01-20' }); assert.deepEqual(explicit[0].ruleIds, ['next_step_due_date_v3']);
  assert.equal(gen('期限: 2026-12-20、次回は2027-01-10').length, 0, 'first candidate past stops; later future is not used');
  assert.equal(gen('期限: 2027-02-30、予備は2027-03-05').length, 0, 'invalid first candidate stops');
  const noFallback = gen('期限: 未定\n次の一手: 1月20日に訪問');
  assert.equal(noFallback.length, 1); assert.deepEqual(noFallback[0].proposedValues, { next_step: '1月20日に訪問' }); assert.equal('next_step_due_date' in noFallback[0].proposedValues, false, 'explicit due line suppresses next-step fallback');
  for (const unconverted of ['令和9年1月20日', 'R9.1.20', '27/1/20', '26年1月20日', '昨年1月20日', '来年3月1日']) {
    const r = gen('期限: ' + unconverted);
    assert.equal(r.length, 0, unconverted + ' is date-like but is not converted');
  }
  assert.deepEqual(gen('期限: 来週火曜、遅くとも2027-01-20')[0].proposedValues, { next_step_due_date: '2027-01-20' });
  assert.deepEqual(gen('期限: 2027-01-20(水)')[0].proposedValues, { next_step_due_date: '2027-01-20' });
  assert.equal(gen('次の一手期限: 2027-01-15（延長時は2027-02-28）', { deal: { ...base, next_step_due_date: '2027-01-15' } }).length, 0, 'first candidate equal to current due stops');
  assert.equal(gen('期限: 未定\n期限: 2027-01-20').length, 0, 'only the first explicit due line is considered');
  assert.equal(gen('期限: 2027-01-20\n見積有効期限: 2027-02-20').length, 1, 'a later explicit line after the first is ignored');

  // Tasks: independent date only; labels included; dates followed by の or followed by particles stay in the title and are not adopted.
  const t1 = gen('タスク: 2027-01-20(水)までに見積送付', { canUpdateDeal: false });
  assert.deepEqual(t1[0].proposedValues, { title: '2027-01-20(水)までに見積送付', kind: 'todo', priority: 'normal', due_date: '2027-01-20' });
  assert.deepEqual(t1[0].ruleIds, ['task_line_v3']);
  const t2 = gen('タスク: 2027-01-20の会議資料を作成', { canUpdateDeal: false });
  assert.deepEqual(t2[0].proposedValues, { title: '2027-01-20の会議資料を作成', kind: 'todo', priority: 'normal' });
  assert.equal('due_date' in t2[0].proposedValues, false);
  const t3 = gen('タスク: 見積送付 期限:2027-01-20', { canUpdateDeal: false });
  assert.deepEqual(t3[0].proposedValues, { title: '見積送付', kind: 'todo', priority: 'normal', due_date: '2027-01-20' });
  const t4 = gen('タスク: 2027-01-15までに見積書を送る', { canUpdateDeal: false });
  assert.deepEqual(t4[0].proposedValues, { title: '2027-01-15までに見積書を送る', kind: 'todo', priority: 'normal', due_date: '2027-01-15' });
  const t5 = gen('タスク: 明日の会議資料を準備', { canUpdateDeal: false });
  assert.deepEqual(t5[0].proposedValues, { title: '明日の会議資料を準備', kind: 'todo', priority: 'normal' });
  assert.equal('due_date' in t5[0].proposedValues, false);
  const t6 = gen('タスク: 2026年1月5日の議事録を1月5日までに送る', { canUpdateDeal: false });
  assert.deepEqual(t6[0].proposedValues, { title: '2026年1月5日の議事録を1月5日までに送る', kind: 'todo', priority: 'normal' });
  assert.equal('due_date' in t6[0].proposedValues, false);
  const tSpaced = gen('タスク [電話]: 電話で確認する', { canUpdateDeal: false });
  assert.deepEqual(tSpaced[0].proposedValues, { title: '電話で確認する', kind: 'call', priority: 'normal' });
  const tProto = gen('タスク[constructor]: 安全確認', { canUpdateDeal: false });
  assert.deepEqual(tProto[0].proposedValues, { title: '安全確認', kind: 'todo', priority: 'normal' });
  const tPriority = gen('タスク[電話]: 優先度:高 見積書を送る', { canUpdateDeal: false });
  assert.deepEqual(tPriority[0].proposedValues, { title: '見積書を送る', kind: 'call', priority: 'high' });

  // N13: next-generation is not a next-step line; normal next: still works; >500 characters is skipped without truncation.
  assert.equal(gen('Next-generation: 2027-01-20').length, 0);
  assert.deepEqual(gen('next: フォローする')[0].proposedValues, { next_step: 'フォローする' });
  assert.equal(gen('次回: ' + 'あ'.repeat(501)).length, 0);
  assert.equal(gen('次回: ' + 'あ'.repeat(500))[0].proposedValues.next_step, 'あ'.repeat(500));

  // D25/D31 normalization and saved-open pending next step.
  const fullwidthCurrent = generateRuleCandidates({ deal: { ...base, next_step: '見積書（案）送付' }, text: 'タスク[電話]: 見積書(案)送付', today: '2026-12-24', canUpdateDeal: false, canCreateTask: true });
  assert.equal(fullwidthCurrent.length, 0, 'NFKC normalization makes fullwidth/halfwidth titles equal');
  const pendingOnly = gen('タスク[電話]: 保存済みの次の一手', { pendingNextSteps: ['保存済みの次の一手'] });
  assert.equal(pendingOnly.length, 0, 'saved open next-step proposal blocks duplicate task when no new next step is created');
  const pendingSpacing = gen('タスク[電話]: 保存済みの　次の一手', { canUpdateDeal: false, pendingNextSteps: ['保存済みの 次の一手'] });
  assert.equal(pendingSpacing.length, 0, 'NFKC and whitespace collapse apply to pending next steps');
});

test('rule v3 supplement (D39/R1-R5/R11-R12): separated years, relative-day names, unconverted forms, specific due precedence and hyphen boundaries', () => {
  const base = { id: 'deal-v3-supplement', version: 1, next_step: '現在の次の一手', next_step_due_date: null };
  const gen = (text: string, extra: Record<string, unknown> = {}) => generateRuleCandidates({ deal: base, text, today: '2026-12-25', canUpdateDeal: true, canCreateTask: true, ...extra });
  // R1/D39: a year expression separated from month/day stops as unconverted instead of becoming next year's date.
  for (const text of [
    '期限: 2026年(令和8年)3月1日', '期限: 令和8年(2026年)3月1日', '期限: 2026年の1月20日',
    '期限: 来年の12月28日', '期限: 昨年の12月28日', '期限: 来年度の12月28日', '期限: 本年の1月20日',
  ]) assert.equal(gen(text).length, 0, text + ' must not produce a due date');
  // D39: specific labels win over generic 期限:. Generic 期限: is considered only without a specific label line and without a task line.
  assert.deepEqual(gen('期限: 2027-03-31（契約）\n次の一手期限: 2027-01-15')[0].proposedValues, { next_step_due_date: '2027-01-15' });
  assert.deepEqual(gen('期限: 未定\n次の一手期限: 2027-01-15')[0].proposedValues, { next_step_due_date: '2027-01-15' });
  assert.equal(gen('次の一手期限: 未定\n期限: 2027-01-15').length, 0, 'a specific line with no adoptable date stops');
  assert.deepEqual(gen('次の一手期限: 2027-01-15\n期限: 2027-03-31（契約）')[0].proposedValues, { next_step_due_date: '2027-01-15' });
  assert.deepEqual(gen('見積書を送付する\n期限: 2027-01-20')[0].proposedValues, { next_step_due_date: '2027-01-20' });
  const taskWithGeneric = gen('タスク[電話]: 見積の確認\n期限: 2027-01-20');
  assert.equal(taskWithGeneric.length, 1); assert.equal(taskWithGeneric[0].effectKind, 'task.create'); assert.equal('due_date' in taskWithGeneric[0].proposedValues, false);
  const bothLabels = gen('タスク[電話]: 見積の確認\n次の一手期限: 2027-01-15\n期限: 2027-03-31（契約）');
  assert.equal(bothLabels.length, 2); assert.deepEqual(bothLabels[0].proposedValues, { next_step_due_date: '2027-01-15' });
  // R3: relative day words inside personal names are not dates.
  const nameTask = gen('タスク: 明日香さんに連絡', { canUpdateDeal: false })[0];
  assert.deepEqual(nameTask.proposedValues, { title: '明日香さんに連絡', kind: 'todo', priority: 'normal' });
  assert.equal('due_date' in nameTask.proposedValues, false);
  assert.equal('due_date' in gen('タスク: 今日子さんに連絡', { canUpdateDeal: false })[0].proposedValues, false);
  const todayTask = gen('タスク: 今日中に連絡', { canUpdateDeal: false })[0];
  assert.equal(todayTask.proposedValues.due_date, '2026-12-25'); assert.equal(todayTask.proposedValues.title, '今日中に連絡');
  // R4: unconverted month/day forms still stop later date candidates.
  assert.equal(gen('期限: 1/20、延長時は2027-02-28').length, 0);
  assert.equal(gen('期限: 1月20、延長時は2027-02-28').length, 0);
  // R5: a next-step line over 500 characters is not a due-date source either.
  assert.equal(gen('次回: 2027-01-20' + 'あ'.repeat(500)).length, 0);
  // R11: hyphen delimiters require whitespace on both sides.
  assert.equal(gen('TODO-リスト').length, 0); assert.equal(gen('task-force: 何か').length, 0);
  assert.deepEqual(gen('TODO - 電話する')[0].proposedValues, { next_step: '電話する' });
  assert.deepEqual(gen('タスク - 確認する', { canUpdateDeal: false })[0].proposedValues, { title: '確認する', kind: 'todo', priority: 'normal' });
  // R12: weekday variants are part of the date token; compound labels are not task due dates; next-step equality is normalized.
  const weekdayRemoved = gen('タスク: 確認 2027-01-20(水・祝)', { canUpdateDeal: false })[0];
  assert.deepEqual(weekdayRemoved.proposedValues, { title: '確認', kind: 'todo', priority: 'normal', due_date: '2027-01-20' });
  const weekdayKept = gen('タスク: 2027-01-20(水曜日)の会議', { canUpdateDeal: false })[0];
  assert.deepEqual(weekdayKept.proposedValues, { title: '2027-01-20(水曜日)の会議', kind: 'todo', priority: 'normal' });
  const compoundTask = gen('タスク: 見積有効期限:2027-01-20', { canUpdateDeal: false })[0];
  assert.deepEqual(compoundTask.proposedValues, { title: '見積有効期限:2027-01-20', kind: 'todo', priority: 'normal' });
  const normalizedNext = generateRuleCandidates({ deal: { ...base, next_step: '既存　案' }, text: '次回: 既存 案', today: '2026-12-25', canUpdateDeal: true, canCreateTask: false });
  assert.equal(normalizedNext.length, 0, 'NFKC and whitespace collapse make the same next step a no-op');
});

test('F7/D5/N10: human revisions need explicit confirmation, replacement audits fields, saved-open/NFKC tasks dedupe, and generated audit targets the deal', async () => {
  process.env[FLAG] = 'true';
  const on = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP2_F7_TEST' }); assert.equal(on.status, 200);
  const due1 = addDays(await today(), 8);
  const deal = await createDeal(USER.aoki, 'F7人間修正版保護検証', { nextStep: '初回', nextStepDueDate: null });
  const textA = '次回: 案A\n次の一手期限: ' + due1;
  const g1 = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: textA }); assert.equal(g1.status, 201, g1.text);
  const p1 = g1.body.result.created[0];
  const generatedAudit = await one("select object_type, object_id from rock.audit_event where action='ai_proposal.generated' and object_id=$1 order by id desc limit 1", [deal.id]);
  assert.deepEqual(generatedAudit, { object_type: 'deal', object_id: deal.id }, 'N10 generated audit targets the deal');

  const r1 = await call(USER.aoki, 'POST', '/proposals/' + p1.id + '/revision', { proposedValues: { next_step: '人間が修正した案A', next_step_due_date: due1 } });
  assert.equal(r1.status, 201, r1.text); const child1 = r1.body.proposal;
  const countProposals = async () => (await one('select count(*)::int as n from rock.ai_change_proposal where target_id=$1', [deal.id])).n;
  const generatedCount = async () => (await one("select count(*)::int as n from rock.audit_event where action='ai_proposal.generated' and actor_id=$1 and object_id=$2", [USER.aoki, deal.id])).n;
  const proposalCountBefore = await countProposals(); const generatedBefore = await generatedCount();
  const blocked = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: textA });
  assert.equal(blocked.status, 409, blocked.text); assert.equal(blocked.body.code, 'HUMAN_REVISION_EXISTS');
  assert.deepEqual(Object.keys(blocked.body).sort(), ['code', 'error', 'errorId']);
  const blockedConflicts = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals/conflicts', { text: textA });
  assert.equal(blockedConflicts.status, 200, blockedConflicts.text);
  assert.deepEqual(blockedConflicts.body, { conflictingRevisionIds: [child1.id] });
  assert.equal(await countProposals(), proposalCountBefore, 'conflict changes no proposal row');
  assert.equal(await generatedCount(), generatedBefore, 'conflict consumes no daily generation count');
  assert.equal((await get(USER.aoki, '/proposals/' + child1.id)).status, 'open');
  for (const bad of [{ replaceRevisionIds: ['not-a-uuid'] }, { replaceRevisionIds: [child1.id, child1.id] }, { replaceRevisionIds: 'x' }]) {
    assert.equal((await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: textA, ...bad })).status, 422);
  }

  // A newer human revision replaces child1; confirming the previously viewed child1 id must conflict again.
  const r2 = await call(USER.aoki, 'POST', '/proposals/' + child1.id + '/revision', { proposedValues: { next_step: '人間が修正した案A2', next_step_due_date: due1 } });
  assert.equal(r2.status, 201, r2.text); const child2 = r2.body.proposal;
  const stale = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: textA, replaceRevisionIds: [child1.id] });
  assert.equal(stale.status, 409, stale.text); assert.equal(stale.body.code, 'HUMAN_REVISION_EXISTS');
  assert.deepEqual(Object.keys(stale.body).sort(), ['code', 'error', 'errorId']);
  assert.equal((await get(USER.aoki, '/proposals/' + child2.id)).status, 'open');

  const confirmed = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: textA, replaceRevisionIds: [child2.id] });
  assert.equal(confirmed.status, 201, confirmed.text);
  assert.equal(confirmed.body.result.created.length, 1); assert.equal(confirmed.body.result.replaced.length, 1);
  assert.equal(confirmed.body.result.replaced[0].id, child2.id); assert.equal(confirmed.body.result.replaced[0].decisionReasonCode, 'REGENERATED');
  assert.equal(confirmed.body.result.created[0].proposedValues.next_step, '案A', 'confirmed regeneration restores the rule proposal');
  const child2row = await one('select status, decision_reason_code from rock.ai_change_proposal where id=$1', [child2.id]);
  assert.deepEqual(child2row, { status: 'rejected', decision_reason_code: 'REGENERATED' });
  const replAudit = await one("select detail from rock.audit_event where action='ai_proposal.rejected' and object_id=$1 order by id desc limit 1", [child2.id]);
  assert.equal(replAudit.detail.decisionReasonCode, 'REGENERATED'); assert.deepEqual(replAudit.detail.humanEditedFields, ['next_step']);
  assert.equal(JSON.stringify(replAudit.detail).includes('人間が修正した案A2'), false);
  assert.equal(await generatedCount(), generatedBefore + 1, 'the confirmed rule generation consumes exactly one daily operation');

  // D5: a saved open next-step proposal blocks a task with the same normalized title when no new next step is created.
  const dp = await createDeal(USER.aoki, 'D5保存済み提案重複検証');
  const savedNext = await call(USER.aoki, 'POST', '/deals/' + dp.id + '/proposals', { text: '次回: 保存済みの次の一手' }); assert.equal(savedNext.status, 201, savedNext.text);
  const taskOnly = await call(USER.aoki, 'POST', '/deals/' + dp.id + '/proposals', { text: 'タスク[電話]: 保存済みの次の一手' });
  assert.equal(taskOnly.status, 201, taskOnly.text); assert.equal(taskOnly.body.result.created.length, 0);
  // D5/N5: existing task comparison uses NFKC + whitespace normalization, not exact SQL equality.
  const dn = await createDeal(USER.aoki, 'D5正規化重複検証');
  await db.write((q) => q('insert into rock.task (tenant_id, title, assignee_id, created_by, deal_id) values ($1,$2,$3,$3,$4)', [TENANT, '見積書（案）送付', USER.aoki, dn.id]));
  const normalizedDup = await call(USER.aoki, 'POST', '/deals/' + dn.id + '/proposals', { text: 'タスク[電話]: 見積書(案)送付' });
  assert.equal(normalizedDup.status, 201, normalizedDup.text); assert.equal(normalizedDup.body.result.created.length, 0);

  // R7/R14: both effect kinds conflict independently; the 409 details list only missing IDs; uppercase UUIDs are normalized.
  const dm = await createDeal(USER.aoki, 'F7複数種別・UUID正規化検証');
  const textM = '次回: F7両種別の次の一手\nタスク[電話]: F7両種別のタスク';
  const gm = await call(USER.aoki, 'POST', '/deals/' + dm.id + '/proposals', { text: textM }); assert.equal(gm.status, 201, gm.text);
  const pmDeal = gm.body.result.created.find((p: any) => p.effectKind === 'deal.update'); const pmTask = gm.body.result.created.find((p: any) => p.effectKind === 'task.create');
  assert.ok(pmDeal && pmTask);
  const rmDeal = await call(USER.aoki, 'POST', '/proposals/' + pmDeal.id + '/revision', { proposedValues: { next_step: '人間修正した両種別の次の一手' } }); assert.equal(rmDeal.status, 201, rmDeal.text); const childDeal = rmDeal.body.proposal;
  const rmTask = await call(USER.aoki, 'POST', '/proposals/' + pmTask.id + '/revision', { proposedValues: { title: '人間修正した両種別のタスク', kind: pmTask.proposedValues.kind, priority: pmTask.proposedValues.priority } }); assert.equal(rmTask.status, 201, rmTask.text); const childTask = rmTask.body.proposal;
  const conflictBoth = await call(USER.aoki, 'POST', '/deals/' + dm.id + '/proposals', { text: textM }); assert.equal(conflictBoth.status, 409, conflictBoth.text);
  assert.deepEqual(Object.keys(conflictBoth.body).sort(), ['code', 'error', 'errorId']);
  const conflictBothList = await call(USER.aoki, 'POST', '/deals/' + dm.id + '/proposals/conflicts', { text: textM });
  assert.equal(conflictBothList.status, 200, conflictBothList.text);
  assert.deepEqual([...conflictBothList.body.conflictingRevisionIds].sort(), [childDeal.id, childTask.id].sort());
  const partial = await call(USER.aoki, 'POST', '/deals/' + dm.id + '/proposals', { text: textM, replaceRevisionIds: [childDeal.id] });
  assert.equal(partial.status, 409, partial.text); assert.deepEqual(Object.keys(partial.body).sort(), ['code', 'error', 'errorId']);
  const partialConflicts = await call(USER.aoki, 'POST', '/deals/' + dm.id + '/proposals/conflicts', { text: textM, replaceRevisionIds: [childDeal.id] });
  assert.equal(partialConflicts.status, 200, partialConflicts.text);
  assert.deepEqual(partialConflicts.body, { conflictingRevisionIds: [childTask.id] });
  const taskOnlyConflicts = await call(USER.aoki, 'POST', '/deals/' + dm.id + '/proposals/conflicts', { text: 'タスク[電話]: F7別のタスク' });
  assert.equal(taskOnlyConflicts.status, 200, taskOnlyConflicts.text);
  assert.deepEqual(taskOnlyConflicts.body, { conflictingRevisionIds: [childTask.id] }, 'only the conflicting effect kind is returned');
  assert.equal((await get(USER.aoki, '/proposals/' + childDeal.id)).status, 'open');
  const both = await call(USER.aoki, 'POST', '/deals/' + dm.id + '/proposals', { text: textM, replaceRevisionIds: [childDeal.id.toUpperCase(), childTask.id] });
  assert.equal(both.status, 201, both.text); assert.equal(both.body.result.created.length, 2); assert.equal(both.body.result.replaced.length, 2);
  const taskReplAudit = await one("select detail from rock.audit_event where action='ai_proposal.rejected' and object_id=$1 order by id desc limit 1", [childTask.id]);
  assert.deepEqual(taskReplAudit.detail.humanEditedFields, ['title']);
});

test('N11: generation and revision require a valid synthetic-only declaration on every request; reads, reject and purge continue', async () => {
  process.env[FLAG] = 'true';
  const on = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'N11_TEST' }); assert.equal(on.status, 200);
  const deal = await createDeal(USER.aoki, 'N11合成データ宣言検証');
  const good = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: '次回: 宣言有効時の提案' }); assert.equal(good.status, 201, good.text);
  const open = good.body.result.created[0];
  try {
    const patches: Array<[string, Record<string, string | undefined>]> = [
      ['unset mode', { ROCK_DATA_MODE: undefined }],
      ['real mode', { ROCK_DATA_MODE: 'real' }],
      ['missing approver', { ROCK_SYNTHETIC_ONLY_APPROVER: undefined }],
      ['expired declaration', { ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z' }],
    ];
    for (const [label, patch] of patches) {
      enableSyntheticTestPolicy();
      for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      const deniedGen = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: '次回: 宣言なし生成 SECRET-BODY-MARKER' });
      assert.equal(deniedGen.status, 403, label + ' ' + deniedGen.text); assert.equal(deniedGen.body.code, 'SYNTHETIC_ONLY_REQUIRED');
      const deniedRev = await call(USER.aoki, 'POST', '/proposals/' + open.id + '/revision', { proposedValues: { next_step: '宣言なし修正 SECRET-BODY-MARKER' } });
      assert.equal(deniedRev.status, 403, label + ' ' + deniedRev.text); assert.equal(deniedRev.body.code, 'SYNTHETIC_ONLY_REQUIRED');
      const list = await call(USER.aoki, 'GET', '/deals/' + deal.id + '/proposals'); assert.equal(list.status, 200, label + ' reads continue');
      const av = await call(USER.aoki, 'GET', '/proposals/availability'); assert.equal(av.status, 200); assert.equal(av.body.syntheticDeclarationValid, false, label + ' is reflected in availability (R8)');
    }
    const deniedAudits = await rows("select detail from rock.audit_event where action='ai_proposal.generate' and outcome='denied' and detail->>'reason'='SYNTHETIC_ONLY_REQUIRED'");
    assert.ok(deniedAudits.length >= patches.length);
    for (const a of deniedAudits) { assert.deepEqual(a.detail, { reason: 'SYNTHETIC_ONLY_REQUIRED' }); assert.equal(JSON.stringify(a.detail).includes('SECRET-BODY-MARKER'), false); }
    const revAudit = await one("select detail from rock.audit_event where action='ai_proposal.revise' and outcome='denied' and detail->>'reason'='SYNTHETIC_ONLY_REQUIRED' order by id desc limit 1");
    assert.deepEqual(revAudit.detail, { reason: 'SYNTHETIC_ONLY_REQUIRED' });
    // Reject works while the declaration is invalid, and an admin purge also continues.
    const rej = await call(USER.aoki, 'POST', '/proposals/' + open.id + '/reject', {}); assert.equal(rej.status, 200, rej.text); assert.equal(rej.body.proposal.status, 'rejected');
    const purge = await call(USER.director, 'POST', '/proposals/purge', { confirm: true }); assert.equal(purge.status, 200, purge.text);

    enableSyntheticTestPolicy();
    const avRestored = await call(USER.aoki, 'GET', '/proposals/availability'); assert.equal(avRestored.status, 200); assert.equal(avRestored.body.syntheticDeclarationValid, true);
    const after = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', { text: '次回: 宣言回復後の提案' }); assert.equal(after.status, 201, after.text);
    assert.equal(after.body.result.created.length, 1);
  } finally {
    enableSyntheticTestPolicy();
  }
});
test('WP3 D33/D36/D42/D28: normal vs incident stops, no downgrade, separate-admin incident resume with validated one-time PO reference and 404-before-409 revision lock order', async () => {
  process.env[FLAG] = 'true';
  const adminRole = (await one('select role_id from rock.app_user where id=$1', [USER.director])).role_id;
  const admin2 = randomUUID();
  await db.write((q) => q("insert into rock.app_user (id, tenant_id, role_id, name, sort, email) values ($1,$2,$3,'第二管理者',99,'second-admin-wp3@rock.example')", [admin2, TENANT, adminRole]));
  const setup = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_SETUP' }); assert.equal(setup.status, 200, setup.text);
  assert.equal(setup.body.enabled, true);

  // Normal stop requires a reason code.
  const noReason = await call(USER.director, 'PUT', '/proposal-control', { enabled: false }); assert.equal(noReason.status, 422, noReason.text); assert.equal(noReason.body.code, 'INVALID_VALUE');
  assert.equal((await get(USER.director, '/proposal-control')).enabled, true);
  const normalStop = await call(USER.director, 'PUT', '/proposal-control', { enabled: false, reasonCode: 'WP3_NORMAL_STOP' }); assert.equal(normalStop.status, 200, normalStop.text);
  assert.equal(normalStop.body.enabled, false); assert.equal(normalStop.body.stopKind, 'normal'); assert.equal(normalStop.body.stoppedBy, USER.director); assert.ok(normalStop.body.stoppedAt);
  const stopAudit = await one("select detail from rock.audit_event where action='ai_proposal.control_disabled' order by id desc limit 1");
  assert.deepEqual(stopAudit.detail, { reasonCode: 'WP3_NORMAL_STOP', stopKind: 'normal' });

  // Normal -> incident is allowed; incident -> normal is forbidden (explicit and via omitted stopKind), and state is unchanged.
  const incidentStop = await call(USER.director, 'PUT', '/proposal-control', { enabled: false, stopKind: 'incident', reasonCode: 'WP3_INCIDENT_STOP' }); assert.equal(incidentStop.status, 200, incidentStop.text);
  assert.equal(incidentStop.body.stopKind, 'incident'); assert.equal(incidentStop.body.stoppedBy, USER.director);
  const incidentAudit = await one("select detail from rock.audit_event where action='ai_proposal.control_disabled' order by id desc limit 1");
  assert.equal(incidentAudit.detail.stopKind, 'incident'); assert.equal(incidentAudit.detail.reasonCode, 'WP3_INCIDENT_STOP');
  for (const body of [
    { enabled: false, stopKind: 'normal', reasonCode: 'WP3_DOWNGRADE' },
    { enabled: false, reasonCode: 'WP3_DOWNGRADE' },
  ]) {
    const d = await call(USER.director, 'PUT', '/proposal-control', body); assert.equal(d.status, 409, d.text); assert.equal(d.body.code, 'INCIDENT_DOWNGRADE_NOT_ALLOWED');
  }
  const stillIncident = await get(USER.director, '/proposal-control');
  assert.equal(stillIncident.enabled, false); assert.equal(stillIncident.stopKind, 'incident'); assert.equal(stillIncident.stoppedBy, USER.director);
  // Repeating an incident stop by the same admin is idempotent and keeps the original stopper.
  const repeatIncident = await call(USER.director, 'PUT', '/proposal-control', { enabled: false, stopKind: 'incident', reasonCode: 'WP3_INCIDENT_STOP_AGAIN' }); assert.equal(repeatIncident.status, 200, repeatIncident.text);
  assert.equal(repeatIncident.body.stopKind, 'incident'); assert.equal(repeatIncident.body.stoppedBy, USER.director);

  const jst = (await one("select (clock_timestamp() at time zone 'Asia/Tokyo')::date::text as d")).d as string;
  const ref1 = 'PO-INC-' + jst.replaceAll('-', '') + '-01';
  // The admin who stopped the proposal cannot resume it (separate designated admin, D36/D42).
  const sameAdmin = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_RESUME_SAME', incidentRef: ref1, ledgerAcknowledged: true });
  assert.equal(sameAdmin.status, 403, sameAdmin.text); assert.equal(sameAdmin.body.code, 'INCIDENT_RESUME_DIFFERENT_ADMIN_REQUIRED');
  // Another admin still needs the ledger acknowledgement, a reference, and a valid non-future real JST date with NN 01..99.
  const noAck = await call(admin2, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_RESUME', incidentRef: ref1 }); assert.equal(noAck.status, 422, noAck.text); assert.equal(noAck.body.code, 'LEDGER_ACKNOWLEDGEMENT_REQUIRED');
  const noRef = await call(admin2, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_RESUME', ledgerAcknowledged: true }); assert.equal(noRef.status, 422, noRef.text); assert.equal(noRef.body.code, 'INCIDENT_APPROVAL_REQUIRED');
  for (const badRef of ['PO-INC-20261301-01', 'PO-INC-20261225-00', 'PO-INC-20991231-01', 'PO-INC-20261225-1', 'INC-20261225-01', 'PO-INC-' + jst.replaceAll('-', '') + '-01 ']) {
    const bad = await call(admin2, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_RESUME', incidentRef: badRef, ledgerAcknowledged: true });
    assert.equal(bad.status, 422, badRef + ' ' + bad.text); assert.equal(bad.body.code, 'INVALID_APPROVAL_REF');
  }
  assert.equal((await get(USER.director, '/proposal-control')).stopKind, 'incident');
  assert.equal((await rows('select incident_ref from rock.ai_proposal_incident_ref where tenant_id=$1', [TENANT])).length, 0);

  const resumed = await call(admin2, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_INCIDENT_RESUMED', incidentRef: ref1, ledgerAcknowledged: true });
  assert.equal(resumed.status, 200, resumed.text);
  assert.equal(resumed.body.enabled, true); assert.equal(resumed.body.stopKind, null); assert.equal(resumed.body.incidentRef, ref1); assert.equal(resumed.body.stoppedBy, USER.director);
  const resumeAudit = await one("select actor_id, detail from rock.audit_event where action='ai_proposal.control_enabled' order by id desc limit 1");
  assert.equal(resumeAudit.actor_id, admin2); assert.deepEqual(resumeAudit.detail, { reasonCode: 'WP3_INCIDENT_RESUMED', incidentRef: ref1 });
  const ledger = await one('select used_by, used_at from rock.ai_proposal_incident_ref where tenant_id=$1 and incident_ref=$2', [TENANT, ref1]);
  assert.ok(ledger); assert.equal(ledger.used_by, admin2); assert.ok(ledger.used_at);

  // A new incident needs a fresh reference; reusing ref1 is rejected atomically and leaves the incident stop in place.
  const incident2 = await call(USER.director, 'PUT', '/proposal-control', { enabled: false, stopKind: 'incident', reasonCode: 'WP3_INCIDENT_TWO' }); assert.equal(incident2.status, 200, incident2.text);
  assert.equal(incident2.body.incidentRef, null);
  const reuse = await call(admin2, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_REUSE', incidentRef: ref1, ledgerAcknowledged: true });
  assert.equal(reuse.status, 409, reuse.text); assert.equal(reuse.body.code, 'INCIDENT_REF_ALREADY_USED');
  const stillStopped = await get(USER.director, '/proposal-control'); assert.equal(stillStopped.enabled, false); assert.equal(stillStopped.stopKind, 'incident');
  const ref2 = 'PO-INC-' + jst.replaceAll('-', '') + '-02';
  const resumed2 = await call(admin2, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_INCIDENT_TWO_RESUMED', incidentRef: ref2, ledgerAcknowledged: true }); assert.equal(resumed2.status, 200, resumed2.text);
  assert.equal(resumed2.body.incidentRef, ref2); assert.equal(resumed2.body.enabled, true);

  // Normal stop/resume remains available without an approval reference after an incident has been closed.
  const normal2 = await call(USER.director, 'PUT', '/proposal-control', { enabled: false, reasonCode: 'WP3_NORMAL_AFTER_INCIDENT' }); assert.equal(normal2.status, 200, normal2.text);
  assert.equal(normal2.body.stopKind, 'normal');
  // WP3 lock/404 order: an invisible proposal is 404 even while the tenant is stopped; only a visible proposal gets the stop 409.
  const invisibleRevision = await call(USER.aoki, 'POST', '/proposals/' + randomUUID() + '/revision', { proposedValues: { next_step: '停止中見えない修正' } });
  assert.equal(invisibleRevision.status, 404, invisibleRevision.text); assert.equal(invisibleRevision.body.code, 'NOT_FOUND');
  const visibleResume = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'WP3_FINAL_RESUME' }); assert.equal(visibleResume.status, 200, visibleResume.text);
});

test('PR #22 P2-1: read-shared deal creator can reject own proposal, while apply still requires write access', async () => {
  process.env[FLAG] = 'true';
  const ctlOn = await call(USER.director, 'PUT', '/proposal-control', { enabled: true, reasonCode: 'PR22_READ_SHARE_TEST' });
  assert.equal(ctlOn.status, 200, ctlOn.text);

  const deal = await createDeal(USER.aoki, 'read共有提案却下検証', { nextStep: '初回', nextStepDueDate: null });
  const share = await call(USER.east, 'POST', `/deals/${deal.id}/team`, {
    userId: USER.koyanagi,
    role: 'support',
    accessLevel: 'read',
  });
  assert.equal(share.status, 201, share.text);

  const due = addDays(await today(), 7);
  const g1 = await call(USER.koyanagi, 'POST', `/deals/${deal.id}/proposals`, { text: `次回: 共有先提案A\n次の一手期限: ${due}` });
  assert.equal(g1.status, 201, g1.text);
  const prop1 = g1.body.result.created[0];
  assert.ok(prop1);
  assert.equal((await get(USER.koyanagi, `/proposals/${prop1.id}`)).status, 'open');

  // Rejection only updates the caller's proposal and must succeed on a read-shared deal.
  const rejected = await call(USER.koyanagi, 'POST', `/proposals/${prop1.id}/reject`, {});
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(rejected.body.proposal.status, 'rejected');

  // Apply mutates the business record and must remain denied (404) without write access.
  const g2 = await call(USER.koyanagi, 'POST', `/deals/${deal.id}/proposals`, { text: `次回: 共有先提案B\n次の一手期限: ${due}` });
  assert.equal(g2.status, 201, g2.text);
  const prop2 = g2.body.result.created[0];
  assert.ok(prop2);

  await assert.rejects(
    () => applyProposal(db, { tenantId: TENANT, userId: USER.koyanagi, isAdmin: false, roleName: '営業' }, prop2.id, { idempotencyKey: 'read-share-apply-deny-1' }),
    (e: any) => e?.status === 404,
  );
  assert.equal((await get(USER.koyanagi, `/proposals/${prop2.id}`)).status, 'open');
});
