import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { processContractRenewalAlerts } from '../src/modules/contracts.ts';
import { listStandardObjects } from '../src/object-registry.ts';

const DB = 'rock_mvp_test_step2c';
process.env.ROCK_DB = DB;
process.env.ROCK_APPROVAL_ENGINE = 'host';
process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';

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

test('standard object registry includes contract and installed_asset', () => {
  const keys = listStandardObjects().map((o) => o.key);
  assert.ok(keys.includes('contract'));
  assert.ok(keys.includes('installed_asset'));
});

test('create contract from confirmed quote snapshots lines/hash and optionally creates installed assets', async () => {
  const prod = await api(USER.director, 'POST', '/products', {
    code: 'CT-PROD-01', name: '年間サブスク製品', unitPrice: 120000, costPrice: 40000, defaultTaxRate: 10, billingCycle: 'annual',
  });
  assert.equal(prod.status, 201);

  const acc = (await api(USER.aoki, 'GET', '/accounts')).body[0];
  const deal = await api(USER.aoki, 'POST', '/deals', {
    accountId: acc.id, name: '契約化検証商談', stage: 'negotiation', amount: 120000, closeDate: '2027-06-30',
  });
  assert.equal(deal.status, 201);

  // Draft quote cannot be converted to contract
  const draftQuote = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.body.id, title: '下書き見積', lines: [{ productId: prod.body.id, quantity: 2 }],
  });
  assert.equal(draftQuote.status, 201);
  const rejectDraft = await api(USER.aoki, 'POST', '/contracts', {
    fromQuoteId: draftQuote.body.id, startDate: '2027-01-01', endDate: '2027-12-31',
  });
  assert.equal(rejectDraft.status, 422);

  // Confirm quote and convert with createAssets: true
  const confirmed = await api(USER.aoki, 'POST', `/quotes/${draftQuote.body.id}/confirm`, { version: draftQuote.body.version });
  assert.equal(confirmed.status, 200);

  const contract = await api(USER.aoki, 'POST', '/contracts', {
    fromQuoteId: draftQuote.body.id,
    createAssets: true,
    startDate: '2027-01-01',
    endDate: '2027-12-31',
    autoRenew: true,
    renewalNoticeDays: 30,
  });
  assert.equal(contract.status, 201);
  assert.equal(contract.body.source_quote_id, draftQuote.body.id);
  assert.equal(contract.body.source_quote_revision, confirmed.body.content_revision);
  assert.equal('source_quote_hash' in contract.body, false);
  const mgrContract = await api(USER.east, 'GET', `/contracts/${contract.body.id}`);
  assert.equal(mgrContract.status, 200);
  assert.ok(mgrContract.body.source_quote_hash);
  assert.equal(contract.body.total_amount, 240000);
  assert.equal(contract.body.billing_cycle, 'annual');
  assert.equal(contract.body.lines.length, 1);
  assert.equal(contract.body.lines[0].unit_price, 120000);
  assert.equal(contract.body.lines[0].quantity, 2);
  assert.equal(contract.body.assets.length, 1);
  assert.equal(contract.body.assets[0].product_id, prod.body.id);
  assert.equal(contract.body.assets[0].quantity, 2);

  // Optimistic locking on update
  const stale = await api(USER.aoki, 'PATCH', `/contracts/${contract.body.id}`, {
    version: contract.body.version + 99, title: 'stale',
  });
  assert.equal(stale.status, 409);

  // Renew contract: old becomes renewed, new is active with copied lines
  const renewed = await api(USER.aoki, 'POST', `/contracts/${contract.body.id}/renew`, {
    version: contract.body.version,
  });
  assert.equal(renewed.status, 201);
  assert.equal(renewed.body.start_date, '2028-01-01');
  assert.equal(renewed.body.end_date, '2028-12-31');
  assert.equal(renewed.body.status, 'active');
  assert.equal(renewed.body.lines.length, 1);
  assert.equal(renewed.body.total_amount, 240000);

  const oldReloaded = await api(USER.aoki, 'GET', `/contracts/${contract.body.id}`);
  assert.equal(oldReloaded.status, 200);
  assert.equal(oldReloaded.body.status, 'renewed');
});

test('Layer-1 RBAC and Layer-2 visibility (including deal team sharing) for contracts and assets', async () => {
  const acc = (await api(USER.aoki, 'GET', '/accounts')).body[0];
  const deal = await api(USER.aoki, 'POST', '/deals', {
    accountId: acc.id, name: '共有検証商談', stage: 'proposal', amount: 50000, closeDate: '2027-07-01',
  });
  assert.equal(deal.status, 201);

  const c = await api(USER.aoki, 'POST', '/contracts', {
    accountId: acc.id, dealId: deal.body.id, title: '青木専用契約',
    startDate: '2027-01-01', endDate: '2027-12-31', totalAmount: 50000,
  });
  assert.equal(c.status, 201);

  const asset = await api(USER.aoki, 'POST', '/assets', {
    accountId: acc.id, contractId: c.body.id, name: '共有検証機器', serialNumber: 'SN-001', quantity: 1,
  });
  assert.equal(asset.status, 201);

  // Rep cannot reassign owner_id (AccessKit Layer-1 returns 422 FIELD_NOT_ALLOWED)
  const denyContractOwner = await api(USER.aoki, 'PATCH', `/contracts/${c.body.id}`, { version: c.body.version, ownerId: USER.hayase });
  assert.equal(denyContractOwner.status, 422);
  assert.equal(denyContractOwner.body.code, 'FIELD_NOT_ALLOWED');
  const denyAssetOwner = await api(USER.aoki, 'PATCH', `/assets/${asset.body.id}`, { version: asset.body.version, ownerId: USER.hayase });
  assert.equal(denyAssetOwner.status, 422);
  assert.equal(denyAssetOwner.body.code, 'FIELD_NOT_ALLOWED');

  // Another rep (hayase) in a different branch cannot see contract or asset
  assert.equal((await api(USER.hayase, 'GET', `/contracts/${c.body.id}`)).status, 404);
  assert.equal((await api(USER.hayase, 'GET', `/assets/${asset.body.id}`)).status, 404);

  // Share deal with hayase (read) -> hayase can read contract and linked asset, cannot write
  const shareRes = await api(USER.aoki, 'POST', `/deals/${deal.body.id}/team`, { userId: USER.hayase, accessLevel: 'read' });
  assert.equal(shareRes.status, 201);
  assert.equal((await api(USER.hayase, 'GET', `/contracts/${c.body.id}`)).status, 200);
  assert.equal((await api(USER.hayase, 'GET', `/assets/${asset.body.id}`)).status, 200);
  assert.equal((await api(USER.hayase, 'PATCH', `/contracts/${c.body.id}`, { version: c.body.version, title: 'forbidden' })).status, 404);
});

test('renewal alerts transition approaching/expired contracts idempotently and enforce admin-only manual run', async () => {
  const acc = (await api(USER.aoki, 'GET', '/accounts')).body[0];
  const approaching = await api(USER.aoki, 'POST', '/contracts', {
    accountId: acc.id, title: '更新間近契約', startDate: '2026-02-01', endDate: '2027-01-10',
    status: 'active', renewalNoticeDays: 30, totalAmount: 100000,
  });
  const expired = await api(USER.aoki, 'POST', '/contracts', {
    accountId: acc.id, title: '期限切れ契約', startDate: '2026-01-01', endDate: '2026-12-20',
    status: 'active', renewalNoticeDays: 30, totalAmount: 80000,
  });
  assert.equal(approaching.status, 201);
  assert.equal(expired.status, 201);

  // Non-admin manual run denied with 403 + denied audit
  assert.equal((await api(USER.east, 'POST', '/contracts/renewal-alerts/run', { today: '2026-12-28' })).status, 403);
  assert.equal((await api(USER.aoki, 'POST', '/contracts/renewal-alerts/run', { today: '2026-12-28' })).status, 403);
  const denied = await api(USER.director, 'GET', '/audit?action=contract.renewal_alerts_run&outcome=denied');
  assert.equal(denied.status, 200);
  assert.ok(denied.body.length >= 2);

  // First run transitions both contracts and creates 2 notifications
  const run1 = await api(USER.director, 'POST', '/contracts/renewal-alerts/run', { today: '2026-12-28' });
  assert.equal(run1.status, 200);
  assert.equal(run1.body.errors, 0);
  assert.equal(run1.body.transitioned, 2);
  assert.equal(run1.body.alertsSent, 2);

  assert.equal((await api(USER.aoki, 'GET', `/contracts/${approaching.body.id}`)).body.status, 'pending_renewal');
  assert.equal((await api(USER.aoki, 'GET', `/contracts/${expired.body.id}`)).body.status, 'expired');

  // Second run on the same day is idempotent (0 new transitions, 0 new alerts)
  const run2 = await processContractRenewalAlerts(db, { today: '2026-12-28' });
  assert.equal(run2.errors, 0);
  assert.equal(run2.transitioned, 0);
  assert.equal(run2.alertsSent, 0);

  // Owner sees contract_renewal notifications; archiving contract hides them via live visibility check
  const notifsBefore = await api(USER.aoki, 'GET', '/notifications?limit=50');
  const renewalNotifsBefore = notifsBefore.body.items.filter((n: any) => n.kind === 'contract_renewal');
  assert.ok(renewalNotifsBefore.some((n: any) => n.link_id === approaching.body.id));
  assert.ok(renewalNotifsBefore.some((n: any) => n.link_id === expired.body.id));

  const appReload = await api(USER.aoki, 'GET', `/contracts/${approaching.body.id}`);
  assert.equal((await api(USER.aoki, 'POST', `/contracts/${approaching.body.id}/archive`, { version: appReload.body.version })).status, 200);

  const notifsAfter = await api(USER.aoki, 'GET', '/notifications?limit=50');
  assert.equal(notifsAfter.body.items.some((n: any) => n.link_id === approaching.body.id), false);
});
