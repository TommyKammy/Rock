import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_semantic_reports';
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

test('semantic query enforces strict allowlists, visibility scope, and executes aggregations', async () => {
  // Reject unknown measure/SQL injection attempt.
  assert.equal((await api(USER.aoki, 'POST', '/reports/semantic/query', {
    cube: 'deals',
    query: { measures: ['deals.count; drop table rock.deal'] },
  })).status, 422);

  // Reject disallowed filter field (management_note must never be queryable).
  assert.equal((await api(USER.aoki, 'POST', '/reports/semantic/query', {
    cube: 'deals',
    query: { measures: ['deals.count'], filters: [{ member: 'deals.management_note', operator: 'equals', values: ['secret'] }] },
  })).status, 422);

  // Rep query returns only rep's visible deal count.
  const aokiDeals = (await api(USER.aoki, 'GET', '/deals')).body as any[];
  const repAgg = await api(USER.aoki, 'POST', '/reports/semantic/query', {
    cube: 'deals',
    query: { measures: ['deals.count', 'deals.sum_amount'] },
  });
  assert.equal(repAgg.status, 200);
  assert.equal(repAgg.body.data[0]['deals.count'], aokiDeals.length);

  // Director sees strictly more deals than a single rep.
  const dirAgg = await api(USER.director, 'POST', '/reports/semantic/query', {
    cube: 'deals',
    query: { measures: ['deals.count'], dimensions: ['deals.stage'] },
  });
  assert.equal(dirAgg.status, 200);
  const totalDir = dirAgg.body.data.reduce((s: number, r: any) => s + Number(r['deals.count']), 0);
  assert.ok(totalDir > aokiDeals.length);

  // Reject null filter entry and invalid numeric equals/in values.
  assert.equal((await api(USER.aoki, 'POST', '/reports/semantic/query', {
    cube: 'deals',
    query: { measures: ['deals.count'], filters: [null] },
  })).status, 422);
  assert.equal((await api(USER.aoki, 'POST', '/reports/semantic/query', {
    cube: 'deals',
    query: { measures: ['deals.count'], filters: [{ member: 'deals.amount', operator: 'in', values: ['abc'] }] },
  })).status, 422);

  // Numeric IN filter executes cleanly against bigint column.
  const numIn = await api(USER.aoki, 'POST', '/reports/semantic/query', {
    cube: 'deals',
    query: { measures: ['deals.count'], filters: [{ member: 'deals.amount', operator: 'in', values: ['0', '999999999'] }] },
  });
  assert.equal(numIn.status, 200);

  // Activities cube excludes management_note events.
  const actAgg = await api(USER.east, 'POST', '/reports/semantic/query', {
    cube: 'activities',
    query: { measures: ['activities.count'], dimensions: ['activities.kind'] },
  });
  assert.equal(actAgg.status, 200);
  assert.ok(!actAgg.body.data.some((r: any) => r['activities.kind'] === 'management_note'));
});

test('saved custom reports enforce personal vs team scoping and ownership RBAC', async () => {
  // Rep cannot create team-scoped report.
  assert.equal((await api(USER.aoki, 'POST', '/reports/custom', {
    name: 'Shared Rep', scope: 'team', cubeName: 'deals', query: { measures: ['deals.count'] },
  })).status, 403);

  // Rep creates personal report -> invisible to east.
  const personal = await api(USER.aoki, 'POST', '/reports/custom', {
    name: 'My Pipeline', scope: 'personal', cubeName: 'deals',
    query: { measures: ['deals.count'], dimensions: ['deals.stage'] }, chartType: 'bar',
  });
  assert.equal(personal.status, 201);
  assert.equal((await api(USER.east, 'POST', `/reports/custom/${personal.body.id}/run`)).status, 404);

  // Manager creates team report -> visible & runnable by rep (still scoped to rep's own visible deals!).
  const team = await api(USER.east, 'POST', '/reports/custom', {
    name: 'Team Stage Breakdown', scope: 'team', cubeName: 'deals',
    query: { measures: ['deals.count'], dimensions: ['deals.stage'] }, chartType: 'pie',
  });
  assert.equal(team.status, 201);
  const runByAoki = await api(USER.aoki, 'POST', `/reports/custom/${team.body.id}/run`);
  assert.equal(runByAoki.status, 200);
  const aokiCount = runByAoki.body.data.reduce((s: number, r: any) => s + Number(r['deals.count']), 0);
  const aokiDeals = (await api(USER.aoki, 'GET', '/deals')).body as any[];
  assert.equal(aokiCount, aokiDeals.length);

  // Non-owner rep cannot delete team report.
  assert.equal((await api(USER.aoki, 'DELETE', `/reports/custom/${team.body.id}`)).status, 403);
  assert.equal((await api(USER.east, 'DELETE', `/reports/custom/${team.body.id}`)).status, 200);
});
