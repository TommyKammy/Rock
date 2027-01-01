import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_contact_roles_hierarchy';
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

test('deal contact roles CRUD enforces deal & contact visibility and primary uniqueness', async () => {
  const aokiDeals = (await api(USER.aoki, 'GET', '/deals')).body as any[];
  const deal = aokiDeals[0];
  const aokiContacts = (await api(USER.aoki, 'GET', '/contacts')).body as any[];
  const westContacts = (await api(USER.west, 'GET', '/contacts')).body as any[];
  assert.ok(aokiContacts.length >= 2 || westContacts.length >= 1);

  // Create a second visible contact on deal's account for aoki.
  const c1 = (await api(USER.aoki, 'POST', '/contacts', {
    accountId: deal.account_id, name: '決裁者A', email: 'dm@example.test', title: '部長',
  })).body;
  const c2 = (await api(USER.aoki, 'POST', '/contacts', {
    accountId: deal.account_id, name: '推進者B', email: 'champ@example.test', title: '課長',
  })).body;

  // Register c1 as primary decision_maker, then c2 as primary champion -> c1 demoted.
  let token = (await api(USER.aoki, 'GET', `/deals/${deal.id}/contacts`)).body.contactRolesToken as string;
  assert.ok(token);
  const r1 = await api(USER.aoki, 'POST', `/deals/${deal.id}/contacts`, {
    contactId: c1.id, role: 'decision_maker', isPrimary: true, note: '最終承認', contactRolesToken: token,
  });
  assert.equal(r1.status, 201);
  assert.equal(r1.body.isPrimary, true);
  token = r1.body.contactRolesToken;

  const r2 = await api(USER.aoki, 'POST', `/deals/${deal.id}/contacts`, {
    contactId: c2.id, role: 'champion', isPrimary: true, note: '現場推進', contactRolesToken: token,
  });
  assert.equal(r2.status, 201);
  token = r2.body.contactRolesToken;

  const list = (await api(USER.aoki, 'GET', `/deals/${deal.id}/contacts`)).body.items as any[];
  assert.equal(list.length, 2);
  assert.equal(list.find((x) => x.contactId === c1.id)?.isPrimary, false);
  assert.equal(list.find((x) => x.contactId === c2.id)?.isPrimary, true);

  // Deal event body must NOT persist contact PII names (timeline visibility parity).
  const roleEvents = (await db.read((q) => q(
    "select body from rock.deal_event where deal_id = $1 and kind = 'contact'",
    [deal.id],
  ))).rows.map((r) => String(r.body));
  assert.ok(roleEvents.every((b) => !b.includes('決裁者A') && !b.includes('推進者B')), `event leaked contact name: ${roleEvents.join(', ')}`);

  // Invisible contact rejected with 404; invisible deal rejected with 404.
  if (westContacts[0]) {
    assert.equal((await api(USER.aoki, 'POST', `/deals/${deal.id}/contacts`, {
      contactId: westContacts[0].id, role: 'influencer', contactRolesToken: token,
    })).status, 404);
  }
  assert.equal((await api(USER.west, 'GET', `/deals/${deal.id}/contacts`)).status, 404);

  // PATCH role & DELETE
  const p = await api(USER.aoki, 'PATCH', `/deals/${deal.id}/contacts/${c1.id}`, { role: 'procurement', note: '法務確認', contactRolesToken: token });
  assert.equal(p.status, 200);
  assert.equal(p.body.role, 'procurement');
  token = p.body.contactRolesToken;
  assert.equal((await api(USER.aoki, 'DELETE', `/deals/${deal.id}/contacts/${c1.id}`, { contactRolesToken: token })).status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}/contacts`)).body.items.length, 1);
});

test('account hierarchy enforces cycle detection (self, 2-hop, 3-hop) and computes visible-deal rollups', async () => {
  const a = (await api(USER.east, 'POST', '/accounts', { name: '親ホールディングス' })).body;
  const b = (await api(USER.east, 'POST', '/accounts', { name: '子会社B', parentAccountId: a.id })).body;
  const c = (await api(USER.east, 'POST', '/accounts', { name: '孫会社C', parentAccountId: b.id })).body;
  assert.equal(b.parent_account_id, a.id);
  assert.equal(c.parent_account_id, b.id);

  // Self cycle
  assert.equal((await api(USER.east, 'PATCH', `/accounts/${a.id}`, { version: a.version, parentAccountId: a.id })).status, 422);
  // 2-hop cycle: A -> B -> A
  const twoHop = await api(USER.east, 'PATCH', `/accounts/${a.id}`, { version: a.version, parentAccountId: b.id });
  assert.equal(twoHop.status, 422);
  assert.equal(twoHop.body.code, 'ACCOUNT_HIERARCHY_CYCLE');
  // 3-hop cycle: A -> C -> B -> A
  const threeHop = await api(USER.east, 'PATCH', `/accounts/${a.id}`, { version: a.version, parentAccountId: c.id });
  assert.equal(threeHop.status, 422);
  assert.equal(threeHop.body.code, 'ACCOUNT_HIERARCHY_CYCLE');

  // Create deals under child (east) and grandchild (west, invisible to aoki/east)
  await api(USER.east, 'POST', '/deals', {
    accountId: b.id, name: 'Child East Deal', stage: 'proposal', amount: 500000, closeDate: '2027-06-30',
  });
  await api(USER.west, 'POST', '/deals', {
    accountId: c.id, name: 'Grandchild West Deal', stage: 'proposal', amount: 900000, closeDate: '2027-06-30',
  });

  // East sees only their own visible child deal (500,000), NOT west's grandchild deal (900,000).
  const eastHier = (await api(USER.east, 'GET', `/accounts/${a.id}/hierarchy`)).body;
  assert.equal(eastHier.children.length, 1);
  assert.equal(eastHier.rollup.descendantCount, 2);
  assert.equal(eastHier.rollup.openCount, 1);
  assert.equal(eastHier.rollup.openAmount, 500000);

  // Director sees both visible deals (1,400,000).
  const dirHier = (await api(USER.director, 'GET', `/accounts/${a.id}/hierarchy`)).body;
  assert.equal(dirHier.rollup.openCount, 2);
  assert.equal(dirHier.rollup.openAmount, 1400000);

  // Concurrent cycle race: parallel X -> Y and Y -> X must not both succeed.
  const x = (await api(USER.east, 'POST', '/accounts', { name: '並行X' })).body;
  const y = (await api(USER.east, 'POST', '/accounts', { name: '並行Y' })).body;
  const [rx, ry] = await Promise.all([
    api(USER.east, 'PATCH', `/accounts/${x.id}`, { version: x.version, parentAccountId: y.id }),
    api(USER.east, 'PATCH', `/accounts/${y.id}`, { version: y.version, parentAccountId: x.id }),
  ]);
  const okCount = [rx, ry].filter((r) => r.status === 200).length;
  const cycleCount = [rx, ry].filter((r) => r.status === 422 && r.body.code === 'ACCOUNT_HIERARCHY_CYCLE').length;
  assert.equal(okCount, 1);
  assert.equal(cycleCount, 1);
});
