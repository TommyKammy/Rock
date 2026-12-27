import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_saved_views_bulk';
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

test('server-side pagination, sorting, custom-field filtering, and oracle prevention work cleanly', async () => {
  // Add a custom deal field so we can test custom-field filtering.
  const cf = await api(USER.director, 'POST', '/custom-fields', {
    objectType: 'deal', key: 'region_code', label: '地域コード', type: 'text', required: false,
  });
  assert.equal(cf.status, 201);

  const deals = (await api(USER.east, 'GET', '/deals')).body as any[];
  assert.ok(deals.length >= 2);
  const target = deals[0];
  const patched = await api(USER.east, 'PATCH', `/deals/${target.id}`, {
    version: target.version, custom: { region_code: 'KANSAI-01' }, managementNote: 'secret-margin-info',
  });
  assert.equal(patched.status, 200);

  // Pagination & total
  const p1 = await api(USER.east, 'POST', '/views/query', {
    objectType: 'deal', page: 1, pageSize: 2, sort: { field: 'amount', dir: 'desc' },
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.items.length, 2);
  assert.ok(p1.body.total >= 2);
  assert.equal(p1.body.page, 1);
  assert.equal(p1.body.pageSize, 2);
  assert.ok(p1.body.items[0].amount >= p1.body.items[1].amount);

  // Custom field filter
  const filtered = await api(USER.east, 'POST', '/views/query', {
    objectType: 'deal',
    filter: { combinator: 'and', rules: [{ field: 'custom.region_code', operator: '=', value: 'KANSAI-01' }] },
  });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.total, 1);
  assert.equal(filtered.body.items[0].id, target.id);

  // Invalid calendar date rejected cleanly with 422 (not DB error).
  const badDate = await api(USER.east, 'POST', '/views/query', {
    objectType: 'deal',
    filter: { combinator: 'and', rules: [{ field: 'close_date', operator: '=', value: '2027-02-31' }] },
  });
  assert.equal(badDate.status, 422);

  // Unknown field & invalid operator rejected with 422.
  const badField = await api(USER.east, 'POST', '/views/query', {
    objectType: 'deal',
    filter: { combinator: 'and', rules: [{ field: 'amount; drop table rock.deal;--', operator: '=', value: 1 }] },
  });
  assert.equal(badField.status, 422);

  // Oracle prevention: rep cannot filter by management_note (403 NO_GRANT), manager can.
  const repOracle = await api(USER.aoki, 'POST', '/views/query', {
    objectType: 'deal',
    filter: { combinator: 'and', rules: [{ field: 'management_note', operator: 'contains', value: 'secret' }] },
  });
  assert.equal(repOracle.status, 403);
  assert.equal(repOracle.body.code, 'NO_GRANT');

  const mgrOracle = await api(USER.east, 'POST', '/views/query', {
    objectType: 'deal',
    filter: { combinator: 'and', rules: [{ field: 'management_note', operator: 'contains', value: 'secret' }] },
  });
  assert.equal(mgrOracle.status, 200);
  assert.equal(mgrOracle.body.total, 1);
});

test('saved views enforce personal isolation, team RBAC, and oracle checks on save', async () => {
  // Rep cannot create a team view.
  const repTeam = await api(USER.aoki, 'POST', '/views', {
    objectType: 'deal', name: 'Rep Shared', scope: 'team', filter: { combinator: 'and', rules: [] },
  });
  assert.equal(repTeam.status, 403);

  // Rep cannot save a personal view referencing management_note.
  const repBadSave = await api(USER.aoki, 'POST', '/views', {
    objectType: 'deal', name: 'Bad Oracle', scope: 'personal',
    filter: { combinator: 'and', rules: [{ field: 'management_note', operator: 'notNull' }] },
  });
  assert.equal(repBadSave.status, 403);

  // Rep creates a personal view -> invisible to another user.
  const personal = await api(USER.aoki, 'POST', '/views', {
    objectType: 'deal', name: 'My Open Deals', scope: 'personal',
    filter: { combinator: 'and', rules: [{ field: 'is_open', operator: '=', value: true }] },
    sort: { field: 'close_date', dir: 'asc' },
  });
  assert.equal(personal.status, 201);
  assert.equal((await api(USER.west, 'GET', '/views?objectType=deal')).body.items.length, 0);
  assert.equal((await api(USER.west, 'DELETE', `/views/${personal.body.id}`)).status, 404);

  // Manager creates a team view -> visible to tenant users, not deletable by rep.
  const team = await api(USER.east, 'POST', '/views', {
    objectType: 'deal', name: 'Team High Value', scope: 'team',
    filter: { combinator: 'and', rules: [{ field: 'amount', operator: '>=', value: 100000 }] },
  });
  assert.equal(team.status, 201);
  const aokiViews = (await api(USER.aoki, 'GET', '/views?objectType=deal')).body.items as any[];
  assert.ok(aokiViews.some((v) => v.id === team.body.id));
  assert.equal((await api(USER.aoki, 'DELETE', `/views/${team.body.id}`)).status, 403);
  assert.equal((await api(USER.director, 'DELETE', `/views/${team.body.id}`)).status, 200);
});

test('bulk deal edit enforces visibility, lost reason, archives cleanly, and audits', async () => {
  const aokiDeals = (await api(USER.aoki, 'GET', '/deals')).body.filter((d: any) => d.is_open);
  const westDeals = (await api(USER.west, 'GET', '/deals')).body.filter((d: any) => d.is_open);
  assert.ok(aokiDeals.length >= 1 && westDeals.length >= 1);

  // Bulk update with mixed visible + invisible deal: visible succeeds, invisible returns 404 failure.
  const upd = await api(USER.aoki, 'POST', '/deals/bulk', {
    ids: [aokiDeals[0].id, westDeals[0].id],
    action: 'update',
    patch: { nextStep: 'Bulk updated step' },
  });
  assert.equal(upd.status, 200);
  assert.deepEqual(upd.body.updated, [aokiDeals[0].id]);
  assert.equal(upd.body.failed.length, 1);
  assert.equal(upd.body.failed[0].id, westDeals[0].id);

  // Lost without lostReason fails validation per deal.
  const badLost = await api(USER.aoki, 'POST', '/deals/bulk', {
    ids: [aokiDeals[0].id],
    action: 'update',
    patch: { stage: 'lost' },
  });
  assert.equal(badLost.body.updated.length, 0);
  assert.equal(badLost.body.failed.length, 1);

  // Bulk update rejects stale version when caller supplies versions map.
  const stale = await api(USER.aoki, 'POST', '/deals/bulk', {
    ids: [aokiDeals[0].id],
    versions: { [aokiDeals[0].id]: 99999 },
    action: 'update',
    patch: { nextStep: 'Should conflict' },
  });
  assert.equal(stale.body.updated.length, 0);
  assert.equal(stale.body.failed[0].code, 'STALE_DEAL_VERSION');

  // Bulk archive removes deal from visible list and writes audit.
  const arch = await api(USER.aoki, 'POST', '/deals/bulk', {
    ids: [aokiDeals[0].id],
    action: 'archive',
  });
  assert.equal(arch.status, 200);
  assert.deepEqual(arch.body.updated, [aokiDeals[0].id]);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${aokiDeals[0].id}`)).status, 404);

  const audits = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action in ('deal.bulk_update', 'deal.bulk_archive')",
    [TENANT],
  )))).rows[0].n;
  assert.ok(audits >= 2);
});

test('views/query supports account, lead, contact, and task pagination and enforces UUID filter validation', async () => {
  for (const objectType of ['account', 'lead', 'contact', 'task'] as const) {
    const res = await api(USER.east, 'POST', '/views/query', { objectType, page: 1, pageSize: 10 });
    assert.equal(res.status, 200, `${objectType} query failed`);
    assert.ok(Array.isArray(res.body.items));
    assert.equal(typeof res.body.total, 'number');
  }

  // UUID field rejects 'contains' and non-UUID values cleanly with 422.
  const badOp = await api(USER.east, 'POST', '/views/query', {
    objectType: 'deal',
    filter: { combinator: 'and', rules: [{ field: 'owner_id', operator: 'contains', value: 'abc' }] },
  });
  assert.equal(badOp.status, 422);
  const badUuid = await api(USER.east, 'POST', '/views/query', {
    objectType: 'deal',
    filter: { combinator: 'and', rules: [{ field: 'owner_id', operator: '=', value: 'not-a-uuid' }] },
  });
  assert.equal(badUuid.status, 422);

  // Valid UUID 'in' filter succeeds.
  const goodUuid = await api(USER.east, 'POST', '/views/query', {
    objectType: 'deal',
    filter: { combinator: 'and', rules: [{ field: 'owner_id', operator: 'in', value: [USER.aoki] }] },
  });
  assert.equal(goodUuid.status, 200);

  // Saved view PATCH updates name and enforces oracle check.
  const v = await api(USER.aoki, 'POST', '/views', { objectType: 'deal', name: 'Orig', scope: 'personal', filter: { combinator: 'and', rules: [] } });
  assert.equal(v.status, 201);
  const p = await api(USER.aoki, 'PATCH', `/views/${v.body.id}`, { name: 'Renamed' });
  assert.equal(p.status, 200);
  assert.equal(p.body.name, 'Renamed');
  assert.equal((await api(USER.aoki, 'PATCH', `/views/${v.body.id}`, {
    filter: { combinator: 'and', rules: [{ field: 'management_note', operator: 'notNull' }] },
  })).status, 403);
});
