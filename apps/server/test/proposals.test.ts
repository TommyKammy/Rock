import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { p03ProposalsEnabled } from '../src/features.ts';
import { generateRuleCandidates, validateProposalValues } from '../src/proposal-rules.ts';

const DB = 'rock_mvp_test_proposals_api';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
const FLAG = 'ROCK_P0_3_PROPOSALS_ENABLED';
before(async () => { delete process.env[FLAG]; await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { delete process.env[FLAG]; await db.close(); });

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
  };
  await db.write((q) => q(
    `insert into rock.ai_change_proposal
      (id, tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, derived_from_id, human_edited_fields, status, decision_reason_code, expires_at, payload_purged_at, retention_until, created_by, created_at, updated_at)
     values ($1,$2,'deal',$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::text[],$10::jsonb,'rule',$11,$12::text[],$13,$14,$15,$16,$17,$18,$19,$20)`,
    [id, v.tenant_id, v.target_id, v.effect_kind, v.base_version, v.base_values === null ? null : JSON.stringify(v.base_values), v.proposed_values === null ? null : JSON.stringify(v.proposed_values), v.evidence === null ? null : JSON.stringify(v.evidence), v.field_names, JSON.stringify(v.generator), v.derived_from_id, v.human_edited_fields, v.status, v.decision_reason_code, v.expires_at, v.payload_purged_at, v.retention_until, v.created_by, v.created_at, v.updated_at],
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
  assert.deepEqual(await get(USER.aoki, '/proposals/availability'), { available: false, tenantEnabled: false, stage: 'preview-only', maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
  process.env[FLAG] = 'true';
  const avail = await get(USER.aoki, '/proposals/availability');
  assert.deepEqual(avail, { available: true, tenantEnabled: false, stage: 'preview-only', maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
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
  const text = `ヒアリング実施。提案書を提出予定。金額は1,500万円へ変更。受注見込み。完了予定日: ${close}\n次回: 見積書を送付する\n次の一手期限: ${due}\nタスク: 電話で見積条件を確認する ${taskDue} 至急\n失注理由: 予算不足`;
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
  assert.deepEqual(taskProp.proposedValues, { title: '電話で見積条件を確認する ' + taskDue + ' 至急', kind: 'call', priority: 'high', due_date: taskDue });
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
  const allowedKeys = new Set(['effectKind', 'fields', 'originKind', 'result', 'decisionReasonCode', 'derivedFromId', 'humanEditedFields', 'reasonCode', 'reason']);
  const allowedActions = new Set(['ai_proposal.generated', 'ai_proposal.created', 'ai_proposal.rejected', 'ai_proposal.expired', 'ai_proposal.revised', 'ai_proposal.superseded', 'ai_proposal.purged', 'ai_proposal.control_enabled', 'ai_proposal.control_disabled', 'ai_proposal.control_view', 'ai_proposal.control_update', 'ai_proposal.purge']);
  for (const a of audits) {
    assert.ok(allowedActions.has(a.action), a.action);
    for (const k of Object.keys(a.detail)) assert.ok(allowedKeys.has(k), 'unexpected audit detail key ' + k + ' for ' + a.action);
  }
  const auditText = JSON.stringify(audits);
  for (const forbidden of ['1,500万円', '見積書を送付する', '電話で見積条件を確認する', '初回ヒアリング', '次回:', 'ユーザー入力']) assert.equal(auditText.includes(forbidden), false, 'audit has no values/pasted text: ' + forbidden);
  assert.ok(audits.some((a: any) => a.action === 'ai_proposal.created' && a.detail.fields.includes('next_step')));
  // Listing and detail are creator-only; no apply route exists in stage 1.
  const listed = await get(USER.aoki, '/deals/' + deal.id + '/proposals');
  assert.equal(listed.proposals.length, 2); assert.deepEqual(listed.proposals.map((p: any) => p.id).sort(), res.body.openProposals.map((p: any) => p.id).sort());
  const got = await get(USER.aoki, '/proposals/' + dealProp.id); assert.equal(got.id, dealProp.id); assert.equal(got.proposedValues.next_step, '見積書を送付する');
  assert.equal((await call(USER.east, 'GET', '/proposals/' + dealProp.id)).status, 404, 'manager cannot read another creator proposal');
  assert.deepEqual((await get(USER.east, '/deals/' + deal.id + '/proposals')).proposals, [], 'creator-only list');
  assert.equal((await call(USER.koyanagi, 'GET', '/deals/' + deal.id + '/proposals')).status, 404, 'invisible deal is 404');
  assert.equal((await call(USER.director, 'GET', '/proposals/' + dealProp.id)).status, 404, 'admin does not bypass creator-only access');
  assert.equal((await call(USER.aoki, 'POST', '/proposals/' + dealProp.id + '/apply', {})).status, 404, 'stage 1 has no apply endpoint');
  for (const [body, expected] of [[{ text: '' }, 422], [{ text: 'x'.repeat(5001) }, 422], [{ text: 123 }, 422], [{ text: '次回: x', extra: 1 }, 422]] as const) {
    assert.equal((await call(USER.aoki, 'POST', '/deals/' + deal.id + '/proposals', body)).status, expected);
  }
});

test('stage 1 rules ignore forbidden fields and past/null dates; explicit task marker is distinct from next-step line', async () => {
  const base = { id: 'deal-1', version: 3, next_step: '現在の次の一手', next_step_due_date: null };
  const past = generateRuleCandidates({ deal: base, text: '受注しました。金額は2,000万円。完了予定日: 2027-03-15\n次回: 再訪する\n次の一手期限: 2020-01-01\nタスク: メールで資料を送る 2020-01-02', today: '2026-12-24', canUpdateDeal: true, canCreateTask: true });
  assert.equal(past.length, 2);
  assert.deepEqual(past[0].proposedValues, { next_step: '再訪する' });
  assert.equal(past[1].proposedValues.title, 'メールで資料を送る 2020-01-02');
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
  const d2 = await createDeal(USER.aoki, 'パージ系譜検証'); const parent = await insertProposalRow({ target_id: d2.id, status: 'superseded', expires_at: isoPlus(5 * 86400000), retention_until: null });
  const child = await insertProposalRow({ target_id: d2.id, status: 'rejected', decision_reason_code: 'HUMAN_REJECTED', derived_from_id: parent, expires_at: isoPlus(5 * 86400000), retention_until: isoPlus(-86400000), decided_at: isoPlus(-86400000) });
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
