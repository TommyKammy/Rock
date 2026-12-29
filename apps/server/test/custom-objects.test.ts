import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_custom_objects';
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy();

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

test('custom objects enforce admin DDL, standard key collision guard, formula cycle guard, lookup visibility, and owner_hierarchy records', async () => {
  // Non-admin cannot create custom objects.
  assert.equal((await api(USER.aoki, 'POST', '/custom-objects', { key: 'project', label: 'プロジェクト' })).status, 403);

  // Reserved/standard key rejected.
  assert.equal((await api(USER.director, 'POST', '/custom-objects', { key: 'deal', label: '商談重複' })).status, 422);

  // Create custom object `project`.
  const obj = await api(USER.director, 'POST', '/custom-objects', {
    key: 'project',
    label: '導入プロジェクト',
    pluralLabel: '導入プロジェクト一覧',
    visibilityScope: 'owner_hierarchy',
  });
  assert.equal(obj.status, 201);
  assert.equal(obj.body.key, 'project');

  // Add numeric, select, lookup_account, lookup_deal, and formula fields.
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', { key: 'budget', label: '予算', type: 'number', required: true })).status, 201);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', { key: 'spent', label: '実績', type: 'number' })).status, 201);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', { key: 'status', label: '状況', type: 'select', options: ['計画', '進行中', '完了'] })).status, 201);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', { key: 'account', label: '取引先', type: 'lookup_account' })).status, 201);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', { key: 'deal', label: '商談', type: 'lookup_deal' })).status, 201);

  const formulaField = await api(USER.director, 'POST', '/custom-objects/project/fields', {
    key: 'remaining',
    label: '残予算',
    type: 'formula',
    formulaReturnType: 'number',
    formulaExpr: 'record.budget - record.spent',
  });
  assert.equal(formulaField.status, 201);

  // Formula self-reference, formula-to-formula reference, bracket syntax, and comprehensions rejected.
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', {
    key: 'bad_self', label: '自己参照', type: 'formula', formulaReturnType: 'number', formulaExpr: 'record.bad_self + 1',
  })).status, 422);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', {
    key: 'bad_chain', label: '循環参照', type: 'formula', formulaReturnType: 'number', formulaExpr: 'record.remaining * 2',
  })).status, 422);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', {
    key: 'bad_bracket', label: 'ブラケット参照', type: 'formula', formulaReturnType: 'number', formulaExpr: 'record["remaining"] + 1',
  })).status, 422);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', {
    key: 'bad_macro', label: 'マクロ', type: 'formula', formulaReturnType: 'boolean', formulaExpr: '[1,2].exists(x, x > 1)',
  })).status, 422);

  // Formula preview works without saving.
  const preview = await api(USER.director, 'POST', '/custom-objects/project/formula-preview', {
    formulaExpr: 'record.budget - record.spent',
    formulaReturnType: 'number',
    sampleValues: { budget: 1000, spent: 350 },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.value, 650);

  // Pick a visible account + Aoki deal + Saegusa (invisible to Aoki) deal.
  const aokiDeal = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select id, account_id from rock.deal where tenant_id = $1 and owner_id = $2 and archived_at is null limit 1',
    [TENANT, USER.aoki],
  )))).rows[0];
  const saegusaDeal = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select id from rock.deal where tenant_id = $1 and owner_id = $2 and archived_at is null limit 1',
    [TENANT, USER.saegusa],
  )))).rows[0];
  assert.ok(aokiDeal && saegusaDeal);

  // Invisible lookup_deal rejected with 404.
  assert.equal((await api(USER.aoki, 'POST', '/custom-objects/project/records', {
    name: 'NG案件',
    values: { budget: 500, deal: saegusaDeal.id },
  })).status, 404);

  // Client cannot directly pass formula field value.
  assert.equal((await api(USER.aoki, 'POST', '/custom-objects/project/records', {
    name: 'NG数式指定',
    values: { budget: 500, remaining: 999 },
  })).status, 422);

  // Valid record created by Aoki -> formula computed server-side.
  const rec = await api(USER.aoki, 'POST', '/custom-objects/project/records', {
    name: 'CRM導入PJ',
    values: { budget: 1000, spent: 250, status: '進行中', account: aokiDeal.account_id, deal: aokiDeal.id },
  });
  assert.equal(rec.status, 201);
  assert.equal(rec.body.computed.remaining, 750);

  // Other rep (hayase) cannot see Aoki's record under owner_hierarchy.
  assert.equal((await api(USER.hayase, 'GET', `/custom-objects/project/records/${rec.body.id}`)).status, 404);
  const hayaseList = await api(USER.hayase, 'GET', '/custom-objects/project/records');
  assert.equal(hayaseList.body.items.length, 0);

  // Manager (east) and admin can see it; optimistic version CAS enforced.
  assert.equal((await api(USER.east, 'GET', `/custom-objects/project/records/${rec.body.id}`)).status, 200);
  const updated = await api(USER.aoki, 'PATCH', `/custom-objects/project/records/${rec.body.id}`, {
    version: 1,
    values: { spent: 400 },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.version, 2);
  assert.equal(updated.body.computed.remaining, 600);
  assert.equal((await api(USER.aoki, 'PATCH', `/custom-objects/project/records/${rec.body.id}`, { version: 1, name: 'Stale' })).status, 409);

  // Division by zero (including double/double) fails softly to null + error code without crashing record reads.
  assert.equal((await api(USER.director, 'POST', '/custom-objects/project/fields', {
    key: 'ratio', label: '比率', type: 'formula', formulaReturnType: 'number', formulaExpr: '1.5 / 0.0',
  })).status, 201);
  const reread = await api(USER.aoki, 'GET', `/custom-objects/project/records/${rec.body.id}`);
  assert.equal(reread.status, 200);
  assert.equal(reread.body.computed.ratio, null);
  assert.equal(reread.body.computedErrors.ratio, 'FORMULA_EVAL_ERROR');

  // tenant_wide custom object masks invisible lookup_deal IDs on read and in formulas.
  assert.equal((await api(USER.director, 'POST', '/custom-objects', {
    key: 'shared_note', label: '共有メモ', visibilityScope: 'tenant_wide',
  })).status, 201);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/shared_note/fields', { key: 'deal', label: '商談', type: 'lookup_deal' })).status, 201);
  assert.equal((await api(USER.director, 'POST', '/custom-objects/shared_note/fields', {
    key: 'deal_ref', label: '参照商談', type: 'formula', formulaReturnType: 'text', formulaExpr: 'record.deal',
  })).status, 201);
  const sharedRec = await api(USER.aoki, 'POST', '/custom-objects/shared_note/records', {
    name: '共有レコード',
    values: { deal: aokiDeal.id },
  });
  assert.equal(sharedRec.status, 201);
  const hayaseShared = await api(USER.hayase, 'GET', `/custom-objects/shared_note/records/${sharedRec.body.id}`);
  assert.equal(hayaseShared.status, 200);
  assert.equal('deal' in hayaseShared.body.values, false, 'invisible lookup_deal must be stripped on read');
  assert.equal(hayaseShared.body.computed.deal_ref, '', 'invisible lookup_deal must not leak via formula');

  // Deleting a field strips stored values so recreating the same key does not resurface stale data.
  const tempField = await api(USER.director, 'POST', '/custom-objects/project/fields', {
    key: 'legacy_tag', label: '旧タグ', type: 'text',
  });
  assert.equal(tempField.status, 201);
  const taggedRec = await api(USER.aoki, 'PATCH', `/custom-objects/project/records/${rec.body.id}`, {
    version: 2,
    values: { legacy_tag: 'stale-secret' },
  });
  assert.equal(taggedRec.status, 200);
  assert.equal(taggedRec.body.values.legacy_tag, 'stale-secret');
  assert.equal((await api(USER.director, 'DELETE', `/custom-objects/project/fields/${tempField.body.id}`)).status, 200);
  const recreatedField = await api(USER.director, 'POST', '/custom-objects/project/fields', {
    key: 'legacy_tag', label: '新タグ', type: 'text',
  });
  assert.equal(recreatedField.status, 201);
  const afterReuse = await api(USER.aoki, 'GET', `/custom-objects/project/records/${rec.body.id}`);
  assert.equal(afterReuse.status, 200);
  assert.equal('legacy_tag' in afterReuse.body.values, false, 'reused field key must not resurrect deleted values');

  // Pagination offset & hasMore work cleanly.
  const rec2 = await api(USER.aoki, 'POST', '/custom-objects/project/records', {
    name: 'CRM導入PJ 2',
    values: { budget: 2000 },
  });
  assert.equal(rec2.status, 201);
  const page1 = await api(USER.aoki, 'GET', '/custom-objects/project/records?limit=1&offset=0');
  assert.equal(page1.status, 200);
  assert.equal(page1.body.items.length, 1);
  assert.equal(page1.body.hasMore, true);
  const page2 = await api(USER.aoki, 'GET', '/custom-objects/project/records?limit=1&offset=1');
  assert.equal(page2.status, 200);
  assert.equal(page2.body.items.length, 1);
  assert.notEqual(page1.body.items[0].id, page2.body.items[0].id);
  assert.equal(page2.body.hasMore, false);

  // Field reactivation must succeed even when 20 active custom objects exist.
  const disabledField = await api(USER.director, 'PATCH', `/custom-objects/project/fields/${recreatedField.body.id}`, {
    revision: 1,
    active: false,
  });
  assert.equal(disabledField.status, 200);
  // Already have 2 active objects (`project`, `shared_note`); add 18 more to hit MAX_OBJECTS_PER_TENANT = 20.
  for (let i = 1; i <= 18; i++) {
    const extra = await api(USER.director, 'POST', '/custom-objects', {
      key: `cap_obj_${i}`,
      label: `上限${i}`,
    });
    assert.equal(extra.status, 201);
  }
  const reactivated = await api(USER.director, 'PATCH', `/custom-objects/project/fields/${recreatedField.body.id}`, {
    revision: 2,
    active: true,
  });
  assert.equal(reactivated.status, 200);
  assert.equal(reactivated.body.active, true);

  // Archive record.
  assert.equal((await api(USER.aoki, 'POST', `/custom-objects/project/records/${rec.body.id}/archive`, { version: 3 })).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/custom-objects/project/records/${rec.body.id}`)).status, 404);
});
