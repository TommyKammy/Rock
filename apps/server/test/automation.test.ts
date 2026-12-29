import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  checkAutomationRulesCompatibility,
  evaluateCelCondition,
  MAX_CEL_DEPTH,
  MAX_CEL_LEN,
  toCelNumber,
  validateCelExpression,
} from '../src/modules/automation.ts';
import { dispatchOutbox } from '../src/outbox.ts';

const DB = 'rock_mvp_test_automation';
process.env.ROCK_DB = DB;
process.env.ROCK_APPROVAL_ENGINE = 'host';
process.env.ROCK_TWO_STEP_APPROVAL_AMOUNT = '1000000';

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('automation rules validate CEL, enforce RBAC, execute safe actions via outbox, and guard loops/dedupe', async () => {
  // Rep denied.
  assert.equal((await api(USER.aoki, 'POST', '/automation/rules', {
    name: 'Rep Rule', triggerEvent: 'deal.created', conditionCel: 'true', actions: [{ type: 'create_task', title: 'Hi' }],
  })).status, 403);

  // Invalid CEL syntax rejected.
  assert.equal((await api(USER.east, 'POST', '/automation/rules', {
    name: 'Bad CEL', triggerEvent: 'deal.created', conditionCel: 'deal.amount === ???', actions: [{ type: 'create_task', title: 'Hi' }],
  })).status, 422);

  // Disallowed action rejected.
  assert.equal((await api(USER.east, 'POST', '/automation/rules', {
    name: 'Bad Action', triggerEvent: 'deal.created', conditionCel: 'true', actions: [{ type: 'change_owner' }],
  })).status, 422);

  // Valid rule matching deal.created with amount >= 500000
  const rule = await api(USER.east, 'POST', '/automation/rules', {
    name: '高額商談フォロー',
    triggerEvent: 'deal.created',
    conditionCel: 'deal.amount >= 500000 && deal.is_open == true',
    actions: [
      { type: 'create_task', title: '役員同行を打診', priority: 'high', dueDays: 2 },
      { type: 'send_notification', title: '高額商談が作成されました', body: '確認してください' },
      { type: 'update_deal_next_step', nextStep: '自動化設定: 初回MTG調整' },
    ],
  });
  assert.equal(rule.status, 201);

  const acc = (await api(USER.east, 'GET', '/accounts')).body[0];
  const deal = (await api(USER.east, 'POST', '/deals', {
    accountId: acc.id, name: 'Big Auto Deal', stage: 'contact', amount: 800000, closeDate: '2027-09-01',
  })).body;

  // Dispatch outbox -> fires rule once.
  await dispatchOutbox(db.app!);
  const tasks = (await api(USER.east, 'GET', '/tasks')).body as any[];
  assert.ok(tasks.some((t) => t.title === '役員同行を打診' && t.deal_id === deal.id));
  const refreshedDeal = (await api(USER.east, 'GET', `/deals/${deal.id}`)).body;
  assert.equal(refreshedDeal.next_step, '自動化設定: 初回MTG調整');
  assert.equal(refreshedDeal.version, deal.version + 1);

  // Replaying the EXACT same outbox_event row (processed_at = null) must NOT duplicate task.
  const dealCreatedEv = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select id from rock.outbox_event where tenant_id = $1 and event_type = 'deal.created' and aggregate_id = $2 order by id desc limit 1",
    [TENANT, deal.id],
  )))).rows[0];
  assert.ok(dealCreatedEv?.id);
  await runWithTenant(TENANT, () => db.write((q) => q(
    'update rock.outbox_event set processed_at = null where tenant_id = $1 and id = $2',
    [TENANT, dealCreatedEv.id],
  )));
  await dispatchOutbox(db.app!);
  const tasksAfter = (await api(USER.east, 'GET', '/tasks')).body.filter((t: any) => t.title === '役員同行を打診' && t.deal_id === deal.id);
  assert.equal(tasksAfter.length, 1);

  // Updating deal with identical next_step via automation must NOT emit redundant follow-up deal.updated events.
  const nextStepCountBefore = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.outbox_event where tenant_id = $1 and aggregate_id = $2 and event_type = 'deal.updated' and payload ? '_automationDepth'",
    [TENANT, deal.id],
  )))).rows[0].n;
  assert.equal(nextStepCountBefore, 1);
  const dupDealEv = await runWithTenant(TENANT, () => db.write((q) => q(
    `insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload)
     values ($1, 'deal.created', 'deal', $2, '{}'::jsonb) returning id`,
    [TENANT, deal.id],
  )));
  await dispatchOutbox(db.app!);
  const nextStepCountAfter = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.outbox_event where tenant_id = $1 and aggregate_id = $2 and event_type = 'deal.updated' and payload ? '_automationDepth'",
    [TENANT, deal.id],
  )))).rows[0].n;
  assert.equal(nextStepCountAfter, 1);
  assert.ok(dupDealEv.rows[0]?.id);

  // Non-boolean CEL rule records CEL_NON_BOOLEAN and does not abort sibling rule execution.
  const nonBoolRule = await api(USER.east, 'POST', '/automation/rules', {
    name: '非Boolean式',
    triggerEvent: 'quote.approval_requested',
    conditionCel: 'deal.amount + 1',
    actions: [{ type: 'create_task', title: 'Should Not Run', priority: 'low', dueDays: 1 }],
  });
  assert.equal(nonBoolRule.status, 201);
  const quoteRule = await api(USER.east, 'POST', '/automation/rules', {
    name: '見積承認依頼タスク',
    triggerEvent: 'quote.approval_requested',
    conditionCel: 'quote.total >= 1000000 && deal.is_open == true',
    actions: [{ type: 'create_task', title: '見積承認フォロー', priority: 'high', dueDays: 1 }],
  });
  assert.equal(quoteRule.status, 201);

  // Deep recursion event (_automationDepth >= 2) must be skipped.
  const deepRes = await runWithTenant(TENANT, () => db.write((q) => q(
    `insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload)
     values ($1, 'deal.created', 'deal', $2, '{"_automationDepth": 2}'::jsonb) returning id`,
    [TENANT, deal.id],
  )));
  await dispatchOutbox(db.app!);
  const deepRuns = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select count(*)::int as n from rock.automation_run where tenant_id = $1 and event_id = $2',
    [TENANT, deepRes.rows[0].id],
  )))).rows[0].n;
  assert.equal(deepRuns, 0);
});

test('high-value quote requires 2-step approval with independent admin and four-eyes checks', async () => {
  const deal = (await api(USER.aoki, 'GET', '/deals')).body.find((d: any) => d.is_open);
  const prod = (await api(USER.director, 'POST', '/products', {
    code: 'AUTO-ENT-1', name: 'Enterprise Suite', unitPrice: 2_000_000, unit: '式',
  })).body;
  const quote = (await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '高額見積', validUntil: '2027-12-31',
    lines: [{ productId: prod.id, quantity: 1, discountPercent: 20 }], // total 1,600,000 >= 1,000,000 threshold
  })).body;

  const sub = await api(USER.aoki, 'POST', `/quotes/${quote.id}/submit`, { version: quote.version });
  assert.equal(sub.status, 200);
  const approvalId = sub.body.latest_approval.id;
  assert.equal(sub.body.latest_approval.step_no, 1);
  assert.equal(sub.body.latest_approval.total_steps, 2);

  // Dispatch outbox -> quote.approval_requested triggers non-boolean rule (failed safely) + valid quote rule (matched!).
  await dispatchOutbox(db.app!);
  const runs = (await api(USER.east, 'GET', '/automation/runs')).body.items as any[];
  assert.ok(runs.some((r) => r.status === 'failed' && r.errorCode === 'CEL_NON_BOOLEAN'));
  const quoteTasks = (await api(USER.aoki, 'GET', '/tasks')).body as any[];
  assert.ok(quoteTasks.some((t) => t.title === '見積承認フォロー' && t.deal_id === deal.id));

  // Step 1: manager (east) approves -> advances to step 2, still pending.
  const step1 = await api(USER.east, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: '1st ok' });
  assert.equal(step1.status, 200);
  assert.equal(step1.body.status, 'pending');
  assert.equal(step1.body.step_no, 2);
  assert.equal(step1.body.total_steps, 2);

  // Non-admin (east) cannot approve step 2 (role check).
  const step2Role = await api(USER.east, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: 'try again' });
  assert.equal(step2Role.status, 403);
  assert.equal(step2Role.body.code, 'ADMIN_REQUIRED_FOR_FINAL_STEP');

  // Different admin (director) approves step 2 -> approved!
  const step2Ok = await api(USER.director, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: 'final ok' });
  assert.equal(step2Ok.status, 200);
  assert.equal(step2Ok.body.status, 'approved');

  // Separate four-eyes check: same admin (director) approves step 1 -> CANNOT approve step 2 (SEPARATION_OF_DUTIES).
  const quote2 = (await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '高額見積2', validUntil: '2027-12-31',
    lines: [{ productId: prod.id, quantity: 1, discountPercent: 20 }],
  })).body;
  const sub2 = await api(USER.aoki, 'POST', `/quotes/${quote2.id}/submit`, { version: quote2.version });
  const approval2Id = sub2.body.latest_approval.id;
  const dirStep1 = await api(USER.director, 'POST', `/approvals/${approval2Id}/decide`, { decision: 'approved', note: 'dir 1st' });
  assert.equal(dirStep1.status, 200);
  assert.equal(dirStep1.body.step_no, 2);
  const dirStep2 = await api(USER.director, 'POST', `/approvals/${approval2Id}/decide`, { decision: 'approved', note: 'dir 2nd' });
  assert.equal(dirStep2.status, 403);
  assert.equal(dirStep2.body.code, 'SEPARATION_OF_DUTIES');
});

test('Step 0: automation enforces scope, creator visibility at runtime, inactive-creator skip, and records deal_event + audit_event', async () => {
  // Non-admin manager cannot create tenant-wide rule.
  const deniedScope = await api(USER.east, 'POST', '/automation/rules', {
    name: 'GlobalAttempt',
    scope: 'tenant',
    triggerEvent: 'deal.created',
    conditionCel: 'true',
    actions: [{ type: 'create_task', title: 'Forbidden', priority: 'low', dueDays: 1 }],
  });
  assert.equal(deniedScope.status, 403);

  // Manager rule defaults to 'team' scope.
  const eastRule = await api(USER.east, 'POST', '/automation/rules', {
    name: 'EastOnlyStep0',
    triggerEvent: 'deal.created',
    conditionCel: 'deal.name == "Step0OutOfScope" || deal.name == "Step0InScope"',
    actions: [{ type: 'update_deal_next_step', nextStep: 'Step0自動更新' }],
  });
  assert.equal(eastRule.status, 201);
  assert.equal(eastRule.body.scope, 'team');

  // West manager creates a deal invisible to east manager -> eastRule must NOT fire (OUT_OF_SCOPE).
  const westAcc = (await api(USER.west, 'GET', '/accounts')).body[0];
  const westDeal = (await api(USER.west, 'POST', '/deals', {
    accountId: westAcc.id, name: 'Step0OutOfScope', stage: 'contact', amount: 100000, closeDate: '2027-10-01',
  })).body;
  await dispatchOutbox(db.app!);
  const westAfter = (await api(USER.west, 'GET', `/deals/${westDeal.id}`)).body;
  assert.notEqual(westAfter.next_step, 'Step0自動更新');
  const outRuns = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select status, error_code from rock.automation_run where tenant_id = $1 and rule_id = $2 and error_code = 'OUT_OF_SCOPE'",
    [TENANT, eastRule.body.id],
  )))).rows;
  assert.equal(outRuns.length, 1);

  // East manager creates an in-scope deal -> fires, writes deal_event AND audit_event.
  const eastAcc = (await api(USER.east, 'GET', '/accounts')).body[0];
  const eastDeal = (await api(USER.east, 'POST', '/deals', {
    accountId: eastAcc.id, name: 'Step0InScope', stage: 'contact', amount: 100000, closeDate: '2027-10-01',
  })).body;
  await dispatchOutbox(db.app!);
  const eastAfter = (await api(USER.east, 'GET', `/deals/${eastDeal.id}`)).body;
  assert.equal(eastAfter.next_step, 'Step0自動更新');
  const evRows = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select kind, new_value from rock.deal_event where tenant_id = $1 and deal_id = $2 and kind = 'next_step'",
    [TENANT, eastDeal.id],
  )))).rows;
  assert.ok(evRows.some((r) => r.new_value === 'Step0自動更新'));
  const auditRows = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select action from rock.audit_event where tenant_id = $1 and object_id = $2 and action = 'automation.update_deal_next_step'",
    [TENANT, eastDeal.id],
  )))).rows;
  assert.equal(auditRows.length, 1);

  // Deactivate creator -> rule skips with CREATOR_INACTIVE.
  const inactiveRule = await api(USER.east, 'POST', '/automation/rules', {
    name: 'InactiveCreatorRule',
    triggerEvent: 'deal.created',
    conditionCel: 'true',
    actions: [{ type: 'create_task', title: 'ShouldSkipInactive', priority: 'low', dueDays: 1 }],
  });
  assert.equal(inactiveRule.status, 201);
  await runWithTenant(TENANT, () => db.write((q) => q('update rock.app_user set active = false where id = $1 and tenant_id = $2', [USER.east, TENANT])));
  try {
    const d2 = (await api(USER.director, 'POST', '/deals', {
      accountId: eastAcc.id, name: 'AfterDeactivate', stage: 'contact', amount: 100000, closeDate: '2027-10-01',
    })).body;
    await dispatchOutbox(db.app!);
    const skipped = (await runWithTenant(TENANT, () => db.read((q) => q(
      "select error_code from rock.automation_run where tenant_id = $1 and rule_id = $2 and error_code = 'CREATOR_INACTIVE'",
      [TENANT, inactiveRule.body.id],
    )))).rows;
    assert.ok(skipped.length >= 1);
    const createdTasks = (await api(USER.director, 'GET', `/tasks?dealId=${d2.id}`)).body as any[];
    assert.equal(createdTasks.some((t) => t.title === 'ShouldSkipInactive'), false);
  } finally {
    await runWithTenant(TENANT, () => db.write((q) => q('update rock.app_user set active = true where id = $1 and tenant_id = $2', [USER.east, TENANT])));
  }
});

test('CEL engine (@marcbachmann/cel-js) enforces compatibility corpus, fail-closed eval errors, length/depth limits, and zero eval/Function', async () => {
  const ctx = {
    deal: { id: 'd1', name: 'Big Auto Deal', stage: 'proposal', amount: toCelNumber(800000), close_date: '2027-09-01', is_open: true },
    quote: { id: 'q1', title: '高額見積', total: toCelNumber(1600000) },
    event: { type: 'deal.stage_changed', from: 'discovery', to: 'won' },
  };

  // Compatibility corpus: boolean, integer/double arithmetic & comparison, string methods, list membership, ternary.
  const trueExprs = [
    'true',
    'deal.amount >= 500000 && deal.is_open == true',
    'quote.total >= 1000000 && deal.is_open == true',
    'deal.amount == 800000',
    'deal.amount != 0',
    'deal.amount < 1000000',
    'deal.amount >= 500000.5',
    'deal.amount * 0.9 >= 500000',
    '0.9 * deal.amount >= 500000',
    'deal.amount + 0.5 == 800000.5',
    'deal.amount - 0.5 == 799999.5',
    'deal.amount / 2.0 == 400000.0',
    'deal.amount + 100 >= 800100',
    'quote.total * 2 >= 2000000',
    'deal.stage == "proposal"',
    'deal.stage in ["proposal", "negotiation"]',
    'deal.name.startsWith("Big")',
    'deal.name.contains("Auto")',
    'deal.name.endsWith("Deal")',
    'size(deal.name) > 0',
    'event.type == "deal.stage_changed" && event.to == "won"',
    'deal.amount > 100 ? true : false',
  ];
  for (const expr of trueExprs) {
    assert.equal(validateCelExpression(expr), expr);
    assert.deepEqual(evaluateCelCondition(expr, ctx), { ok: true, value: true }, `expected true for: ${expr}`);
  }
  assert.deepEqual(
    evaluateCelCondition('deal.amount + 1 == 800001.5', {
      ...ctx,
      deal: { ...ctx.deal, amount: toCelNumber(800000.5) },
    }),
    { ok: true, value: true },
  );
  assert.deepEqual(
    evaluateCelCondition('deal.amount / 2 > 400000', {
      ...ctx,
      deal: { ...ctx.deal, amount: toCelNumber(800001) },
    }),
    { ok: true, value: true },
  );
  assert.deepEqual(
    evaluateCelCondition('deal.amount % 2 == 1', {
      ...ctx,
      deal: { ...ctx.deal, amount: toCelNumber(800001) },
    }),
    { ok: true, value: true },
  );
  assert.deepEqual(evaluateCelCondition('deal.amount / 0 >= 1', ctx), { ok: false, errorCode: 'CEL_EVAL_ERROR' });
  assert.deepEqual(evaluateCelCondition('deal.amount % 0 == 0', ctx), { ok: false, errorCode: 'CEL_EVAL_ERROR' });

  const falseExprs = [
    'false',
    '!deal.is_open',
    'deal.name == "Step0OutOfScope" || deal.name == "Step0InScope"',
  ];
  for (const expr of falseExprs) {
    assert.deepEqual(evaluateCelCondition(expr, ctx), { ok: true, value: false }, `expected false for: ${expr}`);
  }

  // Non-boolean expressions fail closed with CEL_NON_BOOLEAN.
  for (const expr of ['deal.amount + 1', '"text"', '123']) {
    assert.deepEqual(evaluateCelCondition(expr, ctx), { ok: false, errorCode: 'CEL_NON_BOOLEAN' }, `expected CEL_NON_BOOLEAN for: ${expr}`);
  }

  // Missing keys and prototype traversal fail closed with CEL_EVAL_ERROR.
  for (const expr of ['deal.nonexistent == "x"', 'deal.__proto__', 'deal.constructor']) {
    assert.deepEqual(evaluateCelCondition(expr, ctx), { ok: false, errorCode: 'CEL_EVAL_ERROR' }, `expected CEL_EVAL_ERROR for: ${expr}`);
  }

  // Length and depth limits enforced.
  assert.throws(() => validateCelExpression(' '.repeat(0) + '1'.repeat(MAX_CEL_LEN + 1)));
  assert.throws(() => validateCelExpression('('.repeat(MAX_CEL_DEPTH + 8) + 'true' + ')'.repeat(MAX_CEL_DEPTH + 8)));
  const deepApi = await api(USER.east, 'POST', '/automation/rules', {
    name: 'TooDeep',
    triggerEvent: 'deal.created',
    conditionCel: '('.repeat(MAX_CEL_DEPTH + 8) + 'true' + ')'.repeat(MAX_CEL_DEPTH + 8),
    actions: [{ type: 'create_task', title: 'Never', priority: 'low', dueDays: 1 }],
  });
  assert.equal(deepApi.status, 422);

  // Runtime CEL_EVAL_ERROR in outbox fails closed without executing actions or blocking sibling rules.
  const evalErrRule = await api(USER.east, 'POST', '/automation/rules', {
    name: 'MissingFieldEvalErr',
    triggerEvent: 'deal.created',
    conditionCel: 'deal.nonexistent_field == "oops"',
    actions: [{ type: 'create_task', title: 'ShouldNotRunEvalErr', priority: 'low', dueDays: 1 }],
  });
  assert.equal(evalErrRule.status, 201);
  const acc = (await api(USER.east, 'GET', '/accounts')).body[0];
  const d = (await api(USER.east, 'POST', '/deals', {
    accountId: acc.id, name: 'EvalErrTest', stage: 'contact', amount: 120000, closeDate: '2027-11-01',
  })).body;
  await dispatchOutbox(db.app!);
  const evalErrRuns = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select status, error_code from rock.automation_run where tenant_id = $1 and rule_id = $2 and error_code = 'CEL_EVAL_ERROR'",
    [TENANT, evalErrRule.body.id],
  )))).rows;
  assert.ok(evalErrRuns.length >= 1);
  assert.equal(evalErrRuns[0].status, 'failed');
  const dTasks = (await api(USER.east, 'GET', `/tasks?dealId=${d.id}`)).body as any[];
  assert.equal(dTasks.some((t) => t.title === 'ShouldNotRunEvalErr'), false);

  // Saved-rule compatibility checker flags incompatible rules cleanly.
  const compat = await runWithTenant(TENANT, () => db.read((q) => checkAutomationRulesCompatibility(q, TENANT)));
  assert.ok(compat.total >= 2);
  assert.ok(compat.compatible >= 1);
  assert.ok(compat.incompatible.some((x) => x.id === evalErrRule.body.id && x.reason === 'CEL_EVAL_ERROR'));

  // Static guarantee: @marcbachmann/cel-js runtime JS contains zero eval() or Function().
  const celLibDir = path.resolve(import.meta.dirname, '..', 'node_modules', '@marcbachmann', 'cel-js', 'lib');
  const jsFiles = fs.readdirSync(celLibDir).filter((f) => f.endsWith('.js'));
  assert.ok(jsFiles.length > 0, 'expected @marcbachmann/cel-js/lib JS files');
  for (const file of jsFiles) {
    const src = fs.readFileSync(path.join(celLibDir, file), 'utf8');
    assert.equal(/\beval\s*\(/.test(src), false, `found eval() in ${file}`);
    assert.equal(/\bnew\s+Function\b/.test(src), false, `found new Function in ${file}`);
    assert.equal(/\bFunction\s*\(/.test(src), false, `found Function() in ${file}`);
  }
});

test('Step 1b-2: automation templates list and create rules safely without raw CEL', async () => {
  // Rep denied.
  assert.equal((await api(USER.aoki, 'GET', '/automation/templates')).status, 403);
  assert.equal((await api(USER.aoki, 'POST', '/automation/rules/from-template', {
    templateId: 'high_value_deal_task', name: 'Denied', params: {},
  })).status, 403);

  // Manager can list templates.
  const list = await api(USER.east, 'GET', '/automation/templates');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 5);

  // Manager cannot create tenant-scoped rule from template.
  assert.equal((await api(USER.east, 'POST', '/automation/rules/from-template', {
    templateId: 'high_value_deal_task', name: 'GlobalDenied', scope: 'tenant', params: { minAmount: 500000 },
  })).status, 403);

  // Unknown template & invalid integer rejected with 422.
  assert.equal((await api(USER.east, 'POST', '/automation/rules/from-template', {
    templateId: 'unknown_tpl', name: 'Bad', params: {},
  })).status, 422);
  assert.equal((await api(USER.east, 'POST', '/automation/rules/from-template', {
    templateId: 'high_value_deal_task', name: 'BadInt', params: { minAmount: -1 },
  })).status, 422);
  assert.equal((await api(USER.east, 'POST', '/automation/rules/from-template', {
    templateId: 'negotiation_next_step', name: 'BadNull', params: { nextStep: null },
  })).status, 422);

  // Valid template creation fires via outbox.
  const created = await api(USER.east, 'POST', '/automation/rules/from-template', {
    templateId: 'high_value_deal_task',
    name: 'テンプレ高額商談フォロー',
    params: { minAmount: 2_000_000, taskTitle: 'テンプレ自動タスク', dueDays: 1, priority: 'high' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.scope, 'team');
  assert.equal(created.body.triggerEvent, 'deal.created');

  const acc = (await api(USER.east, 'GET', '/accounts')).body[0];
  const bigDeal = (await api(USER.east, 'POST', '/deals', {
    accountId: acc.id, name: 'TemplateTriggerDeal', stage: 'contact', amount: 2_500_000, closeDate: '2027-12-01',
  })).body;
  await dispatchOutbox(db.app!);
  const tasks = (await api(USER.east, 'GET', `/tasks?dealId=${bigDeal.id}`)).body as any[];
  assert.ok(tasks.some((t) => t.title === 'テンプレ自動タスク'));
});
