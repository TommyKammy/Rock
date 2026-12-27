import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { computeTaxBreakdown, quoteContentHash } from '../src/modules/commerce.ts';

const DB = 'rock_mvp_test_quote_tax_pdf';
process.env.ROCK_DB = DB;
process.env.ROCK_APPROVAL_ENGINE = 'host';

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  await db.close();
  delete process.env.ROCK_APPROVAL_ENGINE;
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, body: json, headers: res.headers };
}

test('computeTaxBreakdown accurately aggregates 0%/8%/10% with floor/round/ceil rounding', () => {
  // 105 * 10% = 10.5 ; 105 * 8% = 8.4 ; 100 * 0% = 0
  const lines = [
    { net_amount: 105, tax_rate_bp: 1000 },
    { net_amount: 105, tax_rate_bp: 800 },
    { net_amount: 100, tax_rate_bp: 0 },
  ];
  assert.deepEqual(computeTaxBreakdown(lines, 'floor'), {
    tax_total: 18, // 10 + 8
    tax_breakdown: [
      { tax_rate_bp: 1000, taxable_amount: 105, tax_amount: 10 },
      { tax_rate_bp: 800, taxable_amount: 105, tax_amount: 8 },
      { tax_rate_bp: 0, taxable_amount: 100, tax_amount: 0 },
    ],
  });
  assert.equal(computeTaxBreakdown(lines, 'round').tax_total, 19); // 11 + 8
  assert.equal(computeTaxBreakdown(lines, 'ceil').tax_total, 20); // 11 + 9

  // Hash changes when tax_rounding or line tax_rate_bp changes (approval invalidation).
  const baseLine = {
    line_no: 1, product_id: null, description: 'item', quantity: 1,
    list_unit_price: 1000, unit_price: 1000, discount_bp: 0,
    gross_amount: 1000, discount_amount: 0, net_amount: 1000, tax_rate_bp: 0,
  };
  const h0 = quoteContentHash({ quote_number: 'Q-1', title: '', valid_until: null, notes: '', content_revision: 1, tax_rounding: 'floor' }, [baseLine]);
  const h1 = quoteContentHash({ quote_number: 'Q-1', title: '', valid_until: null, notes: '', content_revision: 1, tax_rounding: 'round' }, [baseLine]);
  const h2 = quoteContentHash({ quote_number: 'Q-1', title: '', valid_until: null, notes: '', content_revision: 1, tax_rounding: 'floor' }, [{ ...baseLine, tax_rate_bp: 1000 }]);
  assert.notEqual(h0, h1);
  assert.notEqual(h0, h2);
});

test('expired quote guard blocks confirmation, adoption preserves deal amount until switched, and PDF export enforces auth & returns %PDF-', async () => {
  const deals = (await api(USER.aoki, 'GET', '/deals')).body as any[];
  const deal = deals.find((d) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
  assert.ok(deal);

  // 1. Expired quote cannot be confirmed.
  const expired = (await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '期限切れ見積',
    validUntil: '2020-01-01',
    taxRounding: 'floor',
    lines: [{ productId: null, description: '特別品', quantity: 1, unitPrice: 10000, taxRatePercent: 10 }],
  })).body;
  // Use catalog product (no approval required) to test expiration guard on direct confirm.
  const product = ((await api(USER.aoki, 'GET', '/products')).body as any[])[0];
  assert.ok(product);
  assert.equal(expired.tax_total, 1000);
  assert.equal(expired.grand_total, 11000);

  const expiredDirect = (await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '期限切れ通常見積',
    validUntil: '2020-01-01',
    lines: [{ productId: product.id, quantity: 1, taxRatePercent: 10 }],
  })).body;
  const expiredConfirm = await api(USER.aoki, 'POST', `/quotes/${expiredDirect.id}/confirm`, { version: expiredDirect.version });
  assert.equal(expiredConfirm.status, 409);
  assert.equal(expiredConfirm.body.code, 'QUOTE_EXPIRED');

  // 2. First confirmed quote is auto-adopted and syncs deal.amount.
  const q1 = (await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '採用見積1',
    validUntil: '2027-12-31',
    lines: [{ productId: product.id, quantity: 2, taxRatePercent: 10 }],
  })).body;
  const c1 = await api(USER.aoki, 'POST', `/quotes/${q1.id}/confirm`, { version: q1.version });
  assert.equal(c1.status, 200);
  assert.equal(c1.body.is_adopted, true);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}`)).body.amount, c1.body.total);

  // 3. Second confirmed quote does NOT overwrite adopted quote or deal.amount.
  const q2 = (await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '代替見積2',
    validUntil: '2027-12-31',
    lines: [{ productId: product.id, quantity: 5, taxRatePercent: 8 }],
  })).body;
  const c2 = await api(USER.aoki, 'POST', `/quotes/${q2.id}/confirm`, { version: q2.version });
  assert.equal(c2.status, 200);
  assert.equal(c2.body.is_adopted, false);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}`)).body.amount, c1.body.total);

  // 4. Explicit adopt switches adoption and updates deal.amount.
  const adopted = await api(USER.aoki, 'POST', `/quotes/${q2.id}/adopt`, { version: c2.body.version });
  assert.equal(adopted.status, 200);
  assert.equal(adopted.body.is_adopted, true);
  assert.equal((await api(USER.aoki, 'GET', `/quotes/${q1.id}`)).body.is_adopted, false);
  assert.equal((await api(USER.aoki, 'GET', `/deals/${deal.id}`)).body.amount, c2.body.total);

  // 5. PDF export returns valid %PDF- bytes and blocks invisible users with 404.
  const pdfRes = await app.request(`/api/quotes/${q2.id}/pdf`, { headers: { 'x-rock-user': USER.aoki } });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.equal(pdfRes.headers.get('cache-control'), 'no-store');
  const bytes = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(bytes.length > 500);

  const otherUserPdf = await app.request(`/api/quotes/${q2.id}/pdf`, { headers: { 'x-rock-user': USER.west } });
  assert.equal(otherUserPdf.status, 404);
});
