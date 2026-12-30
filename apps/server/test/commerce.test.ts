import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { openDb } from '@rock/db';

process.env.ROCK_APPROVAL_ENGINE = 'host';
process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
delete process.env.ROCK_DRAFLOW_DISABLED;

const DB = 'rock_mvp_test_commerce';
let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  // Set min_unit_price at 85% of list price on seeded demo products so discount-threshold cases exercise threshold_bp=1000 independently.
  await db.write((q) => q('update rock.product set min_unit_price = floor(unit_price * 0.85)'));
  app = createApp(db);
});
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
async function ok(user: string, method: string, path: string, body?: unknown, status = 200): Promise<any> {
  const r = await call(user, method, path, body);
  assert.equal(r.status, status, `${method} ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
}
async function openDeals(user: string): Promise<any[]> {
  return (await ok(user, 'GET', '/deals')).filter((d: any) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
}
async function products(user = USER.aoki): Promise<any[]> { return ok(user, 'GET', '/products'); }
async function auditAction(action: string, outcome?: string): Promise<any[]> {
  const rows = (await db.read((q) => q('select tenant_id from rock.quote limit 1'))).rows;
  const tenant = rows[0]?.tenant_id;
  if (!tenant) return [];
  return (await db.read((q) => q(
    `select action, outcome, object_type, object_id, detail from rock.audit_event where tenant_id = $1 and action = $2 ${outcome ? 'and outcome = $3' : ''} order by id desc`,
    outcome ? [tenant, action, outcome] : [tenant, action],
  ))).rows;
}
async function outboxTypes(): Promise<string[]> {
  return (await db.read((q) => q('select event_type from rock.outbox_event order by id'))).rows.map((r) => r.event_type);
}
const line = (product: any, quantity: number, extra: Record<string, unknown> = {}) => ({ productId: product.id, quantity, ...extra });
const hashRe = /^[0-9a-f]{64}$/;

test('products: admin-only management, validation, duplicate code, version CAS and archive filters', async () => {
  const seed = await products(USER.aoki);
  assert.ok(seed.length >= 10);
  assert.ok(seed.every((p: any) => p.active === true && typeof p.unit_price === 'number'));
  assert.equal((await call(USER.aoki, 'POST', '/products', { code: 'X', name: 'x', unitPrice: 100 })).status, 403);
  assert.equal((await call(USER.east, 'POST', '/products', { code: 'X', name: 'x', unitPrice: 100 })).status, 403);
  const deniedCreate = await auditAction('product.create', 'denied');
  assert.ok(deniedCreate.some((a) => a.detail?.reason === 'NO_GRANT'));

  const created = await ok(USER.director, 'POST', '/products', {
    code: 'SRV-ONBOARD', name: '導入伴走サービス', category: 'サービス', unit: '式', unitPrice: 500000, description: '合成データ',
  }, 201);
  assert.deepEqual([created.code, created.name, created.unit_price, created.active, created.version], ['SRV-ONBOARD', '導入伴走サービス', 500000, true, 1]);
  assert.equal((await call(USER.director, 'POST', '/products', { code: 'SRV-ONBOARD', name: '重複', unitPrice: 1 })).status, 409);
  for (const badBody of [
    { code: '', name: 'x', unitPrice: 1 }, { code: 'A', name: ' ', unitPrice: 1 }, { code: 'A', name: 'x', unitPrice: -1 },
    { code: 'A', name: 'x', unitPrice: 1.5 }, { code: 'A', name: 'x', unitPrice: 1_000_000_000_001 }, { code: 'A', name: 'x', unitPrice: '100' },
    { code: 'A', name: 'x', unitPrice: 1, active: 'yes' }, { code: 'A', name: 'x', unitPrice: 1, tenantId: 'x' }, { code: 'A', name: 'x', unitPrice: 1, listUnitPrice: 2 },
  ]) {
    assert.equal((await call(USER.director, 'POST', '/products', badBody)).status, 422, JSON.stringify(badBody));
  }
  const zero = await ok(USER.director, 'POST', '/products', { code: 'FREE-0', name: '無償サンプル', unitPrice: 0 }, 201);
  assert.equal(zero.unit_price, 0);

  // manager cannot update or archive
  assert.equal((await call(USER.east, 'PATCH', `/products/${created.id}`, { version: 1, name: 'x' })).status, 403);
  assert.equal((await call(USER.director, 'PATCH', `/products/${created.id}`, { version: 99, name: '古い版' })).status, 409);
  const patched = await ok(USER.director, 'PATCH', `/products/${created.id}`, { version: 1, name: '導入伴走サービス Pro', unitPrice: 550000 });
  assert.deepEqual([patched.version, patched.name, patched.unit_price], [2, '導入伴走サービス Pro', 550000]);
  assert.equal((await call(USER.director, 'PATCH', `/products/${created.id}`, { version: 2, unitPrice: 1, active: 'x' })).status, 422);
  assert.equal((await call(USER.director, 'PATCH', `/products/${created.id}`, { version: 2, listUnitPrice: 1 })).status, 422);
  const noFields = await call(USER.director, 'PATCH', `/products/${created.id}`, { version: 2 });
  assert.equal(noFields.status, 200);
  assert.equal(noFields.body.version, 2);
  const deniedUpdate = await auditAction('product.update', 'denied');
  assert.ok(deniedUpdate.some((a) => a.detail?.reason === 'NO_GRANT'));

  assert.equal((await call(USER.director, 'POST', `/products/${created.id}/archive`, { version: 1 })).status, 409);
  const archived = await ok(USER.director, 'POST', `/products/${created.id}/archive`, { version: 2 });
  assert.deepEqual([archived.active, archived.version], [false, 3]);
  const activeList = await products(USER.director);
  assert.equal(activeList.some((p: any) => p.id === created.id), false);
  const allList = await ok(USER.director, 'GET', '/products?includeInactive=true');
  assert.equal(allList.some((p: any) => p.id === created.id), true);
  const inactiveOnly = await ok(USER.director, 'GET', '/products?active=false');
  assert.ok(inactiveOnly.length >= 1 && inactiveOnly.every((p: any) => p.active === false));
  const filtered = await ok(USER.director, 'GET', '/products?category=' + encodeURIComponent('ハードウェア'));
  assert.ok(filtered.length >= 1 && filtered.every((p: any) => p.category === 'ハードウェア'));
  const searched = await ok(USER.director, 'GET', '/products?search=' + encodeURIComponent('ライセンス'));
  assert.ok(searched.some((p: any) => p.code === 'LIC-CRM'));
  assert.equal((await call(USER.director, 'GET', '/products?active=maybe')).status, 422);
  assert.equal((await call(USER.director, 'POST', `/products/${created.id}/archive`, { version: 3 })).status, 200); // idempotent archive
});

test('quotes: snapshot pricing, server-side totals, threshold detection, validation and visibility 404', async () => {
  const aokiDeals = await openDeals(USER.aoki);
  assert.ok(aokiDeals.length >= 3, 'seed needs open deals for aoki');
  const deal = aokiDeals[0];
  const catalog = await products();
  const hht = catalog.find((p) => p.code === 'HW-HHT'); const ins = catalog.find((p) => p.code === 'SRV-INS');
  assert.ok(hht && ins);

  // Lowering unitPrice below the catalog snapshot requires approval even at discountPercent 0.
  const created = await ok(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '秘密見積タイトル', validUntil: '2027-03-31', notes: '個人情報メモ',
    lines: [line(hht, 2), line(ins, 1, { unitPrice: 1_000_000 })],
  }, 201);
  assert.match(created.quote_number, /^Q-\d{4}-\d{4}$/);
  assert.deepEqual([created.status, created.version, created.content_revision, created.created_by], ['draft', 1, 1, USER.aoki]);
  assert.deepEqual([created.subtotal, created.discount_total, created.total, created.requires_approval], [1_560_000, 200_000, 1_360_000, true]);
  assert.equal(created.lines.length, 2);
  const [l1, l2] = created.lines;
  assert.deepEqual(
    [l1.line_no, l1.product_id, l1.description, l1.quantity, l1.list_unit_price, l1.unit_price, l1.discount_bp, l1.gross_amount, l1.discount_amount, l1.net_amount],
    [1, hht.id, hht.name, 2, 180000, 180000, 0, 360000, 0, 360000],
  );
  assert.deepEqual(
    [l2.line_no, l2.product_id, l2.description, l2.quantity, l2.list_unit_price, l2.unit_price, l2.discount_bp, l2.gross_amount, l2.discount_amount, l2.net_amount],
    [2, ins.id, ins.name, 1, 1200000, 1000000, 0, 1200000, 200000, 1000000],
  );
  assert.deepEqual(Object.keys(l1).sort(), ['base_list_unit_price', 'billing_cycle', 'description', 'discount_amount', 'discount_bp', 'gross_amount', 'id', 'line_no', 'list_unit_price', 'min_unit_price', 'net_amount', 'price_book_unit_price', 'product_id', 'quantity', 'tax_rate_bp', 'unit_price'].sort());

  // Explicit discount percent uses bp with two decimals.
  const pctQuote = await ok(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '値引き率', lines: [line(hht, 1, { discountPercent: 15.25 })],
  }, 201);
  assert.deepEqual([pctQuote.lines[0].discount_bp, pctQuote.subtotal, pctQuote.discount_total, pctQuote.total], [1525, 180000, 27450, 152550]);
  assert.equal(pctQuote.requires_approval, true);

  // Below/at threshold: 9.99% and exactly 10% do not need approval; 10.01% does.
  const below = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '10%未満', lines: [line(hht, 1, { discountPercent: 9.99 })] }, 201);
  assert.deepEqual([below.requires_approval, below.lines[0].discount_bp], [false, 999]);
  const equal = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '10%ちょうど', lines: [line(hht, 1, { discountPercent: 10 })] }, 201);
  assert.deepEqual([equal.requires_approval, equal.lines[0].discount_bp], [false, 1000]);
  const above = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '10.01%', lines: [line(hht, 1, { discountPercent: 10.01 })] }, 201);
  assert.deepEqual([above.requires_approval, above.lines[0].discount_bp], [true, 1001]);

  // Free-form lines always require approval, even with no discount.
  const free = await ok(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '自由明細', lines: [{ productId: null, description: '特別対応費', quantity: 1, unitPrice: 50000, discountPercent: 0 }],
  }, 201);
  assert.deepEqual([free.requires_approval, free.subtotal, free.discount_total, free.total, free.lines[0].product_id], [true, 50000, 0, 50000, null]);
  assert.deepEqual([free.lines[0].list_unit_price, free.lines[0].unit_price], [50000, 50000]);
  const freeZero = await ok(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '無償自由明細', lines: [{ description: '無償作業', quantity: 2, unitPrice: 0 }],
  }, 201);
  assert.deepEqual([freeZero.requires_approval, freeZero.total], [true, 0]);

  // Client cannot set snapshot/list prices or totals, and cannot exceed limits.
  for (const badBody of [
    { dealId: deal.id, lines: [line(hht, 1, { listUnitPrice: 1 })] },
    { dealId: deal.id, subtotal: 0, lines: [line(hht, 1)] },
    { dealId: deal.id, lines: [line(hht, 1, { discountPercent: 10.001 })] },
    { dealId: deal.id, lines: [line(hht, 1, { discountPercent: 100.01 })] },
    { dealId: deal.id, lines: [line(hht, 1, { discountPercent: -0.01 })] },
    { dealId: deal.id, lines: [line(hht, 0)] },
    { dealId: deal.id, lines: [line(hht, 1.5)] },
    { dealId: deal.id, lines: [line(hht, 1_000_001)] },
    { dealId: deal.id, lines: [line(hht, 1, { unitPrice: -1 })] },
    { dealId: deal.id, lines: [line(hht, 1, { unitPrice: 0.5 })] },
    { dealId: deal.id, lines: [line(hht, 1, { unitPrice: 1_000_000_000_001 })] },
    { dealId: deal.id, lines: [{ productId: null, quantity: 1, unitPrice: 100 }] },
    { dealId: deal.id, lines: [{ productId: null, description: ' ', quantity: 1, unitPrice: 100 }] },
    { dealId: deal.id, lines: [{ productId: null, description: '単価なし', quantity: 1 }] },
    { dealId: deal.id, lines: [line(hht, 1, { unitPrice: 200000 })] }, // selling price above list and no discount -> net > gross
    { dealId: deal.id, lines: [] },
    { dealId: deal.id, lines: [line({ ...hht, id: '11111111-1111-4111-8111-111111111111' }, 1)] },
    { dealId: deal.id, lines: [{ productId: null, description: '上限', quantity: 2, unitPrice: 1_000_000_000_000 }] },
    { dealId: deal.id, lines: [{ productId: null, description: '上限合計A', quantity: 1, unitPrice: 600_000_000_000 }, { productId: null, description: '上限合計B', quantity: 1, unitPrice: 600_000_000_000 }] },
    { dealId: deal.id, lines: [line(hht, 1)], tenantId: 'x' },
  ]) {
    assert.equal((await call(USER.aoki, 'POST', '/quotes', badBody)).status, 422, JSON.stringify(badBody));
  }
  const archivedProduct = (await ok(USER.director, 'POST', '/products', { code: 'OLD-1', name: '旧商品', unitPrice: 100 }, 201));
  await ok(USER.director, 'POST', `/products/${archivedProduct.id}/archive`, { version: 1 });
  assert.equal((await call(USER.aoki, 'POST', '/quotes', { dealId: deal.id, lines: [line(archivedProduct, 1)] })).status, 422);

  // List/detail shape and visibility.
  const list = await ok(USER.aoki, 'GET', '/quotes');
  const listItem = list.find((q: any) => q.id === created.id);
  assert.ok(listItem);
  assert.equal(listItem.deal_name, deal.name);
  assert.equal(listItem.owner_name, '青木 陽');
  assert.equal(listItem.creator_name, '青木 陽');
  assert.equal(listItem.linesCount, 2);
  assert.equal(listItem.latest_approval, null);
  const filtered = await ok(USER.aoki, 'GET', `/quotes?dealId=${deal.id}`);
  assert.ok(filtered.some((q: any) => q.id === created.id));
  assert.ok(filtered.every((q: any) => q.deal_id === deal.id));
  assert.equal((await call(USER.aoki, 'GET', '/quotes?dealId=nope')).status, 422);
  // The same team's manager and the director see it; another rep and another team's manager get 404.
  assert.equal((await ok(USER.east, 'GET', `/quotes/${created.id}`)).id, created.id);
  assert.equal((await ok(USER.director, 'GET', `/quotes/${created.id}`)).id, created.id);
  for (const user of [USER.fujino, USER.west]) {
    assert.equal((await call(user, 'GET', `/quotes/${created.id}`)).status, 404, user);
    assert.equal((await call(user, 'GET', '/quotes?dealId=' + deal.id)).body.some((q: any) => q.id === created.id), false);
  }
  assert.equal((await call(USER.aoki, 'GET', '/quotes/not-a-uuid')).status, 404);
  assert.equal((await call(USER.aoki, 'GET', '/quotes/11111111-1111-4111-8111-111111111111')).status, 404);
  assert.equal((await call(USER.west, 'POST', '/quotes', { dealId: deal.id, lines: [line(hht, 1)] })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/quotes', { dealId: '11111111-1111-4111-8111-111111111111', lines: [line(hht, 1)] })).status, 404);

  // Draft edit: substantive change bumps version and content_revision; lines-only edit works without AccessKit managed fields.
  const editedTitle = await ok(USER.aoki, 'PATCH', `/quotes/${created.id}`, { version: 1, title: '改訂見積' });
  assert.deepEqual([editedTitle.version, editedTitle.content_revision, editedTitle.title], [2, 2, '改訂見積']);
  const noop = await ok(USER.aoki, 'PATCH', `/quotes/${created.id}`, { version: 2, title: '改訂見積' });
  assert.deepEqual([noop.version, noop.content_revision], [2, 2]);
  assert.equal((await call(USER.aoki, 'PATCH', `/quotes/${created.id}`, { version: 1, title: '古い版' })).status, 409);
  const linesOnly = await ok(USER.aoki, 'PATCH', `/quotes/${created.id}`, { version: 2, lines: [line(ins, 1, { unitPrice: 1_000_000 }), line(hht, 1)] });
  assert.deepEqual([linesOnly.version, linesOnly.content_revision, linesOnly.lines.length], [3, 3, 2]);
  assert.deepEqual([linesOnly.subtotal, linesOnly.discount_total, linesOnly.total, linesOnly.requires_approval], [1_380_000, 200_000, 1_180_000, true]);
  assert.equal(linesOnly.lines[0].line_no, 1);
  assert.deepEqual([linesOnly.lines[1].product_id, linesOnly.lines[1].quantity], [hht.id, 1]);
  assert.equal((await call(USER.aoki, 'PATCH', `/quotes/${created.id}`, { version: 3, unknown: 1 })).status, 422);
  const unchangedInvalid = await call(USER.aoki, 'PATCH', `/quotes/${created.id}`, { version: 3, validUntil: '2027-02-30' });
  assert.equal(unchangedInvalid.status, 422);
  const cleared = await ok(USER.aoki, 'PATCH', `/quotes/${created.id}`, { version: 3, validUntil: null });
  assert.equal(cleared.valid_until, null);
  assert.equal(cleared.content_revision, 4);
});

test('confirm below threshold or at equal threshold syncs an open deal once; draft above threshold needs approval', async () => {
  const aokiDeals = await openDeals(USER.aoki);
  const deal = aokiDeals[1];
  assert.ok(deal);
  const catalog = await products();
  const hht = catalog.find((p) => p.code === 'HW-HHT'); const srv = catalog.find((p) => p.code === 'SRV-TRN');
  assert.ok(hht && srv);

  const created = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '承認不要の見積', lines: [line(hht, 2, { discountPercent: 5 })] }, 201);
  assert.equal(created.requires_approval, false);
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${created.id}/submit`, { version: 1 })).status, 422);
  const beforeDeal = (await ok(USER.aoki, 'GET', `/deals/${deal.id}`));
  const confirmed = await ok(USER.aoki, 'POST', `/quotes/${created.id}/confirm`, { version: 1 });
  assert.equal(confirmed.status, 'confirmed');
  assert.deepEqual([confirmed.version, confirmed.content_revision, confirmed.confirmed_by], [2, 1, USER.aoki]);
  assert.ok(confirmed.confirmed_at);
  const afterDeal = await ok(USER.aoki, 'GET', `/deals/${deal.id}`);
  assert.equal(afterDeal.amount, confirmed.total);
  assert.notEqual(afterDeal.amount, beforeDeal.amount);
  assert.equal(afterDeal.version, beforeDeal.version + 1);
  const kinds = afterDeal.events.slice(0, 3).map((e: any) => e.kind);
  assert.ok(kinds.includes('amount') && kinds.includes('quote'));
  assert.ok(afterDeal.events.some((e: any) => e.kind === 'amount' && e.old_value === String(beforeDeal.amount) && e.new_value === String(confirmed.total)));
  const dealAudits = await auditAction('deal.update');
  assert.ok(dealAudits.some((a) => a.object_id === deal.id && a.detail?.fields?.join(',') === 'amount'));
  const types = await outboxTypes();
  for (const t of ['quote.created', 'quote.confirm'.replace('confirm', 'confirmed'), 'deal.updated']) assert.ok(types.includes(t), t);

  // Idempotent repeat with the old version returns the existing confirmed quote without new writes.
  const eventCount = (await db.read((q) => q('select count(*)::int as n from rock.deal_event where deal_id = $1', [deal.id]))).rows[0].n;
  const repeat = await ok(USER.aoki, 'POST', `/quotes/${created.id}/confirm`, { version: 1 });
  assert.deepEqual([repeat.status, repeat.version, repeat.confirmed_by], ['confirmed', 2, USER.aoki]);
  assert.equal((await db.read((q) => q('select count(*)::int as n from rock.deal_event where deal_id = $1', [deal.id]))).rows[0].n, eventCount);
  assert.equal((await call(USER.aoki, 'PATCH', `/quotes/${created.id}`, { version: 2, title: '確定後の編集' })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${created.id}/withdraw`, { version: 2 })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${created.id}/cancel`, { version: 2 })).status, 409);

  // Exactly 10% is still below the strictly-greater threshold; free-form always needs approval.
  const equal = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, lines: [line(srv, 1, { discountPercent: 10 })] }, 201);
  assert.equal(equal.requires_approval, false);
  const free = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, lines: [{ productId: null, description: '特別値引き', quantity: 1, unitPrice: 10000 }] }, 201);
  assert.equal(free.requires_approval, true);
  const need = await call(USER.aoki, 'POST', `/quotes/${free.id}/confirm`, { version: 1 });
  assert.equal(need.status, 422);
  assert.equal((await ok(USER.aoki, 'GET', `/quotes/${free.id}`)).status, 'draft');
});

test('approval (host engine): submit, self/other-team denials, manager approve, stale/tampered rejection, withdraw and edit invalidation', async () => {
  const aokiDeals = await openDeals(USER.aoki);
  const deal = aokiDeals[2];
  assert.ok(deal);
  const catalog = await products();
  const ins = catalog.find((p) => p.code === 'SRV-INS'); const hht = catalog.find((p) => p.code === 'HW-HHT');
  assert.ok(ins && hht);

  const quote = await ok(USER.aoki, 'POST', '/quotes', {
    dealId: deal.id, title: '承認フロー対象', notes: '個人情報メモ', lines: [line(ins, 1, { discountPercent: 20 })],
  }, 201);
  assert.equal(quote.requires_approval, true);
  const submitted = await ok(USER.aoki, 'POST', `/quotes/${quote.id}/submit`, { version: 1 });
  assert.deepEqual([submitted.status, submitted.version, submitted.content_revision], ['pending_approval', 2, 1]);
  const approval = submitted.latest_approval;
  assert.ok(approval);
  assert.deepEqual([approval.status, approval.engine, approval.run_id, approval.content_revision, approval.requested_by], ['pending', 'host', null, 1, USER.aoki]);
  assert.equal('content_hash' in approval, false);
  assert.equal('policy_version' in approval, false);
  const mgrApproval = await ok(USER.east, 'GET', `/approvals/${approval.id}`);
  assert.match(mgrApproval.content_hash, hashRe);
  assert.match(mgrApproval.policy_version, /1000/);
  assert.match(mgrApproval.policy_version, /discount_total\*10000>subtotal/);
  assert.equal(approval.id, submitted.latest_approval.id);
  assert.equal((await call(USER.aoki, 'PATCH', `/quotes/${quote.id}`, { version: 2, title: '承認待ち編集' })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${quote.id}/submit`, { version: 2 })).status, 409);
  const submitAudit = await auditAction('quote.submit');
  assert.ok(submitAudit.some((a) => a.object_id === quote.id));
  assert.ok((await outboxTypes()).includes('quote.approval_requested'));

  // Queue/detail authorization.
  assert.equal((await call(USER.aoki, 'GET', '/approvals')).status, 403);
  const queue = await ok(USER.east, 'GET', '/approvals');
  assert.ok(queue.some((a: any) => a.id === approval.id && a.status === 'pending' && a.quote_number === quote.quote_number));
  const queued = queue.find((a: any) => a.id === approval.id);
  assert.deepEqual([queued.deal_name, queued.requester_name, queued.discount_total, queued.total], [deal.name, '青木 陽', 240000, 960000]);
  assert.equal(queued.effective_discount_bp, 2000);
  assert.ok((await ok(USER.director, 'GET', '/approvals')).some((a: any) => a.id === approval.id));
  assert.equal((await ok(USER.west, 'GET', '/approvals')).some((a: any) => a.id === approval.id), false);
  assert.equal((await ok(USER.east, 'GET', '/approvals?status=approved')).some((a: any) => a.id === approval.id), false);
  assert.equal((await call(USER.east, 'GET', '/approvals?status=bogus')).status, 422);
  const detail = await ok(USER.east, 'GET', `/approvals/${approval.id}`);
  assert.equal(detail.lines.length, 1);
  assert.equal(detail.lines[0].discount_bp, 2000);
  assert.equal((await ok(USER.aoki, 'GET', `/approvals/${approval.id}`)).id, approval.id); // requester can view
  assert.equal((await call(USER.fujino, 'GET', `/approvals/${approval.id}`)).status, 404);
  assert.equal((await call(USER.west, 'GET', `/approvals/${approval.id}`)).status, 404);
  assert.equal((await call(USER.director, 'GET', '/approvals/11111111-1111-4111-8111-111111111111')).status, 404);

  // Self approval is forbidden and audited; other roles/teams are denied and audited.
  const self = await call(USER.aoki, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved' });
  assert.equal(self.status, 403);
  assert.equal(self.body.error, '自分の申請は承認・却下できません。');
  assert.ok((await auditAction('quote.approve', 'denied')).some((a) => a.detail?.reason === 'SELF_APPROVAL' && a.object_id === approval.id));
  assert.deepEqual([(await call(USER.west, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved' })).status], [403]);
  assert.ok((await auditAction('quote.approve', 'denied')).some((a) => a.detail?.reason === 'DEAL_NOT_VISIBLE' && a.object_id === approval.id));
  assert.equal((await call(USER.fujino, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved' })).status, 403);
  assert.equal((await ok(USER.aoki, 'GET', `/quotes/${quote.id}`)).status, 'pending_approval');
  assert.equal((await ok(USER.east, 'GET', `/approvals/${approval.id}`)).status, 'pending');
  // invalid decision payloads
  assert.equal((await call(USER.east, 'POST', `/approvals/${approval.id}/decide`, { decision: 'maybe' })).status, 422);
  assert.equal((await call(USER.east, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved', note: 'x'.repeat(2001) })).status, 422);

  // Tampered content invalidates the pending approval without changing quote or approval; the denial is audited.
  await db.write((q) => q("update rock.quote set notes = 'tampered' where id = $1", [quote.id]));
  const stale = await call(USER.east, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved' });
  assert.equal(stale.status, 409);
  assert.ok((await auditAction('quote.approve', 'denied')).some((a) => a.detail?.reason === 'STALE_CONTENT' && a.object_id === approval.id));
  assert.deepEqual([(await ok(USER.aoki, 'GET', `/quotes/${quote.id}`)).status, (await ok(USER.east, 'GET', `/approvals/${approval.id}`)).status], ['pending_approval', 'pending']);
  await db.write((q) => q('update rock.quote set notes = $2 where id = $1', [quote.id, quote.notes]));

  const beforeDeal = await ok(USER.aoki, 'GET', `/deals/${deal.id}`);
  const approved = await ok(USER.east, 'POST', `/approvals/${approval.id}/decide`, { decision: 'approved', note: '承認します' });
  assert.deepEqual([approved.status, approved.engine, approved.decided_by, approved.decision_note], ['approved', 'host', USER.east, '承認します']);
  assert.equal(approved.quote_status, 'approved');
  assert.equal(approved.draflow_delivery, null);
  const afterApprove = await ok(USER.aoki, 'GET', `/quotes/${quote.id}`);
  assert.deepEqual([afterApprove.status, afterApprove.version, afterApprove.content_revision], ['approved', 3, 1]);
  assert.ok((await auditAction('quote.approve')).some((a) => a.action === 'quote.approve' && a.outcome === 'success' && a.object_id === quote.id));
  assert.ok((await outboxTypes()).includes('quote.approval_decided'));
  assert.equal((await call(USER.east, 'POST', `/approvals/${approval.id}/decide`, { decision: 'rejected' })).status, 409);
  assert.equal((await ok(USER.east, 'GET', '/approvals')).some((a: any) => a.id === approval.id), false);

  // Policy version changes after approval also block confirmation.
  process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1500';
  const policyMismatch = await call(USER.aoki, 'POST', `/quotes/${quote.id}/confirm`, { version: 3 });
  process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
  assert.equal(policyMismatch.status, 409);
  // Notes changed after approval changes the content hash.
  await db.write((q) => q("update rock.quote set notes = 'after-approval' where id = $1", [quote.id]));
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${quote.id}/confirm`, { version: 3 })).status, 409);
  await db.write((q) => q('update rock.quote set notes = $2 where id = $1', [quote.id, quote.notes]));
  // Stale version is a 409.
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${quote.id}/confirm`, { version: 2 })).status, 409);
  const confirmed = await ok(USER.aoki, 'POST', `/quotes/${quote.id}/confirm`, { version: 3 });
  assert.deepEqual([confirmed.status, confirmed.version, confirmed.confirmed_by], ['confirmed', 4, USER.aoki]);
  const afterDeal = await ok(USER.aoki, 'GET', `/deals/${deal.id}`);
  assert.equal(afterDeal.amount, confirmed.total);
  assert.equal(afterDeal.version, beforeDeal.version + 1);
  assert.ok(afterDeal.events.some((e: any) => e.kind === 'quote'));
  assert.ok((await auditAction('quote.confirm')).some((a) => a.object_id === quote.id && a.outcome === 'success'));
  const types = await outboxTypes();
  for (const t of ['quote.confirmed', 'deal.updated']) assert.ok(types.includes(t), t);

  // Reject path: rejected quote cannot be confirmed; editing it returns to draft and requires a new approval.
  const q2 = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '却下される見積', lines: [line(ins, 1, { discountPercent: 25 })] }, 201);
  const s2 = await ok(USER.aoki, 'POST', `/quotes/${q2.id}/submit`, { version: 1 });
  const a2 = s2.latest_approval;
  const rejected = await ok(USER.east, 'POST', `/approvals/${a2.id}/decide`, { decision: 'rejected', note: '価格条件を見直してください' });
  assert.equal(rejected.status, 'rejected');
  assert.equal((await ok(USER.aoki, 'GET', `/quotes/${q2.id}`)).status, 'rejected');
  assert.ok((await auditAction('quote.reject')).some((a) => a.object_id === q2.id));
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${q2.id}/confirm`, { version: 3 })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${q2.id}/withdraw`, { version: 3, title: 'noop' })).status, 422);
  // Editing a rejected quote with no substantive change stays rejected (conflict), with a change returns to draft.
  assert.equal((await call(USER.aoki, 'PATCH', `/quotes/${q2.id}`, { version: 3, title: '却下される見積' })).status, 409);
  const edited2 = await ok(USER.aoki, 'PATCH', `/quotes/${q2.id}`, { version: 3, notes: '再見積' });
  assert.deepEqual([edited2.status, edited2.version, edited2.content_revision], ['draft', 4, 2]);
  const s2b = await ok(USER.aoki, 'POST', `/quotes/${q2.id}/submit`, { version: 4 });
  assert.notEqual(s2b.latest_approval.id, a2.id);
  assert.equal(s2b.latest_approval.status, 'pending');
  assert.equal(s2b.approvals.length, 2);
  await ok(USER.east, 'POST', `/approvals/${s2b.latest_approval.id}/decide`, { decision: 'approved' });
  const c2 = await ok(USER.aoki, 'POST', `/quotes/${q2.id}/confirm`, { version: 6 });
  assert.equal(c2.status, 'confirmed');

  // Withdraw an open approval -> superseded; editing bumps content_revision; a late decision changes nothing and is audited.
  const q3 = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: '取り下げる見積', lines: [line(hht, 1, { discountPercent: 15 })] }, 201);
  const s3 = await ok(USER.aoki, 'POST', `/quotes/${q3.id}/submit`, { version: 1 });
  const a3 = s3.latest_approval;
  const withdrawn = await ok(USER.aoki, 'POST', `/quotes/${q3.id}/withdraw`, { version: 2 });
  assert.deepEqual([withdrawn.status, withdrawn.version, withdrawn.content_revision], ['draft', 3, 1]);
  assert.equal(withdrawn.latest_approval.status, 'superseded');
  assert.ok((await auditAction('quote.approval_withdrawn')).some((a) => a.object_id === q3.id));
  assert.ok((await outboxTypes()).includes('quote.approval_withdrawn'));
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${q3.id}/confirm`, { version: 3 })).status, 422);
  const late = await call(USER.east, 'POST', `/approvals/${a3.id}/decide`, { decision: 'approved' });
  assert.equal(late.status, 409);
  assert.ok((await auditAction('quote.approve', 'denied')).some((a) => a.object_id === a3.id && a.detail?.reason === 'APPROVAL_NOT_OPEN'));
  assert.deepEqual([(await ok(USER.aoki, 'GET', `/quotes/${q3.id}`)).status, (await ok(USER.aoki, 'GET', `/quotes/${q3.id}`)).version], ['draft', 3]);
  const edited3 = await ok(USER.aoki, 'PATCH', `/quotes/${q3.id}`, { version: 3, lines: [line(hht, 1, { discountPercent: 12 })] });
  assert.deepEqual([edited3.content_revision, edited3.version, edited3.lines[0].discount_bp], [2, 4, 1200]);
  const s3b = await ok(USER.aoki, 'POST', `/quotes/${q3.id}/submit`, { version: 4 });
  assert.notEqual(s3b.latest_approval.id, a3.id);
  assert.equal(s3b.latest_approval.status, 'pending');
  assert.equal((await call(USER.east, 'POST', `/approvals/${a3.id}/decide`, { decision: 'approved' })).status, 409); // old approval never returns
  await ok(USER.east, 'POST', `/approvals/${s3b.latest_approval.id}/decide`, { decision: 'approved' });
  assert.equal((await ok(USER.aoki, 'POST', `/quotes/${q3.id}/confirm`, { version: 6 })).status, 'confirmed');

  // Withdraw after approval: returns to draft, cannot confirm without a fresh approval.
  const q4 = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, lines: [line(hht, 1, { discountPercent: 20 })] }, 201);
  const s4 = await ok(USER.aoki, 'POST', `/quotes/${q4.id}/submit`, { version: 1 });
  await ok(USER.east, 'POST', `/approvals/${s4.latest_approval.id}/decide`, { decision: 'approved' });
  const w4 = await ok(USER.aoki, 'POST', `/quotes/${q4.id}/withdraw`, { version: 3 });
  assert.deepEqual([w4.status, w4.version], ['draft', 4]);
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${q4.id}/confirm`, { version: 4 })).status, 422);
  // Audit details carry no quote values or personal notes.
  const allAudits = await db.read((q) => q('select action, detail from rock.audit_event'));
  for (const row of allAudits.rows) {
    const textDetail = JSON.stringify(row.detail ?? {});
    assert.equal(textDetail.includes('秘密見積タイトル'), false, row.action);
    assert.equal(textDetail.includes('個人情報メモ'), false, row.action);
    assert.equal(/"(title|notes|description|amount|discount_total|total|decision_note|note)":/.test(textDetail), false, `${row.action}: ${textDetail}`);
  }
});

test('cancel quote supersedes open approvals and blocks further edits/confirmation; rep cannot retry approvals', async () => {
  const aokiDeals = await openDeals(USER.aoki);
  const deal = aokiDeals[0];
  const catalog = await products();
  const hht = catalog.find((p) => p.code === 'HW-HHT'); const ins = catalog.find((p) => p.code === 'SRV-INS');
  assert.ok(hht && ins);
  const q = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, lines: [line(ins, 1, { discountPercent: 15 })] }, 201);
  const s = await ok(USER.aoki, 'POST', `/quotes/${q.id}/submit`, { version: 1 });
  const a = s.latest_approval;
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${q.id}/retry-approval`)).status, 403);
  assert.equal((await call(USER.east, 'POST', `/quotes/${q.id}/retry-approval`)).status, 409); // host engine does not use Draflow
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${q.id}/cancel`, { version: 99 })).status, 409);
  const cancelled = await ok(USER.aoki, 'POST', `/quotes/${q.id}/cancel`, { version: 2 });
  assert.deepEqual([cancelled.status, cancelled.version, cancelled.latest_approval.status], ['cancelled', 3, 'superseded']);
  assert.equal((await call(USER.east, 'POST', `/approvals/${a.id}/decide`, { decision: 'approved' })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', `/quotes/${q.id}/confirm`, { version: 3 })).status, 409);
  assert.equal((await call(USER.aoki, 'PATCH', `/quotes/${q.id}`, { version: 3, title: '取消後' })).status, 409);
  assert.ok((await auditAction('quote.cancel')).some((x) => x.object_id === q.id));
  assert.ok((await outboxTypes()).includes('quote.cancelled'));
  // Rep cannot use another rep's quote or the approval endpoints.
  const missingConfirm = await call(USER.west, 'POST', `/quotes/${q.id}/confirm`, { version: 3 });
  assert.equal(missingConfirm.status, 404);
});
