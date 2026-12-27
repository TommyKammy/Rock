import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { approvalEngine } from '../src/draflow.ts';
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

test('GET /api/approvals/engine-status enforces manager/admin RBAC with denied audit and reports open Draflow counts', async () => {
  delete process.env.ROCK_APPROVAL_ENGINE;

  const repRes = await app.request('/api/approvals/engine-status', { headers: { 'x-rock-user': USER.aoki } });
  assert.equal(repRes.status, 403);
  const denied = (await db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'quote.approval_engine_status' and outcome = 'denied'",
    [TENANT],
  ))).rows[0].n;
  assert.equal(denied, 1);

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
