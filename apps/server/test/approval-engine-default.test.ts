import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { approvalEngine } from '../src/draflow.ts';
import { discountPolicyVersion, quoteContentHash } from '../src/modules/commerce.ts';
import { validateRuntimeConfig } from '../src/runtime-config.ts';

const DB = 'rock_mvp_test_approval_engine_default';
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
  delete process.env.ROCK_APPROVAL_ENGINE;
});

test('approvalEngine defaults to host when ROCK_APPROVAL_ENGINE is unset and accepts draflow opt-in', () => {
  const prev = process.env.ROCK_APPROVAL_ENGINE;
  try {
    delete process.env.ROCK_APPROVAL_ENGINE;
    assert.equal(approvalEngine(), 'host');
    process.env.ROCK_APPROVAL_ENGINE = '';
    assert.equal(approvalEngine(), 'host');
    process.env.ROCK_APPROVAL_ENGINE = 'host';
    assert.equal(approvalEngine(), 'host');
    process.env.ROCK_APPROVAL_ENGINE = 'draflow';
    assert.equal(approvalEngine(), 'draflow');
    process.env.ROCK_APPROVAL_ENGINE = 'DRAFLOW';
    assert.equal(approvalEngine(), 'draflow');
  } finally {
    if (prev === undefined) delete process.env.ROCK_APPROVAL_ENGINE;
    else process.env.ROCK_APPROVAL_ENGINE = prev;
  }
});

test('validateRuntimeConfig accepts host/draflow and rejects unknown ROCK_APPROVAL_ENGINE in every environment', () => {
  const devErrors = validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_APPROVAL_ENGINE: 'bogus' });
  assert.ok(devErrors.some((e) => e.includes('ROCK_APPROVAL_ENGINE')));
  assert.equal(validateRuntimeConfig({ ROCK_ENV: 'development', ROCK_APPROVAL_ENGINE: 'host' }).some((e) => e.includes('ROCK_APPROVAL_ENGINE')), false);
  assert.equal(validateRuntimeConfig({ ROCK_ENV: 'production', ROCK_APPROVAL_ENGINE: 'host' }).some((e) => e.includes('ROCK_APPROVAL_ENGINE')), false);
  assert.equal(validateRuntimeConfig({ ROCK_ENV: 'production', ROCK_APPROVAL_ENGINE: 'draflow' }).some((e) => e.includes('ROCK_APPROVAL_ENGINE')), false);
});

test('GET /api/approvals/engine-status is admin-only with denied audit and reports tenant-wide open Draflow counts', async () => {
  delete process.env.ROCK_APPROVAL_ENGINE;

  const repRes = await app.request('/api/approvals/engine-status', { headers: { 'x-rock-user': USER.aoki } });
  assert.equal(repRes.status, 403);
  const mgrRes = await app.request('/api/approvals/engine-status', { headers: { 'x-rock-user': USER.east } });
  assert.equal(mgrRes.status, 403);
  const denied = (await db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'quote.approval_engine_status' and outcome = 'denied'",
    [TENANT],
  ))).rows[0].n;
  assert.equal(denied, 2);

  const clean = await app.request('/api/approvals/engine-status', { headers: { 'x-rock-user': USER.director } });
  assert.equal(clean.status, 200);
  assert.deepEqual(await clean.json(), {
    activeEngine: 'host',
    openDraflowApprovals: 0,
    openDraflowDeliveries: 0,
    readyForHostOnly: true,
  });

  // Seed one open Draflow approval and one undelivered delivery record.
  const dealId = (await db.read((q) => q('select id from rock.deal where tenant_id = $1 limit 1', [TENANT]))).rows[0].id;
  const quoteId = randomUUID();
  const approvalId = randomUUID();
  try {
    await db.write(async (q) => {
      await q(
        "insert into rock.quote (id, tenant_id, deal_id, quote_number, title, status, created_by) values ($1, $2, $3, 'Q-ENG-0001', 'Engine Status Check', 'pending_approval', $4)",
        [quoteId, TENANT, dealId, USER.aoki],
      );
      await q(
        "insert into rock.quote_approval (id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by) values ($1, $2, $3, 1, repeat('a', 64), 'v1', 'draflow', 'pending', $4)",
        [approvalId, TENANT, quoteId, USER.aoki],
      );
      await q(
        "insert into rock.quote_approval_delivery (tenant_id, approval_id, quote_id, kind, decision, event_id, status) values ($1, $2, $3, 'decision', 'approved', $4, 'unknown')",
        [TENANT, approvalId, quoteId, `eng-status:${approvalId}`],
      );
    });

    const busy = await (await app.request('/api/approvals/engine-status', { headers: { 'x-rock-user': USER.director } })).json();
    assert.deepEqual(busy, {
      activeEngine: 'host',
      openDraflowApprovals: 1,
      openDraflowDeliveries: 1,
      readyForHostOnly: false,
    });
  } finally {
    await db.write(async (q) => {
      await q('delete from rock.quote_approval_delivery where approval_id = $1', [approvalId]);
      await q('delete from rock.quote_approval where id = $1', [approvalId]);
      await q('delete from rock.quote where id = $1', [quoteId]);
    });
  }
});

test('approved Draflow quote remains confirmable after switching active engine to host', async () => {
  delete process.env.ROCK_APPROVAL_ENGINE;
  const deal = (await (await app.request('/api/deals', { headers: { 'x-rock-user': USER.aoki } })).json() as any[])
    .find((d) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
  const product = (await (await app.request('/api/products', { headers: { 'x-rock-user': USER.aoki } })).json() as any[])[0];
  assert.ok(deal && product);

  const createdRes = await app.request('/api/quotes', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
    body: JSON.stringify({
      dealId: deal.id,
      title: 'Draflow-to-host confirmation',
      lines: [{ productId: product.id, quantity: 1, discountPercent: 20 }],
    }),
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json() as any;

  const line = created.lines[0];
  const hash = quoteContentHash(
    { quote_number: created.quote_number, title: created.title, valid_until: created.valid_until, notes: created.notes, content_revision: created.content_revision, hash_version: created.hash_version ?? 2, price_book_id: created.price_book_id ?? null },
    [{
      line_no: line.line_no, product_id: line.product_id, description: line.description, quantity: line.quantity,
      base_list_unit_price: line.base_list_unit_price, price_book_unit_price: line.price_book_unit_price,
      list_unit_price: line.list_unit_price, unit_price: line.unit_price, discount_bp: line.discount_bp,
      gross_amount: line.gross_amount, discount_amount: line.discount_amount, net_amount: line.net_amount,
      tax_rate_bp: line.tax_rate_bp ?? 0, billing_cycle: line.billing_cycle ?? 'one_time',
    }],
  );
  const approvalId = randomUUID();
  await db.write(async (q) => {
    await q("update rock.quote set status = 'approved', version = version + 1 where id = $1", [created.id]);
    await q(
      "insert into rock.quote_approval (id, tenant_id, quote_id, content_revision, content_hash, policy_version, engine, status, requested_by, decided_by, decided_at) values ($1, $2, $3, $4, $5, $6, 'draflow', 'approved', $7, $8, now())",
      [approvalId, TENANT, created.id, created.content_revision, hash, discountPolicyVersion(), USER.aoki, USER.east],
    );
  });

  // Active engine is host (default), readyForHostOnly is true, and confirmation succeeds.
  const status = await (await app.request('/api/approvals/engine-status', { headers: { 'x-rock-user': USER.director } })).json() as any;
  assert.equal(status.activeEngine, 'host');
  assert.equal(status.readyForHostOnly, true);

  const confirmRes = await app.request(`/api/quotes/${created.id}/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki },
    body: JSON.stringify({ version: created.version + 1 }),
  });
  assert.equal(confirmRes.status, 200);
  const confirmed = await confirmRes.json() as any;
  assert.equal(confirmed.status, 'confirmed');
});
