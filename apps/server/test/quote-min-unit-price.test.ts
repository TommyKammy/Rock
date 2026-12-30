import assert from 'node:assert/strict';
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
        || k === 'product_code' || k === 'source_quote_number' || k === 'contract_number'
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

test('line-level min_unit_price boundaries, discount %, price book, multi-quantity, and mixed lines', async () => {
  const prod = await createProduct('MUP-BOUND', 100000, 80000, 50000);
  const prodHigh = await createProduct('MUP-HIGH', 200000, 150000, 50000);
  const deal = await openDealFor(USER.aoki, '最低単価境界検証');

  // 1 yen below min_unit_price
  const below = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '1円下', lines: [{ productId: prod.id, quantity: 1, unitPrice: 79999 }],
  });
  assert.equal(below.status, 201);
  assert.equal(below.body.requires_approval, true);
  assert.ok(below.body.approval_reasons.includes('below_min_price'));

  // Exact min_unit_price (20% discount also triggers discount_threshold, verify below_min_price is absent)
  const atMin = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '同額', lines: [{ productId: prod.id, quantity: 1, unitPrice: 80000 }],
  });
  assert.equal(atMin.status, 201);
  assert.equal(atMin.body.approval_reasons.includes('below_min_price'), false);
  assert.ok(atMin.body.approval_reasons.includes('discount_threshold'));

  // 1 yen above min_unit_price with discount <= threshold
  const prodNear = await createProduct('MUP-NEAR', 100000, 92000, 50000);
  const above = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '1円上', lines: [{ productId: prodNear.id, quantity: 1, unitPrice: 92001 }],
  });
  assert.equal(above.status, 201);
  assert.equal(above.body.requires_approval, false);
  assert.deepEqual(above.body.approval_reasons, []);

  // Discount percent pushing line below min_unit_price with quantity > 1
  const discBelow = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '値引き率×数量', lines: [{ productId: prodNear.id, quantity: 3, unitPrice: 100000, discountPercent: 8.01 }],
  });
  assert.equal(discBelow.status, 201);
  assert.equal(discBelow.body.requires_approval, true);
  assert.deepEqual(discBelow.body.approval_reasons, ['below_min_price']);

  // Price book unit price below min_unit_price requires approval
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

  // Per-line rule: one line below min_unit_price mixed with one high-margin line still triggers below_min_price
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

  // Unset: selling below list requires approval; selling at list passes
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

  // Zero: allows down to 0 without below_min_price
  const zeroAt = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, lines: [{ productId: pZero.id, quantity: 1, unitPrice: 95000 }],
  });
  assert.equal(zeroAt.body.requires_approval, false);
  assert.deepEqual(zeroAt.body.approval_reasons, []);
  const zeroFree = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, lines: [{ productId: pZero.id, quantity: 1, unitPrice: 0 }],
  });
  assert.equal(zeroFree.body.approval_reasons.includes('below_min_price'), false);

  // Equal to list: 1 yen below triggers below_min_price
  const listBelow = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, lines: [{ productId: pList.id, quantity: 1, unitPrice: 99999 }],
  });
  assert.equal(listBelow.body.requires_approval, true);
  assert.deepEqual(listBelow.body.approval_reasons, ['below_min_price']);
});

test('non-cost-reader responses match across different product costs including cost_total overflow', async () => {
  const lowCost = await createProduct('MUP-COST-LOW', 100000, 95000, 10000);
  const highCost = await createProduct('MUP-COST-HIGH', 100000, 95000, 500000);
  const deal = await openDealFor(USER.aoki, 'DTO一貫性検証');

  const exerciseFlow = async (caller: string, prodId: string, qty: number, unitPrice: number, title: string, doApprove: boolean) => {
    const flowDeal = await openDealFor(caller, `DTO検証-${title}`);
    const created = await api(caller, 'POST', '/quotes', {
      dealId: flowDeal.id, title, lines: [{ productId: prodId, quantity: qty, unitPrice }],
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));

    const updated = await api(caller, 'PATCH', `/quotes/${created.body.id}`, {
      version: created.body.version, title: `${title}-u`,
    });
    assert.equal(updated.status, 200);

    const submitted = await api(caller, 'POST', `/quotes/${created.body.id}/submit`, { version: updated.body.version });
    assert.equal(submitted.status, 200);
    const approvalId = submitted.body.latest_approval.id;

    // Approve using admin so we can also confirm & convert to contract
    if (doApprove) {
      const dec = await api(USER.director, 'POST', `/approvals/${approvalId}/decide`, { decision: 'approved', note: 'ok' });
      assert.equal(dec.status, 200);
    }

    const qDetail = await api(caller, 'GET', `/quotes/${created.body.id}`);
    assert.equal(qDetail.status, 200);
    const qList = await api(caller, 'GET', `/quotes?dealId=${flowDeal.id}`);
    assert.equal(qList.status, 200);
    const qListItem = qList.body.find((x: any) => x.id === created.body.id);
    const aDetail = await api(caller, 'GET', `/approvals/${approvalId}`);
    assert.equal(aDetail.status, 200);

    const confirmed = await api(caller, 'POST', `/quotes/${created.body.id}/confirm`, { version: qDetail.body.version });
    assert.equal(confirmed.status, 200);

    const contract = await api(caller, 'POST', '/contracts', {
      fromQuoteId: created.body.id, startDate: '2027-01-01', endDate: '2027-12-31',
    });
    assert.equal(contract.status, 201);
    const cList = await api(caller, 'GET', '/contracts');
    const cListItem = cList.body.find((x: any) => x.id === contract.body.id);
    const cDetail = await api(caller, 'GET', `/contracts/${contract.body.id}`);

    return {
      created: created.body,
      updated: updated.body,
      submitted: submitted.body,
      qDetail: qDetail.body,
      qListItem,
      aDetail: aDetail.body,
      confirmed: confirmed.body,
      contract: contract.body,
      cListItem,
      cDetail: cDetail.body,
      quoteId: created.body.id as string,
      approvalId: approvalId as string,
    };
  };

  // Rep comparison
  const repLow = await exerciseFlow(USER.aoki, lowCost.id, 1, 90000, 'RepLow', true);
  const repHigh = await exerciseFlow(USER.aoki, highCost.id, 1, 90000, 'RepHigh', true);
  for (const key of ['created', 'updated', 'submitted', 'qDetail', 'qListItem', 'aDetail', 'confirmed', 'contract', 'cListItem', 'cDetail'] as const) {
    assert.deepEqual(normalizeDynamic(repLow[key]), normalizeDynamic(repHigh[key]), `rep mismatch at ${key}`);
  }
  assert.equal('content_hash' in repLow.submitted.latest_approval, false);
  assert.equal('policy_version' in repLow.submitted.latest_approval, false);
  assert.equal('content_hash' in repLow.aDetail, false);
  assert.equal('policy_version' in repLow.aDetail, false);
  assert.equal('min_gross_margin_bp' in repLow.aDetail, false);
  assert.equal('source_quote_hash' in repLow.contract, false);
  assert.equal('source_quote_hash' in repLow.cDetail, false);

  // Cost-denied manager comparison (also covers GET /approvals, CSV export, and XLSX export)
  await setManagerCostDeny(true);
  try {
    const mgrLow = await exerciseFlow(USER.east, lowCost.id, 1, 90000, 'MgrLow', true);
    const mgrHigh = await exerciseFlow(USER.east, highCost.id, 1, 90000, 'MgrHigh', true);
    for (const key of ['created', 'updated', 'submitted', 'qDetail', 'qListItem', 'aDetail', 'confirmed', 'contract', 'cListItem', 'cDetail'] as const) {
      assert.deepEqual(normalizeDynamic(mgrLow[key]), normalizeDynamic(mgrHigh[key]), `denied manager mismatch at ${key}`);
    }
    const mgrApprovals = await api(USER.east, 'GET', '/approvals?status=all');
    assert.equal(mgrApprovals.status, 200);
    // listApprovals excludes a caller's own requests (a.requested_by <> $2), so verify on USER.aoki's requests.
    const al = mgrApprovals.body.find((x: any) => x.id === repLow.approvalId);
    const ah = mgrApprovals.body.find((x: any) => x.id === repHigh.approvalId);
    assert.ok(al && ah);
    assert.equal('content_hash' in al, false);
    assert.equal('policy_version' in al, false);
    assert.equal('cost_total' in al, false);
    assert.equal('min_gross_margin_bp' in al, false);
    assert.deepEqual(normalizeDynamic(al), normalizeDynamic(ah));

    const csv = await api(USER.east, 'GET', '/exports/quotes');
    assert.equal(csv.status, 200);
    const csvLines = csv.body.toString('utf8').trim().split(/\r?\n/);
    const headerCols = csvLines[0].split(',');
    assert.equal(headerCols.includes('cost_total'), false);
    assert.equal(headerCols.includes('content_hash'), false);
    assert.equal(headerCols.includes('policy_version'), false);
    const skipCsvCols = new Set(['id', 'deal_id', 'deal_name', 'quote_number', 'title']);
    const normCsvRow = (line: string) => line.split(',').filter((_, idx) => !skipCsvCols.has(headerCols[idx]));
    const csvLow = normCsvRow(csvLines.find((l: string) => l.startsWith(mgrLow.quoteId))!);
    const csvHigh = normCsvRow(csvLines.find((l: string) => l.startsWith(mgrHigh.quoteId))!);
    assert.deepEqual(csvLow, csvHigh);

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
    for (const forbidden of [/原価/, /cost/i, /ハッシュ/, /hash/i, /ポリシー/, /policy/i, /粗利/, /margin/i]) {
      assert.equal(headers.some((h) => forbidden.test(h)), false, `unexpected column matching ${forbidden}: ${headers.join(', ')}`);
    }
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
    const xlsxLow = findRowCells(mgrLow.created.quote_number);
    const xlsxHigh = findRowCells(mgrHigh.created.quote_number);
    assert.ok(xlsxLow && xlsxHigh);
    assert.deepEqual(normXlsxRow(xlsxLow), normXlsxRow(xlsxHigh));

    // Cost total overflow (> 1e12) under cost-denied manager: saves without 422 and matches normal quote response
    const overProdMgr = await createProduct('MUP-OVERFLOW-MGR', 100000, 95000, 2_000_000_000);
    const normProdMgr = await createProduct('MUP-NORMAL-MGR', 100000, 95000, 50000);
    const mgrDeal = await openDealFor(USER.east, '上限超過マネージャー検証');
    const mgrOver = await api(USER.east, 'POST', '/quotes', {
      dealId: mgrDeal.id, title: 'MgrOver', lines: [{ productId: overProdMgr.id, quantity: 600, unitPrice: 100000 }],
    });
    const mgrNorm = await api(USER.east, 'POST', '/quotes', {
      dealId: mgrDeal.id, title: 'MgrNorm', lines: [{ productId: normProdMgr.id, quantity: 600, unitPrice: 100000 }],
    });
    assert.equal(mgrOver.status, 201);
    assert.equal(mgrNorm.status, 201);
    assert.equal('cost_total' in mgrOver.body, false);
    assert.equal('cost_total_overflow' in mgrOver.body, false);
    assert.equal('gross_profit' in mgrOver.body, false);
    assert.deepEqual(normalizeDynamic(mgrOver.body), normalizeDynamic(mgrNorm.body));
  } finally {
    await setManagerCostDeny(false);
  }

  // Cost total overflow (> 1e12): saves without 422, flags cost_total_overflow for cost readers, omits for rep
  const overProd = await createProduct('MUP-OVERFLOW', 100000, 95000, 2_000_000_000);
  const normalProd = await createProduct('MUP-NORMAL-QTY', 100000, 95000, 50000);
  const overQuote = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: 'Over', lines: [{ productId: overProd.id, quantity: 600, unitPrice: 100000 }],
  });
  const normQuote = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: 'Norm', lines: [{ productId: normalProd.id, quantity: 600, unitPrice: 100000 }],
  });
  assert.equal(overQuote.status, 201);
  assert.equal(normQuote.status, 201);
  assert.deepEqual(normalizeDynamic(overQuote.body), normalizeDynamic(normQuote.body));

  const dirOver = await api(USER.director, 'GET', `/quotes/${overQuote.body.id}`);
  assert.equal(dirOver.status, 200);
  assert.equal(dirOver.body.cost_total_overflow, true);
  assert.equal(dirOver.body.cost_total, null);
  assert.equal(dirOver.body.gross_profit, null);
  assert.equal(dirOver.body.gross_margin_bp, null);
  assert.equal(typeof dirOver.body.lines[0].cost_unit_price, 'number');

  // Cost reader still sees full cost/margin/hash/policy on normal quotes
  const dirNorm = await api(USER.director, 'GET', `/quotes/${normQuote.body.id}`);
  assert.equal(dirNorm.body.cost_total_overflow, false);
  assert.equal(dirNorm.body.cost_total, 30000000);
  assert.equal(dirNorm.body.gross_profit, 30000000);
  assert.equal(dirNorm.body.gross_margin_bp, 5000);
});

test('legacy v1/v2 quotes: contract conversion, pending/approved policy invalidation, and reason mapping', async () => {
  const prod = await createProduct('MUP-LEGACY', 100000, 90000, 50000);
  const deal = await openDealFor(USER.aoki, '旧版見積検証');

  // Create a quote and simulate legacy v2 state with margin_floor reason
  const q1 = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '旧v2承認待ち', lines: [{ productId: prod.id, quantity: 1, unitPrice: 95000 }],
  });
  assert.equal(q1.status, 201);
  const v2Line = {
    line_no: 1, product_id: prod.id, description: prod.name, quantity: 1,
    base_list_unit_price: 100000, price_book_unit_price: null, list_unit_price: 100000,
    unit_price: 95000, discount_bp: 0, gross_amount: 100000, discount_amount: 5000,
    net_amount: 95000, tax_rate_bp: 1000, cost_unit_price: 50000, billing_cycle: 'one_time' as const,
  };
  const v2Hash = quoteContentHash({
    quote_number: q1.body.quote_number, title: q1.body.title, valid_until: null, notes: '',
    content_revision: 1, tax_rounding: 'floor', price_book_id: null, hash_version: 2,
  }, [v2Line]);
  const legacyApprovalId = '00000000-0000-4000-8000-999900000001';
  await db.write(async (q) => {
    await q(
      "update rock.quote set status = 'pending_approval', hash_version = 2, approval_reasons = '[\"margin_floor\"]'::jsonb, requires_approval = true where id = $1",
      [q1.body.id],
    );
    await q(
      `insert into rock.quote_approval (id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by)
       values ($1, $2, $3, 1, $4, 'rock-discount-v2:threshold_bp=1000;min_margin_bp=2000;rule=legacy', 'host', 'pending', $5)`,
      [legacyApprovalId, TENANT, q1.body.id, v2Hash, USER.aoki],
    );
  });

  // Rep receives mapped generic reason and no hash/policy
  const repLegacy = await api(USER.aoki, 'GET', `/quotes/${q1.body.id}`);
  assert.deepEqual(repLegacy.body.approval_reasons, ['approval_required']);
  assert.equal('content_hash' in repLegacy.body.latest_approval, false);
  assert.equal('policy_version' in repLegacy.body.latest_approval, false);

  // Manager can still see original stored reason and hash/policy
  const mgrLegacy = await api(USER.east, 'GET', `/approvals/${legacyApprovalId}`);
  assert.deepEqual(mgrLegacy.body.approval_reasons, ['margin_floor']);
  assert.equal(mgrLegacy.body.content_hash, v2Hash);

  // Pending v2 approval cannot be decided under v3 policy -> 409; withdraw & resubmit works
  const decideLegacy = await api(USER.east, 'POST', `/approvals/${legacyApprovalId}/decide`, { decision: 'approved', note: 'legacy' });
  assert.equal(decideLegacy.status, 409);

  const withdrawn = await api(USER.aoki, 'POST', `/quotes/${q1.body.id}/withdraw`, { version: repLegacy.body.version });
  assert.equal(withdrawn.status, 200);
  assert.equal(withdrawn.body.status, 'draft');

  // Legacy v2 approved quote cannot be confirmed directly -> 409
  const q2 = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '旧v2承認済み', lines: [{ productId: prod.id, quantity: 1, unitPrice: 95000 }],
  });
  await db.write(async (q) => {
    await q("update rock.quote set status = 'approved', hash_version = 2 where id = $1", [q2.body.id]);
    await q(
      `insert into rock.quote_approval (tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by, decided_by, decided_at)
       values ($1, $2, 1, repeat('d', 64), 'rock-discount-v2:legacy', 'host', 'approved', $3, $4, now())`,
      [TENANT, q2.body.id, USER.aoki, USER.east],
    );
  });
  const confirmLegacy = await api(USER.aoki, 'POST', `/quotes/${q2.body.id}/confirm`, { version: q2.body.version });
  assert.equal(confirmLegacy.status, 409);

  // Confirmed v1 and v2 quotes convert cleanly to contracts
  const qv1 = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '確定v1見積', lines: [{ productId: prod.id, quantity: 1, unitPrice: 100000 }],
  });
  await db.write((q) => q("update rock.quote set status = 'confirmed', hash_version = 1, confirmed_by = $2, confirmed_at = now() where id = $1", [qv1.body.id, USER.aoki]));
  const c1 = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: qv1.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(c1.status, 201);

  const qv2 = await api(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '確定v2見積', lines: [{ productId: prod.id, quantity: 1, unitPrice: 100000 }],
  });
  await db.write((q) => q("update rock.quote set status = 'confirmed', hash_version = 2, confirmed_by = $2, confirmed_at = now() where id = $1", [qv2.body.id, USER.aoki]));
  const c2 = await api(USER.aoki, 'POST', '/contracts', { fromQuoteId: qv2.body.id, startDate: '2027-01-01', endDate: '2027-12-31' });
  assert.equal(c2.status, 201);

  const c2Dir = await api(USER.director, 'GET', `/contracts/${c2.body.id}`);
  assert.equal(typeof c2Dir.body.source_quote_hash, 'string');
  const c2Rep = await api(USER.aoki, 'GET', `/contracts/${c2.body.id}`);
  assert.equal('source_quote_hash' in c2Rep.body, false);
});

test('approval edit invalidation, product minUnitPrice filter, CSV import, and admin warnings', async () => {
  // Admin save warnings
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

  const wUnsetListLow = await api(USER.director, 'POST', '/products', {
    code: 'MUP-WARN-UNSET', name: '警告未設定定価割', unitPrice: 40000, costPrice: 50000,
  });
  assert.equal(wUnsetListLow.status, 201);
  assert.ok(wUnsetListLow.body.warnings.some((w: any) => w.code === 'LIST_PRICE_BELOW_COST_WITH_UNSET_MIN'));

  // Filter minUnitPrice=unset / set / invalid
  const unsetList = await api(USER.director, 'GET', '/products?minUnitPrice=unset');
  assert.equal(unsetList.status, 200);
  assert.ok(unsetList.body.some((p: any) => p.code === 'MUP-WARN-UNSET'));
  assert.equal(unsetList.body.some((p: any) => p.code === 'MUP-WARN-BELOW'), false);

  const setList = await api(USER.director, 'GET', '/products?minUnitPrice=set');
  assert.equal(setList.status, 200);
  assert.ok(setList.body.some((p: any) => p.code === 'MUP-WARN-BELOW'));
  assert.equal(setList.body.some((p: any) => p.code === 'MUP-WARN-UNSET'), false);

  assert.equal((await api(USER.director, 'GET', '/products?minUnitPrice=bogus')).status, 422);

  // CSV import with optional minUnitPrice column and without it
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

  // Content modification after approval blocks confirmation (409)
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

test('migration 051 upgrades pre-051 database in place and recalculates draft quotes only', async () => {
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

    const dealId = (await c.query('select id from rock.deal where tenant_id = $1 order by id limit 1', [TENANT])).rows[0].id as string;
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
        [TENANT, qRow.id, prodId, total, discountTotal === 0 ? 0 : 500, discountTotal],
      );
      return qRow.id as string;
    };

    const draftNoDiscount = await insertPre051Quote('Q-MIG-DRAFT-NODISC', 'draft', 0, 100000);
    const draftDiscounted = await insertPre051Quote('Q-MIG-DRAFT-DISC', 'draft', 5000, 95000);
    const pendingRow = await insertPre051Quote('Q-MIG-PENDING', 'pending_approval', 0, 100000);
    const approvedRow = await insertPre051Quote('Q-MIG-APPROVED', 'approved', 0, 100000);
    const confirmedRow = await insertPre051Quote('Q-MIG-CONFIRMED', 'confirmed', 0, 100000);

    await c.query(readFileSync(new URL('051_product_min_unit_price_approval.sql', migDir), 'utf8'));
    await c.query('commit');

    const rows = (await c.query(
      'select id, status, requires_approval, approval_reasons from rock.quote where id = any($1::uuid[])',
      [[draftNoDiscount, draftDiscounted, pendingRow, approvedRow, confirmedRow]],
    )).rows;
    const byId = new Map(rows.map((r) => [r.id as string, r]));

    assert.equal(byId.get(draftNoDiscount)?.requires_approval, false);
    assert.deepEqual(byId.get(draftNoDiscount)?.approval_reasons, []);

    assert.equal(byId.get(draftDiscounted)?.requires_approval, true);
    assert.ok((byId.get(draftDiscounted)?.approval_reasons as string[]).includes('below_min_price'));

    for (const nonDraftId of [pendingRow, approvedRow, confirmedRow]) {
      assert.equal(byId.get(nonDraftId)?.requires_approval, true);
      assert.deepEqual(byId.get(nonDraftId)?.approval_reasons, ['margin_floor']);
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
