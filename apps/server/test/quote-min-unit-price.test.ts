import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import ExcelJS from 'exceljs';
import { ADMIN_URL, APP_ROLE, appPassword, dbUrl, openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { ensureTenantPolicyLoaded } from '../src/modules/access-policy.ts';
import { quoteContentHash } from '../src/modules/commerce.ts';

const requireFromDb = createRequire(new URL('../../../packages/db/package.json', import.meta.url));
const pg = requireFromDb('pg') as {
  Client: new (cfg: string | { connectionString: string; options?: string }) => {
    connect(): Promise<void>;
    query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
    end(): Promise<void>;
  };
};

const DB = 'rock_mvp_test_min_unit_price';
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
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('application/json')) {
    return { status: res.status, body: (await res.json()) as any, headers: res.headers };
  }
  return { status: res.status, body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

function normalizeDynamic(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(normalizeDynamic);
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (
        k === 'id' || k === 'quote_id' || k === 'product_id' || k === 'deal_id' || k === 'contract_id'
        || k === 'source_quote_id' || k === 'quote_number' || k === 'contract_number' || k === 'asset_code'
        || k === 'created_at' || k === 'updated_at' || k === 'requested_at' || k === 'decided_at'
        || k === 'confirmed_at' || k === 'title' || k === 'quote_title' || k === 'description' || k === 'deal_name'
        || k === 'product_code' || k === 'source_quote_number' || k === 'errorId'
      ) {
        out[k] = `<${k}>`;
      } else {
        out[k] = normalizeDynamic(v);
      }
    }
    return out;
  }
  return val;
}

function assertNoForbiddenExportCols(headers: string[]) {
  for (const forbidden of [/原価/, /cost/i, /ハッシュ/, /hash/i, /ポリシー/, /policy/i, /粗利/, /margin/i]) {
    assert.equal(headers.some((h) => forbidden.test(h)), false, `unexpected column matching ${forbidden}: ${headers.join(', ')}`);
  }
}

function sha256Json(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

async function createProduct(code: string, unitPrice: number, minUnitPrice: number | null, costPrice: number) {
  const r = await api(USER.director, 'POST', '/products', {
    code,
    name: `商品 ${code}`,
    unitPrice,
    minUnitPrice,
    costPrice,
    defaultTaxRate: 10,
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}

async function openDealFor(user: string, name: string) {
  const acc = (await api(user, 'GET', '/accounts')).body[0];
  const r = await api(user, 'POST', '/deals', {
    accountId: acc.id,
    name,
    stage: 'negotiation',
    amount: 100000,
    closeDate: '2027-06-30',
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}

async function setManagerCostDeny(enabled: boolean) {
  const cur = await api(USER.director, 'GET', '/admin/access-policy');
  assert.equal(cur.status, 200);
  const overrides = enabled
    ? { manager: { denyFields: { Product: ['cost_price'] } } }
    : {};
  const put = await api(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: cur.body.policyRevision,
    overrides,
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  await ensureTenantPolicyLoaded(db, TENANT);
}

async function exerciseFlow(caller: string, prodId: string, qty: number, unitPrice: number, title: string) {
  const flowDeal = await openDealFor(caller, `DTO検証-${title}`);
  const created = await api(caller, 'POST', '/quotes', {
    dealId: flowDeal.id, title, lines: [{ productId: prodId, quantity: qty, unitPrice }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const updated = await api(caller, 'PATCH', `/quotes/${created.body.id}`, {
    version: created.body.version,
    title: `${title}-u`,
    lines: [{ productId: prodId, quantity: qty, unitPrice }],
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));

  // Unapproved draft confirmation must return identical 422 error payload before submission.
  const preConfirmErr = await api(caller, 'POST', `/quotes/${created.body.id}/confirm`, { version: updated.body.version });
  assert.equal(preConfirmErr.status, 422, JSON.stringify(preConfirmErr.body));

  const submitted = await api(caller, 'POST', `/quotes/${created.body.id}/submit`, { version: updated.body.version });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const approvalId = submitted.body.latest_approval.id as string;

  const dec = await api(USER.director, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: 'ok' });
  assert.equal(dec.status, 200, JSON.stringify(dec.body));

  const qDetail = await api(caller, 'GET', `/quotes/${created.body.id}`);
  assert.equal(qDetail.status, 200);
  const qList = await api(caller, 'GET', `/quotes?dealId=${flowDeal.id}`);
  assert.equal(qList.status, 200);
  const qListItem = qList.body.find((x: any) => x.id === created.body.id);
  assert.ok(qListItem, 'quote list item must exist');
  const aDetail = await api(caller, 'GET', `/approvals/${approvalId}`);
  assert.equal(aDetail.status, 200);

  const confirmed = await api(caller, 'POST', `/quotes/${created.body.id}/confirm`, { version: qDetail.body.version });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.status, 'confirmed');

  const contract = await api(caller, 'POST', '/contracts', {
    fromQuoteId: created.body.id, startDate: '2027-01-01', endDate: '2027-12-31',
  });
  assert.equal(contract.status, 201, JSON.stringify(contract.body));
  const cList = await api(caller, 'GET', '/contracts');
  assert.equal(cList.status, 200);
  const cListItem = cList.body.find((x: any) => x.id === contract.body.id);
  assert.ok(cListItem, 'contract list item must exist');
  const cDetail = await api(caller, 'GET', `/contracts/${contract.body.id}`);
  assert.equal(cDetail.status, 200);
  assert.equal(cDetail.body.status, 'active');

  return {
    created: created.body,
    updated: updated.body,
    preConfirmErr: preConfirmErr.body,
    submitted: submitted.body,
    qDetail: qDetail.body,
    qListItem,
    aDetail: aDetail.body,
    confirmed: confirmed.body,
    contract: contract.body,
    cListItem,
    cDetail: cDetail.body,
    quoteId: created.body.id as string,
    approvalId,
  };
}

async function assertDeniedManagerExportsMatch(
  lowQuote: { quoteId: string; created: { quote_number: string }; approvalId: string },
  highQuote: { quoteId: string; created: { quote_number: string }; approvalId: string },
  repLowApprovalId: string,
  repHighApprovalId: string,
) {
  const mgrApprovals = await api(USER.east, 'GET', '/approvals?status=all');
  assert.equal(mgrApprovals.status, 200);
  // listApprovals excludes a caller's own requests (a.requested_by <> $2), so verify on USER.aoki's requests.
  const al = mgrApprovals.body.find((x: any) => x.id === repLowApprovalId);
  const ah = mgrApprovals.body.find((x: any) => x.id === repHighApprovalId);
  assert.ok(al && ah);
  assert.equal('content_hash' in al, false);
  assert.equal('policy_version' in al, false);
  assert.equal('cost_total' in al, false);
  assert.equal('cost_total_overflow' in al, false);
  assert.equal('min_gross_margin_bp' in al, false);
  assert.deepEqual(normalizeDynamic(al), normalizeDynamic(ah));

  for (const [csvPath, skipSet] of [
    ['/exports/quotes', new Set(['id', 'deal_id', 'deal_name', 'quote_number', 'title'])],
    ['/exports/quotes/enhanced', new Set(['id', 'ID', 'deal_id', 'deal_name', '商談名', 'quote_number', '見積番号', 'title', '件名'])],
  ] as const) {
    const csv = await api(USER.east, 'GET', csvPath);
    assert.equal(csv.status, 200, `${csvPath} failed`);
    const csvLines = csv.body.toString('utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
    const headerCols = csvLines[0].split(',');
    assertNoForbiddenExportCols(headerCols);
    const normCsvRow = (line: string) => line.split(',').filter((_, idx) => !skipSet.has(headerCols[idx]));
    const lowLine = csvLines.find((l: string) => l.startsWith(lowQuote.quoteId));
    const highLine = csvLines.find((l: string) => l.startsWith(highQuote.quoteId));
    assert.ok(lowLine && highLine, `${csvPath} missing rows`);
    assert.deepEqual(normCsvRow(lowLine), normCsvRow(highLine), `${csvPath} mismatch`);
  }

  const xlsx = await api(USER.east, 'GET', '/export/xlsx?entity=quotes');
  assert.equal(xlsx.status, 200);
  assert.ok(Buffer.isBuffer(xlsx.body) && xlsx.body.length > 0);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsx.body as any);
  const ws = wb.getWorksheet('見積');
  assert.ok(ws, 'quotes worksheet should exist');
  const headers: string[] = [];
  ws.getRow(1).eachCell({ includeEmpty: true }, (cell, colNumber) => {
    headers[colNumber - 1] = String(cell.value ?? '');
  });
  assertNoForbiddenExportCols(headers);
  const quoteNoIdx = headers.indexOf('見積番号');
  const titleIdx = headers.indexOf('件名');
  const dealNameIdx = headers.indexOf('商談名');
  assert.ok(quoteNoIdx >= 0 && titleIdx >= 0);
  const findRowCells = (quoteNumber: string) => {
    let found: unknown[] | undefined;
    ws.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const vals: unknown[] = [];
      for (let i = 0; i < headers.length; i += 1) vals.push(row.getCell(i + 1).value ?? '');
      if (vals[quoteNoIdx] === quoteNumber) found = vals;
    });
    return found;
  };
  const normXlsxRow = (cells: unknown[]) => cells.filter((_, idx) => idx !== quoteNoIdx && idx !== titleIdx && idx !== dealNameIdx);
  const xlsxLow = findRowCells(lowQuote.created.quote_number);
  const xlsxHigh = findRowCells(highQuote.created.quote_number);
  assert.ok(xlsxLow && xlsxHigh);
  assert.deepEqual(normXlsxRow(xlsxLow), normXlsxRow(xlsxHigh));
}

test('line-level min_unit_price boundaries, discount %, price book, multi-quantity, and mixed lines', async () => {
  const prod = await createProduct('MUP-BOUND', 100000, 80000, 50000);
  const prodHigh = await createProduct('MUP-HIGH', 200000, 150000, 50000);
  const deal = await openDealFor(USER.aoki, '最低単価境界検証');

  const below = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '1円下', lines: [{ productId: prod.id, quantity: 1, unitPrice: 79999 }],
  });
  assert.equal(below.status, 201);
  assert.equal(below.body.requires_approval, true);
  assert.ok(below.body.approval_reasons.includes('below_min_price'));

  const atMin = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '同額', lines: [{ productId: prod.id, quantity: 1, unitPrice: 80000 }],
  });
  assert.equal(atMin.status, 201);
  assert.equal(atMin.body.approval_reasons.includes('below_min_price'), false);
  assert.ok(atMin.body.approval_reasons.includes('discount_threshold'));

  const prodNear = await createProduct('MUP-NEAR', 100000, 92000, 50000);
  const above = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '1円上', lines: [{ productId: prodNear.id, quantity: 1, unitPrice: 92001 }],
  });
  assert.equal(above.status, 201);
  assert.equal(above.body.requires_approval, false);
  assert.deepEqual(above.body.approval_reasons, []);

  const discBelow = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '値引き率×数量', lines: [{ productId: prodNear.id, quantity: 3, unitPrice: 100000, discountPercent: 8.01 }],
  });
  assert.equal(discBelow.status, 201);
  assert.equal(discBelow.body.requires_approval, true);
  assert.deepEqual(discBelow.body.approval_reasons, ['below_min_price']);

  const pb = await api(USER.director, 'POST', '/price-books', { code: 'MUP-PB-LOW', name: '低単価価格表' });
  assert.equal(pb.status, 201);
  await api(USER.director, 'PUT', `/price-books/${pb.body.id}/entries`, {
    version: pb.body.version,
    entries: [{ productId: prodNear.id, unitPrice: 91000 }],
  });
  const pbQuote = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, priceBookId: pb.body.id, title: '価格表割れ', lines: [{ productId: prodNear.id, quantity: 2 }],
  });
  assert.equal(pbQuote.status, 201);
  assert.equal(pbQuote.body.requires_approval, true);
  assert.ok(pbQuote.body.approval_reasons.includes('below_min_price'));

  const mixed = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id,
    title: '混在明細',
    lines: [
      { productId: prodNear.id, quantity: 1, unitPrice: 91999 },
      { productId: prodHigh.id, quantity: 1, unitPrice: 200000 },
    ],
  });
  assert.equal(mixed.status, 201);
  assert.equal(mixed.body.requires_approval, true);
  assert.ok(mixed.body.approval_reasons.includes('below_min_price'));
});

test('min_unit_price unset, zero, and equal-to-list-price semantics', async () => {
  const deal = await openDealFor(USER.aoki, '未設定/0/定価検証');
  const pUnset = await createProduct('MUP-UNSET', 100000, null, 40000);
  const pZero = await createProduct('MUP-ZERO', 100000, 0, 40000);
  const pList = await createProduct('MUP-LIST', 100000, 100000, 40000);

  const unsetBelow = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, lines: [{ productId: pUnset.id, quantity: 1, unitPrice: 99999 }],
  });
  assert.equal(unsetBelow.body.requires_approval, true);
  assert.deepEqual(unsetBelow.body.approval_reasons, ['below_min_price']);

  const unsetAt = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, lines: [{ productId: pUnset.id, quantity: 1, unitPrice: 100000 }],
  });
  assert.equal(unsetAt.body.requires_approval, false);
  assert.deepEqual(unsetAt.body.approval_reasons, []);

  const zeroAt = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, lines: [{ productId: pZero.id, quantity: 1, unitPrice: 95000 }],
  });
  assert.equal(zeroAt.body.requires_approval, false);
  assert.deepEqual(zeroAt.body.approval_reasons, []);
  const zeroFree = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, lines: [{ productId: pZero.id, quantity: 1, unitPrice: 0 }],
  });
  assert.equal(zeroFree.body.approval_reasons.includes('below_min_price'), false);

  const listBelow = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, lines: [{ productId: pList.id, quantity: 1, unitPrice: 99999 }],
  });
  assert.equal(listBelow.body.requires_approval, true);
  assert.deepEqual(listBelow.body.approval_reasons, ['below_min_price']);
});

test('non-cost-reader responses match across different product costs including full overflow flow', async () => {
  const lowCost = await createProduct('MUP-COST-LOW', 100000, 95000, 10000);
  const highCost = await createProduct('MUP-COST-HIGH', 100000, 95000, 500000);

  // Normal cost pair — rep flow and denied 403 body comparison
  const repLow = await exerciseFlow(USER.aoki, lowCost.id, 1, 90000, 'RepLow');
  const repHigh = await exerciseFlow(USER.aoki, highCost.id, 1, 90000, 'RepHigh');
  for (const key of ['created', 'updated', 'preConfirmErr', 'submitted', 'qDetail', 'qListItem', 'aDetail', 'confirmed', 'contract', 'cListItem', 'cDetail'] as const) {
    assert.deepEqual(normalizeDynamic(repLow[key]), normalizeDynamic(repHigh[key]), `rep mismatch at ${key}`);
  }
  assert.equal(repLow.qDetail.threshold_bp, 1000);
  assert.equal('content_hash' in repLow.submitted.latest_approval, false);
  assert.equal('policy_version' in repLow.submitted.latest_approval, false);
  assert.equal('content_hash' in repLow.aDetail, false);
  assert.equal('policy_version' in repLow.aDetail, false);
  assert.equal('min_gross_margin_bp' in repLow.aDetail, false);
  assert.equal('source_quote_hash' in repLow.contract, false);
  assert.equal('source_quote_hash' in repLow.cDetail, false);

  const repDeniedBodies = new Map<string, unknown>();
  for (const restrictedPath of ['/approvals', '/exports/quotes', '/exports/quotes/enhanced', '/export/xlsx?entity=quotes']) {
    const r = await api(USER.aoki, 'GET', restrictedPath);
    assert.equal(r.status, 403, `rep should receive 403 for ${restrictedPath}`);
    repDeniedBodies.set(restrictedPath, normalizeDynamic(r.body));
  }

  // Cost-total overflow (> 1e12) pair — full rep flow (qty=501 keeps total under 50M single-step threshold while cost > 1e12)
  const overProd = await createProduct('MUP-OVERFLOW', 100000, 95000, 2_000_000_000);
  const normalProd = await createProduct('MUP-NORMAL-QTY', 100000, 95000, 50000);
  const repOver = await exerciseFlow(USER.aoki, overProd.id, 501, 90000, 'RepOver');
  const repNorm = await exerciseFlow(USER.aoki, normalProd.id, 501, 90000, 'RepNorm');
  for (const key of ['created', 'updated', 'preConfirmErr', 'submitted', 'qDetail', 'qListItem', 'aDetail', 'confirmed', 'contract', 'cListItem', 'cDetail'] as const) {
    assert.deepEqual(normalizeDynamic(repOver[key]), normalizeDynamic(repNorm[key]), `rep overflow mismatch at ${key}`);
  }
  assert.equal('cost_total_overflow' in repOver.qDetail, false);
  assert.equal('cost_total' in repOver.qDetail, false);
  for (const restrictedPath of ['/approvals', '/exports/quotes', '/exports/quotes/enhanced', '/export/xlsx?entity=quotes']) {
    const r = await api(USER.aoki, 'GET', restrictedPath);
    assert.equal(r.status, 403, `rep should receive 403 for ${restrictedPath} after overflow quote`);
    assert.deepEqual(normalizeDynamic(r.body), repDeniedBodies.get(restrictedPath), `rep 403 body mismatch for ${restrictedPath}`);
  }

  // Cost-denied manager — normal pair and full overflow pair across all APIs + CSV + enhanced CSV + XLSX
  await setManagerCostDeny(true);
  try {
    const mgrLow = await exerciseFlow(USER.east, lowCost.id, 1, 90000, 'MgrLow');
    const mgrHigh = await exerciseFlow(USER.east, highCost.id, 1, 90000, 'MgrHigh');
    for (const key of ['created', 'updated', 'preConfirmErr', 'submitted', 'qDetail', 'qListItem', 'aDetail', 'confirmed', 'contract', 'cListItem', 'cDetail'] as const) {
      assert.deepEqual(normalizeDynamic(mgrLow[key]), normalizeDynamic(mgrHigh[key]), `denied manager mismatch at ${key}`);
    }
    await assertDeniedManagerExportsMatch(mgrLow, mgrHigh, repLow.approvalId, repHigh.approvalId);

    const mgrOver = await exerciseFlow(USER.east, overProd.id, 501, 90000, 'MgrOver');
    const mgrNorm = await exerciseFlow(USER.east, normalProd.id, 501, 90000, 'MgrNorm');
    for (const key of ['created', 'updated', 'preConfirmErr', 'submitted', 'qDetail', 'qListItem', 'aDetail', 'confirmed', 'contract', 'cListItem', 'cDetail'] as const) {
      assert.deepEqual(normalizeDynamic(mgrOver[key]), normalizeDynamic(mgrNorm[key]), `denied manager overflow mismatch at ${key}`);
    }
    assert.equal('cost_total_overflow' in mgrOver.created, false);
    assert.equal('cost_total' in mgrOver.created, false);
    await assertDeniedManagerExportsMatch(mgrOver, mgrNorm, repOver.approvalId, repNorm.approvalId);
  } finally {
    await setManagerCostDeny(false);
  }

  // Cost reader still sees full overflow flags and normal cost/margin on quotes and approval details
  const dirOverQ = await api(USER.director, 'GET', `/quotes/${repOver.quoteId}`);
  assert.equal(dirOverQ.body.cost_total_overflow, true);
  assert.equal(dirOverQ.body.cost_total, null);
  assert.equal(dirOverQ.body.gross_profit, null);
  assert.equal(dirOverQ.body.gross_margin_bp, null);
  assert.equal(typeof dirOverQ.body.lines[0].cost_unit_price, 'number');

  const dirOverA = await api(USER.director, 'GET', `/approvals/${repOver.approvalId}`);
  assert.equal(dirOverA.body.cost_total_overflow, true);
  assert.equal(dirOverA.body.cost_total, null);
  assert.equal(dirOverA.body.gross_profit, null);
  assert.equal(dirOverA.body.gross_margin_bp, null);

  const dirNormQ = await api(USER.director, 'GET', `/quotes/${repNorm.quoteId}`);
  assert.equal(dirNormQ.body.cost_total_overflow, false);
  assert.equal(dirNormQ.body.cost_total, 25050000);
  assert.equal(dirNormQ.body.gross_profit, 20040000);
  assert.equal(dirNormQ.body.gross_margin_bp, 4444);
});

test('legacy v1/v2 quotes: cross-path shielding, withdraw recalculation, and exact contract hash versions', async () => {
  const prod = await createProduct('MUP-LEGACY', 100000, 90000, 50000);
  const deal = await openDealFor(USER.aoki, '旧版見積検証');

  // Helper to seed a legacy v2 quote with margin_floor reason
  const makeLegacyV2Quote = async (title: string, status: 'pending_approval' | 'approved', unitPrice: number, approvalId: string) => {
    const created = await api(USER.aoki, 'POST', '/quotes', {
      dealId: deal.id, title, lines: [{ productId: prod.id, quantity: 1, unitPrice }],
    });
    assert.equal(created.status, 201);
    const v2Line = {
      line_no: 1, product_id: prod.id, description: prod.name, quantity: 1,
      base_list_unit_price: 100000, price_book_unit_price: null, list_unit_price: 100000,
      unit_price: unitPrice, discount_bp: 0, gross_amount: 100000, discount_amount: 100000 - unitPrice,
      net_amount: unitPrice, tax_rate_bp: 1000, cost_unit_price: 50000, billing_cycle: 'one_time' as const,
    };
    const v2Hash = quoteContentHash({
      quote_number: created.body.quote_number, title: created.body.title, valid_until: null, notes: '',
      content_revision: 1, tax_rounding: 'floor', price_book_id: null, hash_version: 2,
    }, [v2Line]);
    await db.write(async (q) => {
      await q(
        "update rock.quote set status = $2, hash_version = 2, approval_reasons = '[\"margin_floor\"]'::jsonb, requires_approval = true where id = $1",
        [created.body.id, status],
      );
      await q(
        `insert into rock.quote_approval
           (id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by, decided_by, decided_at)
         values ($1, $2, $3, 1, $4, 'rock-discount-v2:threshold_bp=1000;min_margin_bp=2000;rule=legacy', 'host', $5, $6, $7, $8)`,
        [
          approvalId, TENANT, created.body.id, v2Hash,
          status === 'approved' ? 'approved' : 'pending',
          USER.aoki,
          status === 'approved' ? USER.east : null,
          status === 'approved' ? new Date() : null,
        ],
      );
    });
    return { quote: created.body, v2Hash, approvalId, unitPrice };
  };

  // (a) Legacy v2 pending_approval (no discount below list/min): withdraw recalculates -> direct confirm -> v3 contract hash
  const legPendingNoDisc = await makeLegacyV2Quote('旧v2承認待ち不要化', 'pending_approval', 100000, '00000000-0000-4000-8000-999900000001');

  // Cross-path shielding check for rep and cost-denied manager across detail, list, approval detail, approval list
  const repLegDetail = await api(USER.aoki, 'GET', `/quotes/${legPendingNoDisc.quote.id}`);
  assert.deepEqual(repLegDetail.body.approval_reasons, ['approval_required']);
  assert.equal('content_hash' in repLegDetail.body.latest_approval, false);
  assert.equal('policy_version' in repLegDetail.body.latest_approval, false);
  const repLegList = (await api(USER.aoki, 'GET', `/quotes?dealId=${deal.id}`)).body.find((x: any) => x.id === legPendingNoDisc.quote.id);
  assert.deepEqual(repLegList.approval_reasons, ['approval_required']);
  const repLegApproval = await api(USER.aoki, 'GET', `/approvals/${legPendingNoDisc.approvalId}`);
  assert.deepEqual(repLegApproval.body.approval_reasons, ['approval_required']);
  assert.equal('content_hash' in repLegApproval.body, false);
  assert.equal('policy_version' in repLegApproval.body, false);
  assert.equal('min_gross_margin_bp' in repLegApproval.body, false);

  await setManagerCostDeny(true);
  try {
    const dmQ = await api(USER.east, 'GET', `/quotes/${legPendingNoDisc.quote.id}`);
    assert.deepEqual(dmQ.body.approval_reasons, ['approval_required']);
    assert.equal('content_hash' in dmQ.body.latest_approval, false);
    const dmListItem = (await api(USER.east, 'GET', `/quotes?dealId=${deal.id}`)).body.find((x: any) => x.id === legPendingNoDisc.quote.id);
    assert.deepEqual(dmListItem.approval_reasons, ['approval_required']);
    const dmA = await api(USER.east, 'GET', `/approvals/${legPendingNoDisc.approvalId}`);
    assert.deepEqual(dmA.body.approval_reasons, ['approval_required']);
    assert.equal('content_hash' in dmA.body, false);
    assert.equal('policy_version' in dmA.body, false);
    assert.equal('cost_total' in dmA.body, false);
    const dmAList = (await api(USER.east, 'GET', '/approvals?status=all')).body.find((x: any) => x.id === legPendingNoDisc.approvalId);
    assert.ok(dmAList);
    assert.deepEqual(dmAList.approval_reasons, ['approval_required']);
    assert.equal('content_hash' in dmAList, false);
    assert.equal('policy_version' in dmAList, false);
  } finally {
    await setManagerCostDeny(false);
  }

  // Cost reader sees original stored reason and hash
  const mgrLegacy = await api(USER.east, 'GET', `/approvals/${legPendingNoDisc.approvalId}`);
  assert.deepEqual(mgrLegacy.body.approval_reasons, ['margin_floor']);
  assert.equal(mgrLegacy.body.content_hash, legPendingNoDisc.v2Hash);

  // Pending v2 cannot be decided -> 409; withdraw recalculates to no approval needed -> confirm -> contract uses v3 hash
  assert.equal((await api(USER.east, 'POST', `/approvals/${legPendingNoDisc.approvalId}/decide`, { decision: 'approved', note: 'legacy' })).status, 409);
  const withdrawnA = await api(USER.aoki, 'POST', `/quotes/${legPendingNoDisc.quote.id}/withdraw`, { version: repLegDetail.body.version });
  assert.equal(withdrawnA.status, 200);
  assert.equal(withdrawnA.body.status, 'draft');
  assert.equal(withdrawnA.body.requires_approval, false);
  assert.deepEqual(withdrawnA.body.approval_reasons, []);
  assert.equal(withdrawnA.body.hash_version, 3);
  const confirmA = await api(USER.aoki, 'POST', `/quotes/${legPendingNoDisc.quote.id}/confirm`, { version: withdrawnA.body.version });
  assert.equal(confirmA.status, 200);
  const contractA = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: legPendingNoDisc.quote.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(contractA.status, 201);
  const expectedV3A = quoteContentHash({
    quote_number: legPendingNoDisc.quote.quote_number, title: legPendingNoDisc.quote.title, valid_until: null, notes: '',
    content_revision: 1, tax_rounding: 'floor', price_book_id: null, hash_version: 3,
  }, [{
    line_no: 1, product_id: prod.id, description: prod.name, quantity: 1,
    base_list_unit_price: 100000, price_book_unit_price: null, list_unit_price: 100000,
    min_unit_price: 90000, unit_price: 100000, discount_bp: 0, gross_amount: 100000, discount_amount: 0,
    net_amount: 100000, tax_rate_bp: 1000, cost_unit_price: 50000, billing_cycle: 'one_time',
  }]);
  const dirContractA = await api(USER.director, 'GET', `/contracts/${contractA.body.id}`);
  assert.equal(dirContractA.body.source_quote_hash, expectedV3A);
  assert.notEqual(dirContractA.body.source_quote_hash, legPendingNoDisc.v2Hash);

  // (b) Legacy v2 approved (margin_floor only, no discount): confirm 409 -> withdraw recalculates -> direct confirm -> contract uses v3 hash, NOT stale v2 approval hash
  const legApprovedNoDisc = await makeLegacyV2Quote('旧v2承認済み不要化', 'approved', 100000, '00000000-0000-4000-8000-999900000002');
  assert.equal((await api(USER.aoki, 'POST', `/quotes/${legApprovedNoDisc.quote.id}/confirm`, { version: legApprovedNoDisc.quote.version })).status, 409);
  const withdrawnB = await api(USER.aoki, 'POST', `/quotes/${legApprovedNoDisc.quote.id}/withdraw`, { version: legApprovedNoDisc.quote.version });
  assert.equal(withdrawnB.status, 200);
  assert.equal(withdrawnB.body.requires_approval, false);
  assert.deepEqual(withdrawnB.body.approval_reasons, []);
  assert.equal(withdrawnB.body.hash_version, 3);
  const confirmB = await api(USER.aoki, 'POST', `/quotes/${legApprovedNoDisc.quote.id}/confirm`, { version: withdrawnB.body.version });
  assert.equal(confirmB.status, 200);
  const contractB = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: legApprovedNoDisc.quote.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(contractB.status, 201);
  const expectedV3B = quoteContentHash({
    quote_number: legApprovedNoDisc.quote.quote_number, title: legApprovedNoDisc.quote.title, valid_until: null, notes: '',
    content_revision: 1, tax_rounding: 'floor', price_book_id: null, hash_version: 3,
  }, [{
    line_no: 1, product_id: prod.id, description: prod.name, quantity: 1,
    base_list_unit_price: 100000, price_book_unit_price: null, list_unit_price: 100000,
    min_unit_price: 90000, unit_price: 100000, discount_bp: 0, gross_amount: 100000, discount_amount: 0,
    net_amount: 100000, tax_rate_bp: 1000, cost_unit_price: 50000, billing_cycle: 'one_time',
  }]);
  const dirContractB = await api(USER.director, 'GET', `/contracts/${contractB.body.id}`);
  assert.equal(dirContractB.body.source_quote_hash, expectedV3B);
  assert.notEqual(dirContractB.body.source_quote_hash, legApprovedNoDisc.v2Hash);

  // (c) Legacy v2 pending_approval (still below_min_price under v3): withdraw keeps requires_approval=true -> resubmit -> approve -> confirm -> v3 contract hash
  const legPendingStillReq = await makeLegacyV2Quote('旧v2承認待ち要再申請', 'pending_approval', 89000, '00000000-0000-4000-8000-999900000003');
  const withdrawnC = await api(USER.aoki, 'POST', `/quotes/${legPendingStillReq.quote.id}/withdraw`, { version: legPendingStillReq.quote.version });
  assert.equal(withdrawnC.status, 200);
  assert.equal(withdrawnC.body.requires_approval, true);
  assert.ok(withdrawnC.body.approval_reasons.includes('below_min_price'));
  assert.equal(withdrawnC.body.hash_version, 3);
  const resubC = await api(USER.aoki, 'POST', `/quotes/${legPendingStillReq.quote.id}/submit`, { version: withdrawnC.body.version });
  assert.equal(resubC.status, 200);
  const decC = await api(USER.director, 'POST', `/approvals/${resubC.body.latest_approval.id}/decide`, { decision: 'approved', note: 'v3 ok' });
  assert.equal(decC.status, 200);
  const confC = await api(USER.aoki, 'POST', `/quotes/${legPendingStillReq.quote.id}/confirm`, { version: resubC.body.version + 1 });
  assert.equal(confC.status, 200);
  const contractC = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: legPendingStillReq.quote.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(contractC.status, 201);
  const dirContractC = await api(USER.director, 'GET', `/contracts/${contractC.body.id}`);
  assert.equal(dirContractC.body.source_quote_hash, decC.body.content_hash);

  // (d) Exact canonical hash matching for confirmed v1 and v2 quotes (with and without approval records)
  // Explicit hash_version=1 MUST use v1 payload even when cost_unit_price > 0.
  const qv1 = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '確定v1見積', lines: [{ productId: prod.id, quantity: 1, unitPrice: 100000 }],
  });
  await db.write((q) => q("update rock.quote set status = 'confirmed', hash_version = 1, confirmed_by = $2, confirmed_at = now() where id = $1", [qv1.body.id, USER.aoki]));
  const expectedV1Hash = sha256Json({
    quote: {
      quote_number: qv1.body.quote_number, title: '確定v1見積', validUntil: null, notes: '', content_revision: 1,
    },
    lines: [[1, prod.id, prod.name, 1, 100000, 100000, 0, 100000, 0, 100000, 1000]],
  });
  const c1 = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: qv1.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(c1.status, 201);
  const c1Dir = await api(USER.director, 'GET', `/contracts/${c1.body.id}`);
  assert.equal(c1Dir.body.source_quote_hash, expectedV1Hash);

  const qv1WithApproval = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '確定v1承認あり', lines: [{ productId: prod.id, quantity: 1, unitPrice: 100000 }],
  });
  const expectedV1ApprHash = sha256Json({
    quote: {
      quote_number: qv1WithApproval.body.quote_number, title: '確定v1承認あり', validUntil: null, notes: '', content_revision: 1,
    },
    lines: [[1, prod.id, prod.name, 1, 100000, 100000, 0, 100000, 0, 100000, 1000]],
  });
  await db.write(async (q) => {
    await q("update rock.quote set status = 'confirmed', hash_version = 1, confirmed_by = $2, confirmed_at = now() where id = $1", [qv1WithApproval.body.id, USER.aoki]);
    await q(
      `insert into rock.quote_approval
         (tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by, decided_by, decided_at)
       values ($1, $2, 1, $3, 'rock-discount-v1:legacy', 'host', 'approved', $4, $5, now())`,
      [TENANT, qv1WithApproval.body.id, expectedV1ApprHash, USER.aoki, USER.east],
    );
  });
  const c1WithAppr = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: qv1WithApproval.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(c1WithAppr.status, 201);
  assert.equal((await api(USER.director, 'GET', `/contracts/${c1WithAppr.body.id}`)).body.source_quote_hash, expectedV1ApprHash);

  const qv2NoApproval = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '確定v2承認なし', lines: [{ productId: prod.id, quantity: 1, unitPrice: 100000 }],
  });
  const expectedV2Hash = sha256Json({
    version: 2,
    quote: {
      quote_number: qv2NoApproval.body.quote_number, title: '確定v2承認なし', validUntil: null, notes: '',
      content_revision: 1, tax_rounding: 'floor', price_book_id: null,
    },
    lines: [[1, prod.id, prod.name, 1, 100000, null, 100000, 0, 100000, 0, 100000, 1000, 50000, 'one_time']],
  });
  await db.write((q) => q("update rock.quote set status = 'confirmed', hash_version = 2, confirmed_by = $2, confirmed_at = now() where id = $1", [qv2NoApproval.body.id, USER.aoki]));
  const c2NoAppr = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: qv2NoApproval.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(c2NoAppr.status, 201);
  const c2NoApprDir = await api(USER.director, 'GET', `/contracts/${c2NoAppr.body.id}`);
  assert.equal(c2NoApprDir.body.source_quote_hash, expectedV2Hash);
  const c2NoApprRep = await api(USER.aoki, 'GET', `/contracts/${c2NoAppr.body.id}`);
  assert.equal('source_quote_hash' in c2NoApprRep.body, false);

  const qv2WithApproval = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '確定v2承認あり', lines: [{ productId: prod.id, quantity: 1, unitPrice: 100000 }],
  });
  const expectedV2ApprHash = sha256Json({
    version: 2,
    quote: {
      quote_number: qv2WithApproval.body.quote_number, title: '確定v2承認あり', validUntil: null, notes: '',
      content_revision: 1, tax_rounding: 'floor', price_book_id: null,
    },
    lines: [[1, prod.id, prod.name, 1, 100000, null, 100000, 0, 100000, 0, 100000, 1000, 50000, 'one_time']],
  });
  await db.write(async (q) => {
    await q("update rock.quote set status = 'confirmed', hash_version = 2, confirmed_by = $2, confirmed_at = now() where id = $1", [qv2WithApproval.body.id, USER.aoki]);
    await q(
      `insert into rock.quote_approval
         (tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by, decided_by, decided_at)
       values ($1, $2, 1, $3, 'rock-discount-v2:legacy', 'host', 'approved', $4, $5, now())`,
      [TENANT, qv2WithApproval.body.id, expectedV2ApprHash, USER.aoki, USER.east],
    );
  });
  const c2WithAppr = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: qv2WithApproval.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(c2WithAppr.status, 201);
  assert.equal((await api(USER.director, 'GET', `/contracts/${c2WithAppr.body.id}`)).body.source_quote_hash, expectedV2ApprHash);
});

test('approval edit invalidation, product minUnitPrice filter, CSV import, and admin warnings', async () => {
  const wBelow = await api(USER.director, 'POST', '/products', {
    code: 'MUP-WARN-BELOW', name: '警告下回る', unitPrice: 100000, minUnitPrice: 40000, costPrice: 50000,
  });
  assert.equal(wBelow.status, 201);
  assert.ok(wBelow.body.warnings.some((w: any) => w.code === 'MIN_PRICE_BELOW_COST'));

  const wEqual = await api(USER.director, 'POST', '/products', {
    code: 'MUP-WARN-EQ', name: '警告同額', unitPrice: 100000, minUnitPrice: 50000, costPrice: 50000,
  });
  assert.equal(wEqual.status, 201);
  assert.ok(wEqual.body.warnings.some((w: any) => w.code === 'MIN_PRICE_EQUALS_COST'));

  // Free/sample product (costPrice = 0, minUnitPrice = 0) intentionally skips MIN_PRICE_EQUALS_COST.
  const wZeroZero = await api(USER.director, 'POST', '/products', {
    code: 'MUP-WARN-ZERO', name: '無料サンプル', unitPrice: 0, minUnitPrice: 0, costPrice: 0,
  });
  assert.equal(wZeroZero.status, 201);
  assert.equal((wZeroZero.body.warnings ?? []).some((w: any) => w.code === 'MIN_PRICE_EQUALS_COST'), false);

  const wUnsetListLow = await api(USER.director, 'POST', '/products', {
    code: 'MUP-WARN-UNSET', name: '警告未設定定価割', unitPrice: 40000, costPrice: 50000,
  });
  assert.equal(wUnsetListLow.status, 201);
  assert.ok(wUnsetListLow.body.warnings.some((w: any) => w.code === 'LIST_PRICE_BELOW_COST_WITH_UNSET_MIN'));

  const unsetList = await api(USER.director, 'GET', '/products?minUnitPrice=unset');
  assert.equal(unsetList.status, 200);
  assert.ok(unsetList.body.some((p: any) => p.code === 'MUP-WARN-UNSET'));
  assert.equal(unsetList.body.some((p: any) => p.code === 'MUP-WARN-BELOW'), false);

  const setList = await api(USER.director, 'GET', '/products?minUnitPrice=set');
  assert.equal(setList.status, 200);
  assert.ok(setList.body.some((p: any) => p.code === 'MUP-WARN-BELOW'));
  assert.equal(setList.body.some((p: any) => p.code === 'MUP-WARN-UNSET'), false);

  assert.equal((await api(USER.director, 'GET', '/products?minUnitPrice=bogus')).status, 422);

  const impWith = await api(USER.director, 'POST', '/imports/products', {
    csv: '商品コード,商品名,定価,最低単価,既定税率\nCSV-MUP-1,CSV商品1,10000,8500,10\nCSV-MUP-2,CSV商品2,20000,,10\n',
  });
  assert.equal(impWith.status, 200);
  assert.equal(impWith.body.imported, 2);

  const impWithout = await api(USER.director, 'POST', '/imports/products', {
    csv: 'code,name,unitPrice\nCSV-MUP-3,CSV商品3,30000\n',
  });
  assert.equal(impWithout.status, 200);
  assert.equal(impWithout.body.imported, 1);

  const allProducts = await api(USER.director, 'GET', '/products');
  assert.equal(allProducts.body.find((p: any) => p.code === 'CSV-MUP-1').min_unit_price, 8500);
  assert.equal(allProducts.body.find((p: any) => p.code === 'CSV-MUP-2').min_unit_price, null);
  assert.equal(allProducts.body.find((p: any) => p.code === 'CSV-MUP-3').min_unit_price, null);

  const deal = await openDealFor(USER.aoki, '承認後変更検出');
  const q = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '改ざん検証', lines: [{ productId: wBelow.body.id, quantity: 1, unitPrice: 80000 }],
  });
  const sub = await api(USER.aoki, 'POST', `/quotes/${q.body.id}/submit`, { version: q.body.version });
  const dec = await api(USER.director, 'POST', `/approvals/${sub.body.latest_approval.id}/decide`, { decision: 'approved', note: 'ok' });
  assert.equal(dec.status, 200);
  await db.write((qx) => qx("update rock.quote set notes = 'changed after approve' where id = $1", [q.body.id]));
  const conf = await api(USER.aoki, 'POST', `/quotes/${q.body.id}/confirm`, { version: sub.body.version + 1 });
  assert.equal(conf.status, 409);
});

test('migration 051 upgrades pre-051 database in place, respects threshold setting, preserves composite checks/contracts, and is idempotent', async () => {
  const migDb = 'rock_mvp_test_mig051_upgrade';
  const admin = new pg.Client(ADMIN_URL);
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${migDb} with (force)`);
    await admin.query(`create database ${migDb}`);
  } finally {
    await admin.end();
  }

  const c = new pg.Client({ connectionString: dbUrl(migDb), options: '-c timezone=Asia/Tokyo' });
  try {
    await c.connect();
    await c.query('begin');
    const roleLiteral = `'${appPassword().replaceAll("'", "''")}'`;
    const roleExists = await c.query('select 1 from pg_roles where rolname = $1', [APP_ROLE]);
    if (roleExists.rowCount) await c.query(`alter role "${APP_ROLE}" with login password ${roleLiteral}`);
    else await c.query(`create role "${APP_ROLE}" login password ${roleLiteral}`);

    const schemaSql = readFileSync(new URL('../../../packages/db/src/schema.sql', import.meta.url), 'utf8');
    await c.query(schemaSql);
    const { seed } = await import('@rock/db/seed');
    await seed((s, p) => c.query(s, p as any[]));
    await c.query(`create table rock.schema_migration (
      version text primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now()
    )`);

    const migDir = new URL('../../../packages/db/migrations/', import.meta.url);
    const files = readdirSync(migDir)
      .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
      .sort((a, b) => a.localeCompare(b));
    for (const file of files.filter((f) => f < '051_')) {
      await c.query(readFileSync(new URL(file, migDir), 'utf8'));
    }

    // Add both a custom composite CHECK and a custom single-column CHECK on hash_version to confirm neither is dropped.
    await c.query('alter table rock.quote add constraint test_custom_composite_check check (hash_version >= 1 and subtotal >= 0)');
    await c.query('alter table rock.quote add constraint test_custom_single_col_check check (hash_version <> 99)');

    const dealRow = (await c.query('select id, account_id from rock.deal where tenant_id = $1 order by id limit 1', [TENANT])).rows[0];
    const dealId = dealRow.id as string;
    const accountId = dealRow.account_id as string;
    const prodId = (await c.query('select id from rock.product where tenant_id = $1 order by id limit 1', [TENANT])).rows[0].id as string;

    const insertPre051Quote = async (
      quoteNumber: string,
      status: string,
      discountTotal: number,
      total: number,
    ) => {
      const qRow = (await c.query(
        `insert into rock.quote
           (tenant_id, deal_id, quote_number, title, status, subtotal, discount_total, total,
            cost_total, gross_profit, gross_margin_bp, hash_version, requires_approval, approval_reasons, created_by)
         values ($1, $2, $3, $3, $4, 100000, $5, $6, 90000, $7, 1000, 2, true, '["margin_floor"]'::jsonb, $8)
         returning id`,
        [TENANT, dealId, quoteNumber, status, discountTotal, total, total - 90000, USER.aoki],
      )).rows[0];
      await c.query(
        `insert into rock.quote_line
           (tenant_id, quote_id, line_no, product_id, description, quantity,
            base_list_unit_price, list_unit_price, unit_price, discount_bp,
            gross_amount, discount_amount, net_amount, cost_unit_price)
         values ($1, $2, 1, $3, '移行検証明細', 1, 100000, 100000, $4, $5, 100000, $6, $4, 90000)`,
        [TENANT, qRow.id, prodId, total, discountTotal === 0 ? 0 : 600, discountTotal],
      );
      return qRow.id as string;
    };

    const draftNoDiscount = await insertPre051Quote('Q-MIG-DRAFT-NODISC', 'draft', 0, 100000);
    const draftDiscounted6Pct = await insertPre051Quote('Q-MIG-DRAFT-DISC6', 'draft', 6000, 94000);
    const pendingRow = await insertPre051Quote('Q-MIG-PENDING', 'pending_approval', 0, 100000);
    const approvedRow = await insertPre051Quote('Q-MIG-APPROVED', 'approved', 0, 100000);
    const confirmedRow = await insertPre051Quote('Q-MIG-CONFIRMED', 'confirmed', 0, 100000);

    // Insert pre-051 confirmed v1 (with/without approval) and v2 (with approval) quotes to verify post-migration contract creation.
    const insertPre051ConfirmedForContract = async (quoteNumber: string, hashVersion: 1 | 2, withApproval: boolean) => {
      const qRow = (await c.query(
        `insert into rock.quote
           (tenant_id, deal_id, quote_number, title, status, subtotal, discount_total, total,
            cost_total, gross_profit, gross_margin_bp, hash_version, requires_approval, approval_reasons,
            confirmed_by, confirmed_at, created_by)
         values ($1, $2, $3, $3, 'confirmed', 100000, 0, 100000, 90000, 10000, 1000, $4, false, '[]'::jsonb, $5, now(), $5)
         returning id`,
        [TENANT, dealId, quoteNumber, hashVersion, USER.aoki],
      )).rows[0];
      await c.query(
        `insert into rock.quote_line
           (tenant_id, quote_id, line_no, product_id, description, quantity,
            base_list_unit_price, list_unit_price, unit_price, discount_bp,
            gross_amount, discount_amount, net_amount, tax_rate_bp, cost_unit_price, billing_cycle)
         values ($1, $2, 1, $3, '旧スキーマ明細', 1, 100000, 100000, 100000, 0, 100000, 0, 100000, 1000, 90000, 'one_time')`,
        [TENANT, qRow.id, prodId],
      );
      const expectedHash = hashVersion === 1
        ? sha256Json({
          quote: { quote_number: quoteNumber, title: quoteNumber, validUntil: null, notes: '', content_revision: 1 },
          lines: [[1, prodId, '旧スキーマ明細', 1, 100000, 100000, 0, 100000, 0, 100000, 1000]],
        })
        : sha256Json({
          version: 2,
          quote: { quote_number: quoteNumber, title: quoteNumber, validUntil: null, notes: '', content_revision: 1, tax_rounding: 'floor', price_book_id: null },
          lines: [[1, prodId, '旧スキーマ明細', 1, 100000, null, 100000, 0, 100000, 0, 100000, 1000, 90000, 'one_time']],
        });
      if (withApproval) {
        await c.query(
          `insert into rock.quote_approval
             (tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by, decided_by, decided_at)
           values ($1, $2, 1, $3, $4, 'host', 'approved', $5, $6, now())`,
          [TENANT, qRow.id, expectedHash, hashVersion === 1 ? 'rock-discount-v1:legacy' : 'rock-discount-v2:legacy', USER.aoki, USER.east],
        );
      }
      return { id: qRow.id as string, expectedHash };
    };
    const oldV1NoAppr = await insertPre051ConfirmedForContract('Q-MIG-V1-NOAPPR', 1, false);
    const oldV1WithAppr = await insertPre051ConfirmedForContract('Q-MIG-V1-APPR', 1, true);
    const oldV2WithAppr = await insertPre051ConfirmedForContract('Q-MIG-V2-APPR', 2, true);

    const existingContractHash = 'a'.repeat(64);
    const contractRow = (await c.query(
      `insert into rock.contract
         (tenant_id, contract_number, account_id, deal_id, title, status, start_date, end_date,
          billing_cycle, total_amount, source_quote_id, source_quote_revision, source_quote_hash, owner_id, created_by)
       values ($1, 'C-MIG-KEEP', $2, $3, '既存契約', 'active', '2027-01-01', '2027-12-31',
               'annual', 100000, $4, 1, $5, $6, $6)
       returning id`,
      [TENANT, accountId, dealId, confirmedRow, existingContractHash, USER.aoki],
    )).rows[0];

    // Configure non-default 5% (500bp) discount threshold and apply migration 051 TWICE (idempotency check).
    await c.query("select set_config('rock.discount_approval_threshold_bp', '500', true)");
    const sql051 = readFileSync(new URL('051_product_min_unit_price_approval.sql', migDir), 'utf8');
    await c.query(sql051);
    await c.query(sql051);
    await c.query('commit');

    const rows = (await c.query(
      'select id, status, requires_approval, approval_reasons from rock.quote where id = any($1::uuid[])',
      [[draftNoDiscount, draftDiscounted6Pct, pendingRow, approvedRow, confirmedRow]],
    )).rows;
    const byId = new Map(rows.map((r) => [r.id as string, r]));

    assert.equal(byId.get(draftNoDiscount)?.requires_approval, false);
    assert.deepEqual(byId.get(draftNoDiscount)?.approval_reasons, []);

    const discReasons = byId.get(draftDiscounted6Pct)?.approval_reasons as string[];
    assert.equal(byId.get(draftDiscounted6Pct)?.requires_approval, true);
    assert.ok(discReasons.includes('below_min_price'), `expected below_min_price in ${discReasons}`);
    assert.ok(discReasons.includes('discount_threshold'), `expected discount_threshold (500bp) in ${discReasons}`);

    for (const nonDraftId of [pendingRow, approvedRow, confirmedRow]) {
      assert.equal(byId.get(nonDraftId)?.requires_approval, true);
      assert.deepEqual(byId.get(nonDraftId)?.approval_reasons, ['margin_floor']);
    }

    const keptContract = (await c.query(
      'select source_quote_id, source_quote_hash, total_amount from rock.contract where id = $1',
      [contractRow.id],
    )).rows[0];
    assert.equal(keptContract.source_quote_id, confirmedRow);
    assert.equal(keptContract.source_quote_hash, existingContractHash);
    assert.equal(Number(keptContract.total_amount), 100000);

    const constraints = (await c.query(
      "select conname from pg_constraint where conrelid = 'rock.quote'::regclass and contype = 'c'",
    )).rows.map((r) => r.conname as string);
    assert.ok(constraints.includes('test_custom_composite_check'), `composite constraint dropped: ${constraints.join(', ')}`);
    assert.ok(constraints.includes('test_custom_single_col_check'), `custom single-col constraint dropped: ${constraints.join(', ')}`);
    assert.ok(constraints.includes('quote_hash_version_check'));
    assert.ok(constraints.includes('quote_cost_total_check'));

    // Spin up app against the upgraded pre-051 database and verify contract creation preserves exact v1/v2 hashes.
    const migAppDb = openDb(migDb);
    try {
      const migApp = createApp(migAppDb);
      const migApi = async (user: string, method: string, path: string, body?: unknown) => {
        const res = await migApp.request(`/api${path}`, {
          method,
          headers: { 'content-type': 'application/json', 'x-rock-user': user },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, body: (await res.json()) as any };
      };
      for (const sample of [oldV1NoAppr, oldV1WithAppr, oldV2WithAppr]) {
        const createdC = await migApi(USER.aoki, 'POST', '/contracts', {
          fromQuoteId: sample.id, startDate: '2027-01-01', endDate: '2027-12-31',
        });
        assert.equal(createdC.status, 201, JSON.stringify(createdC.body));
        assert.equal('source_quote_hash' in createdC.body, false);
        const dirC = await migApi(USER.director, 'GET', `/contracts/${createdC.body.id}`);
        assert.equal(dirC.status, 200);
        assert.equal(dirC.body.source_quote_hash, sample.expectedHash);
      }
    } finally {
      await migAppDb.close();
    }
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    await c.end().catch(() => undefined);
    const cleanup = new pg.Client(ADMIN_URL);
    await cleanup.connect();
    try {
      await cleanup.query(`drop database if exists ${migDb} with (force)`);
    } finally {
      await cleanup.end();
    }
  }
});
