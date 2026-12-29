import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_page_layouts';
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

test('page layouts enforce admin writes, validation, custom object existence, optimistic revision, and delete reset', async () => {
  assert.equal((await api(USER.aoki, 'PUT', '/page-layouts/deal', {
    sections: [{ id: 'main', title: '基本情報', columns: 2, fields: ['name', 'amount'] }],
  })).status, 403);

  // Unknown custom object rejected.
  assert.equal((await api(USER.director, 'PUT', '/page-layouts/custom:missing', {
    sections: [{ id: 'main', title: '基本', columns: 1, fields: ['name'] }],
  })).status, 404);

  // Duplicate section IDs rejected.
  assert.equal((await api(USER.director, 'PUT', '/page-layouts/deal', {
    sections: [
      { id: 'dup', title: 'A', columns: 1, fields: ['name'] },
      { id: 'dup', title: 'B', columns: 2, fields: ['amount'] },
    ],
  })).status, 422);

  // Admin upserts standard deal layout.
  const created = await api(USER.director, 'PUT', '/page-layouts/deal', {
    name: '商談標準',
    sections: [
      { id: 'basic', title: '基本情報', columns: 2, fields: ['name', 'amount', 'close_date'] },
      { id: 'next', title: 'アクション', columns: 1, fields: ['next_step'] },
    ],
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.revision, 1);

  // Rep can read layout.
  const list = await api(USER.aoki, 'GET', '/page-layouts?objectKey=deal');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0].sections.length, 2);

  // Stale expectedRevision rejected with 409.
  const updated = await api(USER.director, 'PUT', '/page-layouts/deal', {
    expectedRevision: 1,
    sections: [{ id: 'basic', title: '基本', columns: 2, fields: ['name', 'amount'] }],
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.revision, 2);
  assert.equal((await api(USER.director, 'PUT', '/page-layouts/deal', {
    expectedRevision: 1,
    sections: [{ id: 'basic', title: '旧', columns: 1, fields: ['name'] }],
  })).status, 409);

  // Delete reverts to default.
  assert.equal((await api(USER.director, 'DELETE', '/page-layouts/deal')).status, 200);
  assert.equal((await api(USER.aoki, 'GET', '/page-layouts?objectKey=deal')).body.items.length, 0);
});
