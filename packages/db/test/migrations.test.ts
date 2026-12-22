import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import pg from 'pg';
import { ADMIN_URL, dbUrl } from '../src/index.ts';
import { listMigrations } from '../src/migrate.ts';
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
    const seeded = (await c.query('select count(*)::int as n, count(last_contact_at)::int as with_contact from rock.deal')).rows[0];
    assert.ok(seeded.n >= 50 && seeded.with_contact === seeded.n);
    await c.query("update rock.schema_migration set checksum = repeat('0', 64) where version = '001_v0_2_baseline'");
  } finally { await c.end(); }
  await assert.rejects(() => setup('rock_mvp_test_migrations_fresh', false), /checksum mismatch for 001_v0_2_baseline/);
});
