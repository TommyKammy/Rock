import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { listStandardObjects } from '../src/object-registry.ts';

const DB = 'rock_mvp_test_step3a';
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
  return { status: res.status, body: (await res.json()) as any };
}

test('object registry includes case', () => {
  assert.ok(listStandardObjects().some((o) => o.key === 'case'));
});

test('case CRUD, CAPA/RMA fields, status transitions, overdue filter, and events timeline', async () => {
  const acc = (await api(USER.aoki, 'GET', '/accounts')).body[0];
  const created = await api(USER.aoki, 'POST', '/cases', {
    accountId: acc.id,
    subject: '異音発生による点検依頼',
    description: '導入機器から異音が発生',
    category: 'defect',
    priority: 'high',
    dueAt: '2026-12-01',
    rmaNumber: 'RMA-2026-001',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, 'new');
  assert.equal(created.body.is_overdue, true);
  assert.equal(created.body.rma_number, 'RMA-2026-001');
  assert.equal(created.body.events.length, 1);
  assert.equal(created.body.events[0].kind, 'created');

  // Overdue filter finds it
  const overdueList = await api(USER.aoki, 'GET', '/cases?overdue=1');
  assert.equal(overdueList.status, 200);
  assert.ok(overdueList.body.some((cs: any) => cs.id === created.body.id));

  // Optimistic lock conflict on stale version
  const stale = await api(USER.aoki, 'PATCH', `/cases/${created.body.id}`, {
    version: created.body.version + 10, subject: 'stale',
  });
  assert.equal(stale.status, 409);

  // Add customer reply event
  const ev = await api(USER.aoki, 'POST', `/cases/${created.body.id}/events`, {
    kind: 'customer_reply', body: '代替機送付の日程を顧客へ案内しました。',
  });
  assert.equal(ev.status, 201);
  assert.equal(ev.body.kind, 'customer_reply');

  // Update CAPA and transition to resolved
  const resolved = await api(USER.aoki, 'PATCH', `/cases/${created.body.id}`, {
    version: created.body.version,
    status: 'resolved',
    rootCause: 'ベアリング摩耗',
    correctiveAction: '部品交換および検査手順の強化',
    actionDueDate: '2027-01-15',
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.status, 'resolved');
  assert.equal(resolved.body.is_overdue, false);
  assert.ok(resolved.body.resolved_at);
  assert.equal(resolved.body.closed_at, null);
  assert.equal(resolved.body.root_cause, 'ベアリング摩耗');

  // Transition to closed sets closed_at
  const closed = await api(USER.aoki, 'PATCH', `/cases/${created.body.id}`, {
    version: resolved.body.version, status: 'closed',
  });
  assert.equal(closed.status, 200);
  assert.ok(closed.body.closed_at);
  assert.ok(closed.body.events.some((e: any) => e.kind === 'status_change' && e.new_value === 'closed'));
});

test('case Layer-1 RBAC, Layer-2 shared contract visibility, and case_assigned notification live visibility', async () => {
  const acc = (await api(USER.aoki, 'GET', '/accounts')).body[0];
  const deal = await api(USER.aoki, 'POST', '/deals', {
    accountId: acc.id, name: 'ケース共有検証商談', stage: 'proposal', amount: 100000, closeDate: '2027-08-01',
  });
  const contract = await api(USER.aoki, 'POST', '/contracts', {
    accountId: acc.id, dealId: deal.body.id, title: 'ケース共有検証契約',
    startDate: '2027-01-01', endDate: '2027-12-31', totalAmount: 100000,
  });
  assert.equal(contract.status, 201);

  const cs = await api(USER.aoki, 'POST', '/cases', {
    accountId: acc.id, contractId: contract.body.id, subject: '保守窓口クレーム', category: 'complaint', priority: 'urgent',
  });
  assert.equal(cs.status, 201);

  // Rep cannot reassign owner_id
  const denyOwner = await api(USER.aoki, 'PATCH', `/cases/${cs.body.id}`, {
    version: cs.body.version, ownerId: USER.hayase,
  });
  assert.equal(denyOwner.status, 422);
  assert.equal(denyOwner.body.code, 'FIELD_NOT_ALLOWED');

  // Another branch rep (hayase) cannot see case before deal sharing
  assert.equal((await api(USER.hayase, 'GET', `/cases/${cs.body.id}`)).status, 404);

  // Share deal read-only with hayase -> can read case, cannot write
  assert.equal((await api(USER.aoki, 'POST', `/deals/${deal.body.id}/team`, { userId: USER.hayase, accessLevel: 'read' })).status, 201);
  assert.equal((await api(USER.hayase, 'GET', `/cases/${cs.body.id}`)).status, 200);
  assert.equal((await api(USER.hayase, 'PATCH', `/cases/${cs.body.id}`, { version: cs.body.version, subject: 'forbidden' })).status, 404);

  // Manager (director) creates a case assigned to hayase -> case_assigned notification emitted
  const assigned = await api(USER.director, 'POST', '/cases', {
    accountId: acc.id, subject: '割当テストケース', ownerId: USER.hayase, category: 'inquiry',
  });
  assert.equal(assigned.status, 201);
  const notifsBefore = await api(USER.hayase, 'GET', '/notifications?limit=50');
  assert.ok(notifsBefore.body.items.some((n: any) => n.kind === 'case_assigned' && n.link_id === assigned.body.id));

  // Archiving the assigned case hides its notification via live visibility check
  assert.equal((await api(USER.hayase, 'POST', `/cases/${assigned.body.id}/archive`, { version: assigned.body.version })).status, 200);
  const notifsAfter = await api(USER.hayase, 'GET', '/notifications?limit=50');
  assert.equal(notifsAfter.body.items.some((n: any) => n.link_id === assigned.body.id), false);

  // Write-shared caller unlinking the contract commits cleanly without rolling back on post-update visibility check
  const dealW = await api(USER.aoki, 'POST', '/deals', {
    accountId: acc.id, name: '契約解除テスト商談', stage: 'proposal', amount: 50000, closeDate: '2027-09-01',
  });
  const contractW = await api(USER.aoki, 'POST', '/contracts', {
    accountId: acc.id, dealId: dealW.body.id, title: '契約解除テスト契約',
    startDate: '2027-01-01', endDate: '2027-12-31', totalAmount: 50000,
  });
  const csW = await api(USER.aoki, 'POST', '/cases', {
    accountId: acc.id, contractId: contractW.body.id, subject: '契約紐付解除検証ケース',
  });
  assert.equal((await api(USER.aoki, 'POST', `/deals/${dealW.body.id}/team`, { userId: USER.hayase, accessLevel: 'write' })).status, 201);
  const unlinkRes = await api(USER.hayase, 'PATCH', `/cases/${csW.body.id}`, {
    version: csW.body.version, contractId: null,
  });
  assert.equal(unlinkRes.status, 200);
  assert.equal(unlinkRes.body.visible, false);
  assert.equal((await api(USER.hayase, 'GET', `/cases/${csW.body.id}`)).status, 404);
  const aokiReload = await api(USER.aoki, 'GET', `/cases/${csW.body.id}`);
  assert.equal(aokiReload.status, 200);
  assert.equal(aokiReload.body.contract_id, null);

  // Hidden contact name is masked on shared case; account/contact merges reparent case references
  const ct1 = await api(USER.aoki, 'POST', '/contacts', { accountId: acc.id, name: '非公開担当者A', email: 'ct-a@example.test' });
  const ct2 = await api(USER.aoki, 'POST', '/contacts', { accountId: acc.id, name: '非公開担当者B', email: 'ct-b@example.test' });
  const dealC = await api(USER.aoki, 'POST', '/deals', {
    accountId: acc.id, name: '連絡先非表示検証商談', stage: 'proposal', amount: 10000, closeDate: '2027-10-01',
  });
  const contractC = await api(USER.aoki, 'POST', '/contracts', {
    accountId: acc.id, dealId: dealC.body.id, title: '連絡先非表示検証契約',
    startDate: '2027-01-01', endDate: '2027-12-31', totalAmount: 10000,
  });
  const csC = await api(USER.aoki, 'POST', '/cases', {
    accountId: acc.id, contactId: ct2.body.id, contractId: contractC.body.id, subject: '連絡先マスク確認',
  });
  assert.equal(csC.status, 201);
  assert.equal((await api(USER.aoki, 'POST', `/deals/${dealC.body.id}/team`, { userId: USER.hayase, accessLevel: 'read' })).status, 201);
  const aokiCaseView = await api(USER.aoki, 'GET', `/cases/${csC.body.id}`);
  assert.equal(aokiCaseView.body.contact_name, '非公開担当者B');
  const hayaseCaseView = await api(USER.hayase, 'GET', `/cases/${csC.body.id}`);
  assert.equal(hayaseCaseView.status, 200);
  assert.equal(hayaseCaseView.body.contact_name, null);

  // Merge duplicate contact ct2 -> ct1 updates case.contact_id
  const mergeContact = await api(USER.director, 'POST', '/duplicates/merge', {
    entity: 'contact', primaryId: ct1.body.id, duplicateIds: [ct2.body.id],
  });
  assert.equal(mergeContact.status, 200);
  assert.equal((await api(USER.aoki, 'GET', `/cases/${csC.body.id}`)).body.contact_id, ct1.body.id);

  // Merge duplicate account into another account updates case.account_id
  const acc2 = await api(USER.director, 'POST', '/accounts', { name: '統合先テスト取引先' });
  assert.equal(acc2.status, 201);
  const dupAcc = await api(USER.director, 'POST', '/accounts', { name: '統合元テスト取引先' });
  assert.equal(dupAcc.status, 201);
  const csAcc = await api(USER.director, 'POST', '/cases', { accountId: dupAcc.body.id, subject: '取引先統合テストケース' });
  assert.equal(csAcc.status, 201);
  const mergeAccount = await api(USER.director, 'POST', '/duplicates/merge', {
    entity: 'account', primaryId: acc2.body.id, duplicateIds: [dupAcc.body.id],
  });
  assert.equal(mergeAccount.status, 200);
  assert.equal((await api(USER.director, 'GET', `/cases/${csAcc.body.id}`)).body.account_id, acc2.body.id);
});
