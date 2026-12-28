import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import {
  DEFAULT_DISCOUNT_THRESHOLD_BP,
  DEFAULT_TWO_STEP_APPROVAL_AMOUNT,
  discountThresholdBp,
  twoStepApprovalAmount,
  validateApprovalConfig,
} from '../src/approval-config.ts';
import { validateRuntimeConfig } from '../src/runtime-config.ts';

const DB = 'rock_mvp_test_approval_config';
process.env.ROCK_DB = DB;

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

test('validateApprovalConfig and validateRuntimeConfig reject malformed, empty, formatted, negative, and out-of-range values', () => {
  assert.deepEqual(validateApprovalConfig({}), []);
  assert.equal(discountThresholdBp({}), DEFAULT_DISCOUNT_THRESHOLD_BP);
  assert.equal(twoStepApprovalAmount({}), DEFAULT_TWO_STEP_APPROVAL_AMOUNT);

  const badThresholdValues = ['', ' ', 'abc', '10%', '1,000', '-1', '10001', '10.5', '+1000', ' 1000 '];
  for (const val of badThresholdValues) {
    const errors = validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP: val });
    assert.ok(errors.some((e) => e.includes('ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP') && e.includes('0〜10000')), `value=${JSON.stringify(val)} errors=${JSON.stringify(errors)}`);
    // Runtime reader fails closed to 0 (strictest: all discounts require approval).
    assert.equal(discountThresholdBp({ ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP: val }), 0, `fallback for ${JSON.stringify(val)}`);
  }

  const badAmountValues = ['', ' ', 'abc', '50000000円', '50,000,000', '0', '-5000', '1000000000001', '5000.5', '+50000000'];
  for (const val of badAmountValues) {
    const errors = validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_TWO_STEP_APPROVAL_AMOUNT: val });
    assert.ok(errors.some((e) => e.includes('ROCK_TWO_STEP_APPROVAL_AMOUNT') && e.includes('1〜1000000000000')), `value=${JSON.stringify(val)} errors=${JSON.stringify(errors)}`);
    // Runtime reader fails closed to 0 (strictest: all approval-required quotes require 2-step approval).
    assert.equal(twoStepApprovalAmount({ ROCK_TWO_STEP_APPROVAL_AMOUNT: val }), 0, `fallback for ${JSON.stringify(val)}`);
  }

  for (const val of ['', ' ', 'unknown']) {
    const errors = validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_APPROVAL_ENGINE: val });
    assert.ok(errors.some((e) => e.includes('ROCK_APPROVAL_ENGINE')), `engine=${JSON.stringify(val)} errors=${JSON.stringify(errors)}`);
  }

  // Reviewed additional settings reject malformed values at startup.
  const reviewedBad: Array<[string, string]> = [
    ['ROCK_JOB_RUNNER', 'cron'],
    ['ROCK_JOB_RUNNER', ''],
    ['ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN', '0'],
    ['ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN', '1,000'],
    ['ROCK_OUTBOX_INTERVAL_MS', '500'],
    ['ROCK_DRAFLOW_APPROVAL_QUERY_MS', 'abc'],
    ['ROCK_SMTP_PORT', '99999'],
    ['PORT', ''],
  ];
  for (const [key, val] of reviewedBad) {
    const errors = validateRuntimeConfig({ ROCK_ENV: 'development', [key]: val });
    assert.ok(errors.some((e) => e.includes(key)), `${key}=${JSON.stringify(val)} errors=${JSON.stringify(errors)}`);
  }
});

test('two-step boundary uses default 50,000,000, fails closed if corrupted at runtime, and rejects draflow for 2-step quotes', async () => {
  const prevEngine = process.env.ROCK_APPROVAL_ENGINE;
  const prevBp = process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP;
  const prevTwoStep = process.env.ROCK_TWO_STEP_APPROVAL_AMOUNT;
  delete process.env.ROCK_APPROVAL_ENGINE;
  delete process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP;
  delete process.env.ROCK_TWO_STEP_APPROVAL_AMOUNT;

  try {
    const dealId = (await runWithTenant(TENANT, () => db.read((q) => q("select id from rock.deal where owner_id = $1 and archived_at is null and stage in ('contact','discovery','proposal','negotiation') limit 1", [USER.aoki])))).rows[0].id as string;

    const makeQuote = async (title: string, unitPrice: number) => {
      const created = await api(USER.aoki, 'POST', '/quotes', {
        dealId,
        title,
        lines: [{ description: '自由明細', quantity: 1, unitPrice }],
      });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      return created.body as { id: string; version: number };
    };

    // Boundary below default (49,999,999) -> 1 step.
    const q1 = await makeQuote('1段階境界', 49_999_999);
    const s1 = await api(USER.aoki, 'POST', `/quotes/${q1.id}/submit`, { version: q1.version });
    assert.equal(s1.status, 200, JSON.stringify(s1.body));
    assert.equal(s1.body.latest_approval.total_steps, 1);

    // Boundary at default (50,000,000) -> 2 steps.
    const q2 = await makeQuote('2段階境界', 50_000_000);
    const s2 = await api(USER.aoki, 'POST', `/quotes/${q2.id}/submit`, { version: q2.version });
    assert.equal(s2.status, 200, JSON.stringify(s2.body));
    assert.equal(s2.body.latest_approval.total_steps, 2);

    // Runtime corruption after startup must fail closed (2 steps, never downgraded to 1).
    process.env.ROCK_TWO_STEP_APPROVAL_AMOUNT = '50,000,000';
    const q3 = await makeQuote('破損時fail-closed', 100_000);
    const s3 = await api(USER.aoki, 'POST', `/quotes/${q3.id}/submit`, { version: q3.version });
    assert.equal(s3.status, 200, JSON.stringify(s3.body));
    assert.equal(s3.body.latest_approval.total_steps, 2);
    delete process.env.ROCK_TWO_STEP_APPROVAL_AMOUNT;

    // Draflow engine must reject 2-step-required quotes instead of downgrading to 1-step.
    process.env.ROCK_APPROVAL_ENGINE = 'draflow';
    const q4 = await makeQuote('draflow2段階拒否', 50_000_000);
    const s4 = await api(USER.aoki, 'POST', `/quotes/${q4.id}/submit`, { version: q4.version });
    assert.equal(s4.status, 422, JSON.stringify(s4.body));
    assert.equal(s4.body.code, 'APPROVAL_ENGINE_TWO_STEP_UNSUPPORTED');
    const q4After = await api(USER.aoki, 'GET', `/quotes/${q4.id}`);
    assert.equal(q4After.body.status, 'draft');
    assert.equal(q4After.body.latest_approval, null);
  } finally {
    if (prevEngine === undefined) delete process.env.ROCK_APPROVAL_ENGINE; else process.env.ROCK_APPROVAL_ENGINE = prevEngine;
    if (prevBp === undefined) delete process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP; else process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = prevBp;
    if (prevTwoStep === undefined) delete process.env.ROCK_TWO_STEP_APPROVAL_AMOUNT; else process.env.ROCK_TWO_STEP_APPROVAL_AMOUNT = prevTwoStep;
  }
});
