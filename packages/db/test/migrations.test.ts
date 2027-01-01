import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import pg from 'pg';
import { ADMIN_URL, dbUrl } from '../src/index.ts';
import { applyMigrations, listMigrations } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';
import { setup } from '../src/setup.ts';

const DB = 'rock_mvp_test_migrations';
const pgClient = () => new pg.Client({ connectionString: dbUrl(DB), options: '-c timezone=Asia/Tokyo' });

async function createLegacyDatabase(): Promise<{ dealId: string; touchedAt: Date }> {
  const admin = new pg.Client(ADMIN_URL);
  await admin.connect();
  await admin.query(`drop database if exists ${DB} with (force)`);
  await admin.query(`create database ${DB}`);
  await admin.end();
  const c = pgClient();
  await c.connect();
  try {
    await c.query('begin');
    await c.query(readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'));
    await seed((s, p) => c.query(s, p as any[]));
    await c.query('commit');
    const deal = (await c.query("select id, touched_at from rock.deal where stage = 'proposal' order by id limit 1")).rows[0];
    await c.query("update rock.deal set name = 'LEGACY 既存商談' where id = $1", [deal.id]);
    return { dealId: deal.id, touchedAt: new Date(deal.touched_at) };
  } finally { await c.end(); }
}

test('legacy v0.2 database upgrades in place, preserves data, backfills contact clock and records checksums', async () => {
  const marker = await createLegacyDatabase();
  // Precondition: a legacy database has no migration table and no last_contact_at column.
  let c = pgClient(); await c.connect();
  try {
    assert.equal((await c.query("select to_regclass('rock.schema_migration') as t")).rows[0].t, null);
    assert.equal((await c.query("select count(*)::int as n from information_schema.columns where table_schema='rock' and table_name='deal' and column_name='last_contact_at'")).rows[0].n, 0);
  } finally { await c.end(); }

  assert.equal(await setup(DB, false), 'migrated');

  c = pgClient(); await c.connect();
  try {
    const history = (await c.query('select version, checksum from rock.schema_migration order by version')).rows;
    assert.deepEqual(history.map((r) => r.version), ['001_v0_2_baseline', ...listMigrations().map((m) => m.version)]);
    assert.ok(history.every((r) => /^[0-9a-f]{64}$/.test(r.checksum)));
    const deal = (await c.query('select name, touched_at, last_contact_at from rock.deal where id = $1', [marker.dealId])).rows[0];
    assert.equal(deal.name, 'LEGACY 既存商談', 'existing row data survives the upgrade');
    assert.equal(new Date(deal.last_contact_at).getTime(), new Date(deal.touched_at).getTime(), 'legacy rows start the contact clock from touched_at');
    const tokens = (await c.query('select count(*)::int as total, count(contact_roles_token)::int as non_null, count(distinct contact_roles_token)::int as distinct_count from rock.deal')).rows[0];
    assert.ok(tokens.total >= 50 && tokens.non_null === tokens.total && tokens.distinct_count === tokens.total, 'every legacy deal gets a unique contact_roles_token');
    // Other baseline data such as audit/outbox/deals is untouched by the upgrade.
    assert.ok((await c.query('select count(*)::int as n from rock.deal')).rows[0].n >= 50);
    // No migration is executed twice.
    assert.equal(await setup(DB, false), 'kept');
    const historyAgain = (await c.query('select count(*)::int as n from rock.schema_migration')).rows[0].n;
    assert.equal(historyAgain, history.length);
  } finally { await c.end(); }

  // Editing a released migration is detected by checksum verification, before any pending change runs.
  c = pgClient(); await c.connect();
  try {
    await c.query("update rock.schema_migration set checksum = 'tampered' where version = '002_contact_timestamps'");
  } finally { await c.end(); }
  await assert.rejects(() => setup(DB, false), /checksum mismatch for 002_contact_timestamps/);
});

test('fresh setup applies baseline and numbered migrations and fails closed on a corrupted checksum', async () => {
  assert.equal(await setup('rock_mvp_test_migrations_fresh', true), 'created');
  const c = new pg.Client({ connectionString: dbUrl('rock_mvp_test_migrations_fresh'), options: '-c timezone=Asia/Tokyo' });
  await c.connect();
  try {
    const versions = (await c.query('select version from rock.schema_migration order by version')).rows.map((r) => r.version);
    assert.deepEqual(versions, ['001_v0_2_baseline', ...listMigrations().map((m) => m.version)]);
    const seeded = (await c.query('select count(*)::int as n, count(last_contact_at)::int as with_contact, count(contact_roles_token)::int as with_token, count(distinct contact_roles_token)::int as distinct_tokens from rock.deal')).rows[0];
    assert.ok(seeded.n >= 50 && seeded.with_contact === seeded.n);
    assert.ok(seeded.with_token === seeded.n && seeded.distinct_tokens === seeded.n, 'every fresh deal gets a unique contact_roles_token');
    await c.query("update rock.schema_migration set checksum = repeat('0', 64) where version = '001_v0_2_baseline'");
  } finally { await c.end(); }
  await assert.rejects(() => setup('rock_mvp_test_migrations_fresh', false), /checksum mismatch for 001_v0_2_baseline/);
});

test('applyMigrations enforces strict ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP validation and propagates valid value to 051', async () => {
  const migDb = 'rock_mvp_test_mig051_threshold';
  const savedThreshold = process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP;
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
    await c.query(readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8'));
    await seed((s, p) => c.query(s, p as any[]));
    await c.query(`create table rock.schema_migration (
      version text primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now()
    )`);
    const baselineSql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
    await c.query(
      'insert into rock.schema_migration (version, name, checksum) values ($1, $2, $3)',
      ['001_v0_2_baseline', 'schema.sql (v0.2 baseline)', (await import('node:crypto')).createHash('sha256').update(baselineSql).digest('hex')],
    );
    const { createHash } = await import('node:crypto');
    for (const m of listMigrations().filter((x) => x.version < '051_')) {
      await c.query(m.sql);
      await c.query('insert into rock.schema_migration (version, name, checksum) values ($1, $2, $3)', [m.version, m.version, createHash('sha256').update(m.sql).digest('hex')]);
    }
    const tenantId = (await c.query('select id from rock.tenant limit 1')).rows[0].id as string;
    const userId = (await c.query('select id from rock.app_user where tenant_id = $1 limit 1', [tenantId])).rows[0].id as string;
    const dealId = (await c.query('select id from rock.deal where tenant_id = $1 limit 1', [tenantId])).rows[0].id as string;
    const prodId = (await c.query('select id from rock.product where tenant_id = $1 limit 1', [tenantId])).rows[0].id as string;
    const qRow = (await c.query(
      `insert into rock.quote
         (tenant_id, deal_id, quote_number, title, status, subtotal, discount_total, total,
          cost_total, gross_profit, gross_margin_bp, hash_version, requires_approval, approval_reasons, created_by)
       values ($1, $2, 'Q-THR-500', '6%値引', 'draft', 100000, 6000, 94000, 50000, 44000, 4680, 2, false, '[]'::jsonb, $3)
       returning id`,
      [tenantId, dealId, userId],
    )).rows[0];
    await c.query(
      `insert into rock.quote_line
         (tenant_id, quote_id, line_no, product_id, description, quantity,
          base_list_unit_price, list_unit_price, unit_price, discount_bp,
          gross_amount, discount_amount, net_amount, cost_unit_price)
       values ($1, $2, 1, $3, '品目', 1, 100000, 100000, 94000, 600, 100000, 6000, 94000, 50000)`,
      [tenantId, qRow.id, prodId],
    );
    await c.query('commit');

    for (const bad of ['', ' 500 ', '5e2', '500.0', '10001']) {
      process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = bad;
      await assert.rejects(() => applyMigrations(migDb), /ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP/, `expected reject for ${JSON.stringify(bad)}`);
    }

    process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '500';
    const res = await applyMigrations(migDb);
    assert.ok(res.applied.includes('051_product_min_unit_price_approval'));
    const updated = (await c.query('select requires_approval, approval_reasons from rock.quote where id = $1', [qRow.id])).rows[0];
    assert.equal(updated.requires_approval, true);
    assert.ok((updated.approval_reasons as string[]).includes('discount_threshold'));
  } finally {
    if (savedThreshold === undefined) delete process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP;
    else process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = savedThreshold;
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
