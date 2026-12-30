import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { validateApprovalConfig } from '../src/approval-config.ts';
import { quoteContentHash } from '../src/modules/commerce.ts';

const DB = 'rock_mvp_test_step2b';
process.env.ROCK_DB = DB;
process.env.ROCK_APPROVAL_ENGINE = 'host';
process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
delete process.env.ROCK_MIN_GROSS_MARGIN_BP;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  delete process.env.ROCK_MIN_GROSS_MARGIN_BP;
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

test('product cost_price and billing_cycle CRUD and Layer-1 cost visibility RBAC', async () => {
  const created = await api(USER.director, 'POST', '/products', {
    code: 'PB-TEST-01',
    name: '月額ライセンス製品',
    unitPrice: 100000,
    minUnitPrice: 80000,
    costPrice: 60000,
    defaultTaxRate: 10,
    billingCycle: 'monthly',
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.cost_price, 60000);
  assert.equal(created.body.min_unit_price, 80000);
  assert.equal(created.body.billing_cycle, 'monthly');

  // Manager and rep cannot create/update products
  assert.equal((await api(USER.east, 'PATCH', `/products/${created.body.id}`, { version: created.body.version, costPrice: 1000 })).status, 403);
  assert.equal((await api(USER.aoki, 'PATCH', `/products/${created.body.id}`, { version: created.body.version, costPrice: 1000 })).status, 403);

  // Rep cannot see cost_price on product list or detail, but can see min_unit_price
  const repList = await api(USER.aoki, 'GET', '/products');
  assert.equal(repList.status, 200);
  const repItem = repList.body.find((p: any) => p.id === created.body.id);
  assert.ok(repItem);
  assert.equal('cost_price' in repItem, false);
  assert.equal(repItem.min_unit_price, 80000);
  assert.equal(repItem.billing_cycle, 'monthly');

  const repDetail = await api(USER.aoki, 'GET', `/products/${created.body.id}`);
  assert.equal(repDetail.status, 200);
  assert.equal('cost_price' in repDetail.body, false);
  assert.equal(repDetail.body.min_unit_price, 80000);

  // Manager and admin CAN see cost_price
  const mgrDetail = await api(USER.east, 'GET', `/products/${created.body.id}`);
  assert.equal(mgrDetail.status, 200);
  assert.equal(mgrDetail.body.cost_price, 60000);
});

test('price book CRUD is admin-only with denied audit, and cheaper price book CANNOT bypass discount approval', async () => {
  // Non-admin writes denied and audited
  assert.equal((await api(USER.east, 'POST', '/price-books', { code: 'DENY-1', name: 'Denied' })).status, 403);
  assert.equal((await api(USER.aoki, 'POST', '/price-books', { code: 'DENY-2', name: 'Denied' })).status, 403);
  const deniedAudits = await api(USER.director, 'GET', '/audit?action=price_book.create&outcome=denied');
  assert.equal(deniedAudits.status, 200);
  assert.ok(deniedAudits.body.length >= 2);

  // Create product with base list price ¥100,000, minUnitPrice ¥80,000, cost ¥50,000
  const prod = await api(USER.director, 'POST', '/products', {
    code: 'PB-ANTI-BYPASS',
    name: '値引き回避検証製品',
    unitPrice: 100000,
    minUnitPrice: 80000,
    costPrice: 50000,
    defaultTaxRate: 10,
    billingCycle: 'annual',
  });
  assert.equal(prod.status, 201);

  // Create price book setting unit_price to ¥75,000 (25% below base list price)
  const pb = await api(USER.director, 'POST', '/price-books', {
    code: 'PARTNER-25OFF',
    name: 'パートナー25%OFF価格表',
    isDefault: true,
  });
  assert.equal(pb.status, 201);

  const entries = await api(USER.director, 'PUT', `/price-books/${pb.body.id}/entries`, {
    version: pb.body.version,
    entries: [{ productId: prod.body.id, unitPrice: 75000 }],
  });
  assert.equal(entries.status, 200);
  assert.equal(entries.body.version, pb.body.version + 1);
  assert.equal(entries.body.entries.length, 1);

  // Rep creates quote using price book with 0% extra discount: must STILL require approval!
  const deal = (await api(USER.aoki, 'GET', '/deals')).body.find((d: any) => d.is_open);
  assert.ok(deal);

  const quote = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    priceBookId: pb.body.id,
    title: '価格表回避テスト見積',
    lines: [{ productId: prod.body.id, quantity: 1 }],
  });
  assert.equal(quote.status, 201);
  assert.equal(quote.body.hash_version, 3);
  assert.equal(quote.body.subtotal, 100000);
  assert.equal(quote.body.total, 75000);
  assert.equal(quote.body.discount_total, 25000);
  assert.equal(quote.body.requires_approval, true);
  assert.ok(quote.body.approval_reasons.includes('discount_threshold'));
  assert.ok(quote.body.approval_reasons.includes('below_min_price'));
  assert.equal(quote.body.lines[0].base_list_unit_price, 100000);
  assert.equal(quote.body.lines[0].price_book_unit_price, 75000);
  assert.equal(quote.body.lines[0].min_unit_price, 80000);
  assert.equal(quote.body.lines[0].unit_price, 75000);
  assert.equal(quote.body.lines[0].billing_cycle, 'annual');

  // Cost/margin fields omitted for rep
  assert.equal('cost_total' in quote.body, false);
  assert.equal('cost_total_overflow' in quote.body, false);
  assert.equal('gross_profit' in quote.body, false);
  assert.equal('gross_margin_bp' in quote.body, false);
  assert.equal('cost_unit_price' in quote.body.lines[0], false);

  // Cannot confirm directly from draft without approval
  const directConfirm = await api(USER.aoki, 'POST', `/quotes/${quote.body.id}/confirm`, { version: quote.body.version });
  assert.equal(directConfirm.status, 422);

  // Manager CAN see cost/margin fields on quote detail and list
  const mgrQuote = await api(USER.east, 'GET', `/quotes/${quote.body.id}`);
  assert.equal(mgrQuote.status, 200);
  assert.equal(mgrQuote.body.cost_total, 50000);
  assert.equal(mgrQuote.body.cost_total_overflow, false);
  assert.equal(mgrQuote.body.gross_profit, 25000);
  assert.equal(mgrQuote.body.gross_margin_bp, 3333);
  assert.equal(mgrQuote.body.lines[0].cost_unit_price, 50000);
});

test('minimum unit price approval triggers below min_unit_price and below list price when unset', async () => {
  const prod = await api(USER.director, 'POST', '/products', {
    code: 'MIN-PRICE-TEST',
    name: '最低単価承認検証製品',
    unitPrice: 100000,
    minUnitPrice: 95000,
    costPrice: 85000,
    defaultTaxRate: 10,
  });
  assert.equal(prod.status, 201);
  const deal = (await api(USER.aoki, 'GET', '/deals')).body.find((d: any) => d.is_open);

  const belowMin = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '最低単価割れ見積',
    lines: [{ productId: prod.body.id, quantity: 1, unitPrice: 94999 }],
  });
  assert.equal(belowMin.status, 201);
  assert.equal(belowMin.body.requires_approval, true);
  assert.deepEqual(belowMin.body.approval_reasons, ['below_min_price']);

  const atMin = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '最低単価同額見積',
    lines: [{ productId: prod.body.id, quantity: 1, unitPrice: 95000 }],
  });
  assert.equal(atMin.status, 201);
  assert.equal(atMin.body.requires_approval, false);
  assert.deepEqual(atMin.body.approval_reasons, []);

  const prodUnset = await api(USER.director, 'POST', '/products', {
    code: 'MIN-PRICE-UNSET',
    name: '最低単価未設定製品',
    unitPrice: 100000,
    costPrice: 50000,
    defaultTaxRate: 10,
  });
  assert.equal(prodUnset.status, 201);
  assert.equal(prodUnset.body.min_unit_price, null);
  const belowList = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '未設定商品の定価割れ見積',
    lines: [{ productId: prodUnset.body.id, quantity: 1, unitPrice: 99999 }],
  });
  assert.equal(belowList.status, 201);
  assert.equal(belowList.body.requires_approval, true);
  assert.deepEqual(belowList.body.approval_reasons, ['below_min_price']);
});

test('hash v3 reacts to price_book_id, min_unit_price, and billing_cycle while ignoring cost_unit_price; v2 remains intact', () => {
  const baseLine = {
    line_no: 1,
    product_id: '00000000-0000-4000-8000-000000000001',
    description: '製品A',
    quantity: 1,
    base_list_unit_price: 100000,
    price_book_unit_price: null,
    list_unit_price: 100000,
    min_unit_price: 80000,
    unit_price: 100000,
    discount_bp: 0,
    gross_amount: 100000,
    discount_amount: 0,
    net_amount: 100000,
    tax_rate_bp: 1000,
    cost_unit_price: 50000,
    billing_cycle: 'one_time' as const,
  };
  const hV3Base = quoteContentHash({ quote_number: 'Q-1', title: 'T', valid_until: null, notes: '', content_revision: 1, hash_version: 3, price_book_id: null }, [baseLine]);
  const hV3Pb = quoteContentHash({ quote_number: 'Q-1', title: 'T', valid_until: null, notes: '', content_revision: 1, hash_version: 3, price_book_id: '00000000-0000-4000-8000-000000000099' }, [baseLine]);
  const hV3Min = quoteContentHash({ quote_number: 'Q-1', title: 'T', valid_until: null, notes: '', content_revision: 1, hash_version: 3, price_book_id: null }, [{ ...baseLine, min_unit_price: 85000 }]);
  const hV3Cost = quoteContentHash({ quote_number: 'Q-1', title: 'T', valid_until: null, notes: '', content_revision: 1, hash_version: 3, price_book_id: null }, [{ ...baseLine, cost_unit_price: 99999 }]);
  const hV3Cycle = quoteContentHash({ quote_number: 'Q-1', title: 'T', valid_until: null, notes: '', content_revision: 1, hash_version: 3, price_book_id: null }, [{ ...baseLine, billing_cycle: 'annual' }]);

  assert.notEqual(hV3Base, hV3Pb);
  assert.notEqual(hV3Base, hV3Min);
  assert.notEqual(hV3Base, hV3Cycle);
  assert.equal(hV3Base, hV3Cost);

  const hV2Base = quoteContentHash({ quote_number: 'Q-1', title: 'T', valid_until: null, notes: '', content_revision: 1, hash_version: 2, price_book_id: null }, [baseLine]);
  const hV2Cost = quoteContentHash({ quote_number: 'Q-1', title: 'T', valid_until: null, notes: '', content_revision: 1, hash_version: 2, price_book_id: null }, [{ ...baseLine, cost_unit_price: 55000 }]);
  assert.notEqual(hV2Base, hV2Cost);
});

test('won deal locks adopted quote against adopt and confirm(adopt=true)', async () => {
  const prod = await api(USER.director, 'POST', '/products', {
    code: 'WON-LOCK-P',
    name: '受注固定テスト製品',
    unitPrice: 100000,
    minUnitPrice: 80000,
    costPrice: 40000,
    defaultTaxRate: 10,
  });
  const acc = (await api(USER.aoki, 'GET', '/accounts')).body[0];
  const deal = await api(USER.aoki, 'POST', '/deals', {
    accountId: acc.id,
    name: '受注固定検証商談',
    stage: 'negotiation',
    amount: 100000,
    closeDate: '2027-11-01',
  });
  assert.equal(deal.status, 201);

  const q1 = await api(USER.aoki, 'POST', '/quotes', { dealId: deal.body.id, title: '見積1', lines: [{ productId: prod.body.id, quantity: 1 }] });
  const c1 = await api(USER.aoki, 'POST', `/quotes/${q1.body.id}/confirm`, { version: q1.body.version });
  assert.equal(c1.status, 200);
  assert.equal(c1.body.is_adopted, true);

  const q2 = await api(USER.aoki, 'POST', '/quotes', { dealId: deal.body.id, title: '見積2', lines: [{ productId: prod.body.id, quantity: 2 }] });
  const q3 = await api(USER.aoki, 'POST', '/quotes', { dealId: deal.body.id, title: '見積3', lines: [{ productId: prod.body.id, quantity: 3 }] });
  const c2 = await api(USER.aoki, 'POST', `/quotes/${q2.body.id}/confirm`, { version: q2.body.version, adopt: false });
  assert.equal(c2.status, 200);
  assert.equal(c2.body.is_adopted, false);

  // Move deal to won
  const won = await api(USER.aoki, 'PATCH', `/deals/${deal.body.id}`, { version: deal.body.version, stage: 'won' });
  assert.equal(won.status, 200);

  // Switching adopted quote on won deal -> 409 DEAL_ALREADY_WON
  const adoptAttempt = await api(USER.aoki, 'POST', `/quotes/${q2.body.id}/adopt`, { version: c2.body.version });
  assert.equal(adoptAttempt.status, 409);
  assert.equal(adoptAttempt.body.code, 'DEAL_ALREADY_WON');

  // Confirming q3 with adopt: true on won deal -> 409 DEAL_ALREADY_WON
  const confirmAdoptAttempt = await api(USER.aoki, 'POST', `/quotes/${q3.body.id}/confirm`, { version: q3.body.version, adopt: true });
  assert.equal(confirmAdoptAttempt.status, 409);
  assert.equal(confirmAdoptAttempt.body.code, 'DEAL_ALREADY_WON');

  // Confirming q3 without explicit adopt succeeds as non-adopted (original q1 remains adopted)
  const confirmNonAdopted = await api(USER.aoki, 'POST', `/quotes/${q3.body.id}/confirm`, { version: q3.body.version });
  assert.equal(confirmNonAdopted.status, 200);
  assert.equal(confirmNonAdopted.body.is_adopted, false);
});

test('validateApprovalConfig rejects deprecated non-zero ROCK_MIN_GROSS_MARGIN_BP', () => {
  for (const bad of ['', '-1', '20%', '10.5', '2000', '10001', ' 2000 ']) {
    const errors = validateApprovalConfig({ ROCK_MIN_GROSS_MARGIN_BP: bad });
    assert.ok(errors.some((e) => e.includes('ROCK_MIN_GROSS_MARGIN_BP') && e.includes('廃止')), `expected error for ${JSON.stringify(bad)}`);
  }
  assert.deepEqual(validateApprovalConfig({ ROCK_MIN_GROSS_MARGIN_BP: '0' }), []);
  assert.deepEqual(validateApprovalConfig({}), []);
});

test('price book entry_count, entry replacement deletion, inactive default normalization, and bigint gross_margin_bp', async () => {
  const prodA = await api(USER.director, 'POST', '/products', {
    code: 'REG-PB-A', name: '回帰検証製品A', unitPrice: 100000, minUnitPrice: 90000, costPrice: 300000, defaultTaxRate: 10,
  });
  const prodB = await api(USER.director, 'POST', '/products', {
    code: 'REG-PB-B', name: '回帰検証製品B', unitPrice: 50000, minUnitPrice: 40000, costPrice: 10000, defaultTaxRate: 10,
  });
  assert.equal(prodA.status, 201);
  assert.equal(prodB.status, 201);

  const pb1 = await api(USER.director, 'POST', '/price-books', { code: 'REG-DEFAULT-1', name: '既定1', isDefault: true, active: true });
  assert.equal(pb1.status, 201);
  assert.equal(pb1.body.is_default, true);

  // Put 2 entries into pb1
  const put2 = await api(USER.director, 'PUT', `/price-books/${pb1.body.id}/entries`, {
    version: pb1.body.version,
    entries: [
      { productId: prodA.body.id, unitPrice: 90000 },
      { productId: prodB.body.id, unitPrice: 40000 },
    ],
  });
  assert.equal(put2.status, 200);
  assert.equal(put2.body.version, pb1.body.version + 1);
  assert.equal(put2.body.entries.length, 2);

  // Stale version entry replacement returns 409 without overwriting newer entries
  const stalePut = await api(USER.director, 'PUT', `/price-books/${pb1.body.id}/entries`, {
    version: pb1.body.version,
    entries: [],
  });
  assert.equal(stalePut.status, 409);

  // Create inactive book with isDefault: true -> normalized to is_default: false
  const pb2 = await api(USER.director, 'POST', '/price-books', { code: 'REG-DEFAULT-2', name: '非有効既定候補', isDefault: true, active: false });
  assert.equal(pb2.status, 201);
  assert.equal(pb2.body.is_default, false);
  assert.equal(pb2.body.active, false);

  // List returns actual entry_count (not array index)
  const listRes = await api(USER.director, 'GET', '/price-books?active=all');
  assert.equal(listRes.status, 200);
  const foundPb1 = listRes.body.find((b: any) => b.id === pb1.body.id);
  const foundPb2 = listRes.body.find((b: any) => b.id === pb2.body.id);
  assert.equal(foundPb1.entry_count, 2);
  assert.equal(foundPb2.entry_count, 0);

  // Replace entries omitting prodB deletes prodB
  const put1 = await api(USER.director, 'PUT', `/price-books/${pb1.body.id}/entries`, {
    version: put2.body.version,
    entries: [{ productId: prodA.body.id, unitPrice: 88000 }],
  });
  assert.equal(put1.status, 200);
  assert.equal(put1.body.version, put2.body.version + 1);
  assert.equal(put1.body.entries.length, 1);
  assert.equal(put1.body.entries[0].product_id, prodA.body.id);

  // Clear entries with []
  const put0 = await api(USER.director, 'PUT', `/price-books/${pb1.body.id}/entries`, {
    version: put1.body.version,
    entries: [],
  });
  assert.equal(put0.status, 200);
  assert.equal(put0.body.version, put1.body.version + 1);
  assert.equal(put0.body.entries.length, 0);

  // Activating pb2 and setting it as default cleanly demotes pb1 without unique violation
  const activatePb2 = await api(USER.director, 'PATCH', `/price-books/${pb2.body.id}`, {
    version: pb2.body.version, active: true, isDefault: true,
  });
  assert.equal(activatePb2.status, 200);
  assert.equal(activatePb2.body.active, true);
  assert.equal(activatePb2.body.is_default, true);
  const reloadPb1 = await api(USER.director, 'GET', `/price-books/${pb1.body.id}`);
  assert.equal(reloadPb1.body.is_default, false);

  // Extreme loss-making quote outside 32-bit int range persists as bigint and triggers below_min_price
  const deal = (await api(USER.aoki, 'GET', '/deals')).body.find((d: any) => d.is_open);
  assert.ok(deal);
  const extremeLoss = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '大幅値引き見積（int32範囲外粗利率）',
    lines: [{ productId: prodA.body.id, quantity: 1, unitPrice: 1 }],
  });
  assert.equal(extremeLoss.status, 201);
  assert.ok(extremeLoss.body.approval_reasons.includes('below_min_price'));
  const mgrExtreme = await api(USER.east, 'GET', `/quotes/${extremeLoss.body.id}`);
  assert.equal(mgrExtreme.status, 200);
  assert.equal(mgrExtreme.body.gross_margin_bp, -2999990000);
  assert.equal(mgrExtreme.body.gross_profit, -299999);

  // Demoting a default price book increments its version (create and update paths)
  const pbOldDefault = await api(USER.director, 'GET', `/price-books/${pb2.body.id}`);
  assert.equal(pbOldDefault.body.is_default, true);
  const pb3 = await api(USER.director, 'POST', '/price-books', { code: 'REG-DEFAULT-3', name: '新既定3', isDefault: true, active: true });
  assert.equal(pb3.status, 201);
  const pbOldReloaded = await api(USER.director, 'GET', `/price-books/${pb2.body.id}`);
  assert.equal(pbOldReloaded.body.is_default, false);
  assert.equal(pbOldReloaded.body.version, pbOldDefault.body.version + 1);
  const staleEdit = await api(USER.director, 'PATCH', `/price-books/${pb2.body.id}`, {
    version: pbOldDefault.body.version, description: 'stale', isDefault: true,
  });
  assert.equal(staleEdit.status, 409);

  // Editing a draft quote that uses an inactive price book succeeds when priceBookId is unchanged
  const draftWithPb = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    priceBookId: pb3.body.id,
    title: '無効化予定価格表の見積',
    lines: [{ productId: prodB.body.id, quantity: 1 }],
  });
  assert.equal(draftWithPb.status, 201);
  const disablePb3 = await api(USER.director, 'PATCH', `/price-books/${pb3.body.id}`, {
    version: pb3.body.version, active: false,
  });
  assert.equal(disablePb3.status, 200);
  const unchangedTitleEdit = await api(USER.aoki, 'PATCH', `/quotes/${draftWithPb.body.id}`, {
    version: draftWithPb.body.version, priceBookId: pb3.body.id, title: '件名のみ更新',
  });
  assert.equal(unchangedTitleEdit.status, 200);
  assert.equal(unchangedTitleEdit.body.price_book_id, pb3.body.id);
  assert.equal(unchangedTitleEdit.body.title, '件名のみ更新');
  const switchToInactivePb = await api(USER.aoki, 'PATCH', `/quotes/${extremeLoss.body.id}`, {
    version: extremeLoss.body.version, priceBookId: pb3.body.id,
  });
  assert.equal(switchToInactivePb.status, 422);
});
