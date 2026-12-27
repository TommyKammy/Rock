import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_pipelines';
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

test('pipelines enforce manager/admin RBAC, configure stages, and enforce Exit Criteria on stage transitions', async () => {
  // Rep cannot create pipeline.
  const denied = await api(USER.aoki, 'POST', '/pipelines', {
    name: 'Rep Pipe',
    stages: [{ key: 'contact', label: '接触', category: 'open', probability: 10 }],
  });
  assert.equal(denied.status, 403);

  // Manager creates default enterprise pipeline with Exit Criteria on 'proposal' and 'negotiation'.
  const pipe = await api(USER.east, 'POST', '/pipelines', {
    name: 'エンタープライズ営業',
    isDefault: true,
    stages: [
      { key: 'contact', label: '初回接触', category: 'open', probability: 10, sort: 0 },
      { key: 'discovery', label: 'ヒアリング', category: 'open', probability: 25, sort: 1 },
      { key: 'proposal', label: '提案', category: 'open', probability: 55, sort: 2, exitCriteria: { requiredFields: ['next_step'], minAmount: 100000 } },
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 3 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 4 },
    ],
  });
  assert.equal(pipe.status, 201);
  assert.equal(pipe.body.isDefault, true);
  assert.equal(pipe.body.stages.length, 5);

  const list = await api(USER.aoki, 'GET', '/pipelines');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);

  // Create a deal linked to this pipeline with missing next_step and low amount.
  const acc = (await api(USER.east, 'GET', '/accounts')).body[0];
  const deal = (await api(USER.east, 'POST', '/deals', {
    accountId: acc.id,
    pipelineId: pipe.body.id,
    name: 'Exit Criteria Test',
    stage: 'contact',
    amount: 50000,
    closeDate: '2027-08-01',
    nextStep: '',
  })).body;

  // Transition to 'proposal' blocked by Exit Criteria (missing next_step + amount < 100000).
  const blocked = await api(USER.east, 'PATCH', `/deals/${deal.id}`, { version: deal.version, stage: 'proposal' });
  assert.equal(blocked.status, 422);
  assert.equal(blocked.body.code, 'EXIT_CRITERIA_NOT_MET');

  // Create a deal directly into a stage with Exit Criteria -> blocked.
  const badCreate = await api(USER.east, 'POST', '/deals', {
    accountId: acc.id, pipelineId: pipe.body.id, name: 'Bad Create', stage: 'proposal', amount: 1000, closeDate: '2027-08-01',
  });
  assert.equal(badCreate.status, 422);
  assert.equal(badCreate.body.code, 'EXIT_CRITERIA_NOT_MET');

  // Undefined stage in pipeline ('negotiation' not configured above) -> rejected with 422 STAGE_NOT_IN_PIPELINE.
  const badStage = await api(USER.east, 'PATCH', `/deals/${deal.id}`, { version: deal.version, stage: 'negotiation' });
  assert.equal(badStage.status, 422);
  assert.equal(badStage.body.code, 'STAGE_NOT_IN_PIPELINE');

  // Rep denied on PATCH & DELETE as well.
  assert.equal((await api(USER.aoki, 'PATCH', `/pipelines/${pipe.body.id}`, { name: 'Hacked' })).status, 403);
  assert.equal((await api(USER.aoki, 'DELETE', `/pipelines/${pipe.body.id}`)).status, 403);

  // Satisfy criteria -> transition succeeds.
  const ok = await api(USER.east, 'PATCH', `/deals/${deal.id}`, {
    version: deal.version, stage: 'proposal', nextStep: '提案書送付', amount: 250000,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.stage, 'proposal');

  // Pipeline stage probability (55% on 'proposal') applies to deal scoring in semantic reports.
  const weightedRes = await api(USER.east, 'POST', '/reports/semantic/query', {
    cube: 'deals',
    query: {
      measures: ['deals.weighted_amount'],
      filters: [{ member: 'deals.amount', operator: 'equals', values: ['250000'] }, { member: 'deals.stage', operator: 'equals', values: ['proposal'] }],
    },
  });
  assert.equal(weightedRes.status, 200);
  assert.equal(weightedRes.body.data[0]['deals.weighted_amount'], 137500);

  // Legacy deals (pipeline_id = NULL) remain unaffected.
  const legacyDeal = (await api(USER.east, 'GET', '/deals')).body.find((d: any) => d.id !== deal.id && d.is_open);
  if (legacyDeal) {
    const moved = await api(USER.east, 'PATCH', `/deals/${legacyDeal.id}`, { version: legacyDeal.version, stage: 'proposal', nextStep: '' });
    assert.equal(moved.status, 200);
  }

  // Archive pipeline
  assert.equal((await api(USER.east, 'DELETE', `/pipelines/${pipe.body.id}`)).status, 200);
  assert.equal((await api(USER.east, 'GET', '/pipelines')).body.items.length, 0);
});

test('Step 1a P1-4: enforces key/category/probability invariants and blocks removing in-use stages', async () => {
  // won with open category -> 422.
  assert.equal((await api(USER.east, 'POST', '/pipelines', {
    name: 'Bad Won Cat',
    stages: [{ key: 'won', label: '受注', category: 'open', probability: 100 }],
  })).status, 422);

  // won with probability != 100 -> 422.
  assert.equal((await api(USER.east, 'POST', '/pipelines', {
    name: 'Bad Won Prob',
    stages: [{ key: 'won', label: '受注', category: 'won', probability: 50 }],
  })).status, 422);

  // lost with probability != 0 -> 422.
  assert.equal((await api(USER.east, 'POST', '/pipelines', {
    name: 'Bad Lost Prob',
    stages: [{ key: 'lost', label: '失注', category: 'lost', probability: 10 }],
  })).status, 422);

  // Open key with won category -> 422.
  assert.equal((await api(USER.east, 'POST', '/pipelines', {
    name: 'Bad Open Cat',
    stages: [{ key: 'contact', label: '接触', category: 'won', probability: 10 }],
  })).status, 422);

  // Create valid pipeline with contact + discovery + won + lost.
  const pipe = await api(USER.east, 'POST', '/pipelines', {
    name: '使用中ステージ保護検証',
    isDefault: false,
    stages: [
      { key: 'contact', label: '初回接触', category: 'open', probability: 10, sort: 0 },
      { key: 'discovery', label: 'ヒアリング', category: 'open', probability: 25, sort: 1 },
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 2 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 3 },
    ],
  });
  assert.equal(pipe.status, 201);

  const acc = (await api(USER.east, 'GET', '/accounts')).body[0];
  const deal = await api(USER.east, 'POST', '/deals', {
    accountId: acc.id,
    pipelineId: pipe.body.id,
    name: 'Stage In Use Deal',
    stage: 'contact',
    amount: 100000,
    closeDate: '2027-09-01',
    nextStep: '確認',
  });
  assert.equal(deal.status, 201);

  // Removing 'contact' while deal is in 'contact' must return 409 STAGE_IN_USE.
  const blocked = await api(USER.east, 'PATCH', `/pipelines/${pipe.body.id}`, {
    stages: [
      { key: 'discovery', label: 'ヒアリング', category: 'open', probability: 25, sort: 1 },
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 2 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 3 },
    ],
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'STAGE_IN_USE');

  // Move deal to 'discovery', then removing 'contact' succeeds.
  const moved = await api(USER.east, 'PATCH', `/deals/${deal.body.id}`, {
    version: deal.body.version,
    stage: 'discovery',
  });
  assert.equal(moved.status, 200);

  const allowed = await api(USER.east, 'PATCH', `/pipelines/${pipe.body.id}`, {
    stages: [
      { key: 'discovery', label: 'ヒアリング', category: 'open', probability: 25, sort: 1 },
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 2 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 3 },
    ],
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.stages.length, 3);

  // Zero open stages must be rejected with 422.
  assert.equal((await api(USER.east, 'POST', '/pipelines', {
    name: 'No Open Stage Pipe',
    stages: [
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 0 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 1 },
    ],
  })).status, 422);

  // Concurrent serialization test: PATCH removing 'contact' vs POST deal entering 'contact' must never leave an orphan stage.
  const racePipe = await api(USER.east, 'POST', '/pipelines', {
    name: '並行ステージ保護検証',
    isDefault: false,
    stages: [
      { key: 'contact', label: '初回接触', category: 'open', probability: 10, sort: 0 },
      { key: 'discovery', label: 'ヒアリング', category: 'open', probability: 25, sort: 1 },
      { key: 'won', label: '受注', category: 'won', probability: 100, sort: 2 },
      { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 3 },
    ],
  });
  assert.equal(racePipe.status, 201);
  const [removeRes, createRes] = await Promise.all([
    api(USER.east, 'PATCH', `/pipelines/${racePipe.body.id}`, {
      stages: [
        { key: 'discovery', label: 'ヒアリング', category: 'open', probability: 25, sort: 1 },
        { key: 'won', label: '受注', category: 'won', probability: 100, sort: 2 },
        { key: 'lost', label: '失注', category: 'lost', probability: 0, sort: 3 },
      ],
    }),
    api(USER.east, 'POST', '/deals', {
      accountId: acc.id,
      pipelineId: racePipe.body.id,
      name: 'Concurrent Contact Deal',
      stage: 'contact',
      amount: 100000,
      closeDate: '2027-09-01',
      nextStep: '並行確認',
    }),
  ]);
  // Strictly allow only (remove 200, create 422 STAGE_NOT_IN_PIPELINE) OR (remove 409 STAGE_IN_USE, create 201).
  const removeWon = removeRes.status === 200 && createRes.status === 422 && createRes.body.code === 'STAGE_NOT_IN_PIPELINE';
  const createWon = removeRes.status === 409 && removeRes.body.code === 'STAGE_IN_USE' && createRes.status === 201;
  assert.equal(
    removeWon || createWon,
    true,
    `unexpected concurrent outcome: remove=${removeRes.status}/${removeRes.body?.code} create=${createRes.status}/${createRes.body?.code}`,
  );
  const racePipeAfter = (await api(USER.east, 'GET', '/pipelines')).body.items.find((p: any) => p.id === racePipe.body.id);
  const allowedStageKeys = new Set(racePipeAfter.stages.map((s: any) => s.key));
  const orphanDeals = (await db.read((q) => q(
    'select stage from rock.deal where pipeline_id = $1 and archived_at is null',
    [racePipe.body.id],
  ))).rows.filter((r: any) => !allowedStageKeys.has(r.stage));
  assert.equal(orphanDeals.length, 0, 'no deal may reference a removed pipeline stage');

  // Archiving a pipeline must NOT block existing deals attached to it from transitioning stages (e.g. closing as won).
  const archDeal = createWon
    ? createRes.body
    : (await api(USER.east, 'POST', '/deals', {
      accountId: acc.id,
      pipelineId: racePipe.body.id,
      name: 'Archived Pipe Deal',
      stage: 'discovery',
      amount: 100000,
      closeDate: '2027-09-01',
      nextStep: '確認',
    })).body;
  assert.equal((await api(USER.east, 'DELETE', `/pipelines/${racePipe.body.id}`)).status, 200);
  const afterArchiveMove = await api(USER.east, 'PATCH', `/deals/${archDeal.id}`, {
    version: archDeal.version,
    stage: 'won',
  });
  assert.equal(afterArchiveMove.status, 200, JSON.stringify(afterArchiveMove.body));
  assert.equal(afterArchiveMove.body.stage, 'won');

  assert.equal((await api(USER.east, 'DELETE', `/pipelines/${pipe.body.id}`)).status, 200);
});
