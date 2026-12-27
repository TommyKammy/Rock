import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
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
