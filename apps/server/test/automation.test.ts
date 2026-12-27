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

  // Re-dispatching outbox must NOT duplicate task.
  await dispatchOutbox(db.app!);
  const tasksAfter = (await api(USER.east, 'GET', '/tasks')).body.filter((t: any) => t.title === '役員同行を打診' && t.deal_id === deal.id);
  assert.equal(tasksAfter.length, 1);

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

test('high-value quote requires 2-step approval with four-eyes separation of duties', async () => {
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

  // Step 1: manager (east) approves -> advances to step 2, still pending.
  const step1 = await api(USER.east, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: '1st ok' });
  assert.equal(step1.status, 200);
  assert.equal(step1.body.status, 'pending');

  // Same approver (east, non-admin) cannot approve step 2.
  const step2Bad = await api(USER.east, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: 'try again' });
  assert.equal(step2Bad.status, 403);

  // Different admin (director) approves step 2 -> approved!
  const step2Ok = await api(USER.director, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: 'final ok' });
  assert.equal(step2Ok.status, 200);
  assert.equal(step2Ok.body.status, 'approved');
});
