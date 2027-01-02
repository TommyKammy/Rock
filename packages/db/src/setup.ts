// Creates the database and synthetic data (--reset drops Rock's own database first), then applies pending migrations.
// For an existing database it never drops or re-seeds: it only applies numbered migrations in place.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { ADMIN_URL, dbUrl } from './index.ts';
import { applyMigrations, migrateInTransaction } from './migrate.ts';
import { ensurePgBossSchema } from './pgboss-setup.ts';
import { seed } from './seed.ts';

export type SetupResult = 'created' | 'kept' | 'migrated';

export async function setup(name: string, reset: boolean): Promise<SetupResult> {
  // Each test file may use its own throwaway database (rock_mvp_test_<slug>) so parallel test files never share state.
  if (!/^rock_mvp(_test(_[a-z0-9_]+)?)?$/.test(name)) throw new Error(`refusing to manage database ${name}`);
  const admin = new pg.Client(ADMIN_URL);
  await admin.connect();
  let exists = false;
  try {
    if (reset) await admin.query(`drop database if exists ${name} with (force)`);
    const has = await admin.query('select 1 from pg_database where datname = $1', [name]);
    exists = Boolean(has.rowCount);
  } finally { await admin.end(); }

  if (exists) {
    // Existing data is preserved; pending numbered migrations are applied transactionally.
    const result = await applyMigrations(name);
    return result.applied.length ? 'migrated' : 'kept';
  }

  const admin2 = new pg.Client(ADMIN_URL);
  await admin2.connect();
  try { await admin2.query(`create database ${name}`); } finally { await admin2.end(); }
  const c = new pg.Client({ connectionString: dbUrl(name), options: '-c timezone=Asia/Tokyo' });
  await c.connect();
  try {
    await c.query('begin isolation level read committed');
    await c.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    await seed((s, p) => c.query(s, p as any[]));
    await migrateInTransaction(c);
    await c.query('commit');
  } catch (e) {
    await c.query('rollback').catch(() => undefined);
    await c.end();
    const a = new pg.Client(ADMIN_URL); await a.connect();
    await a.query(`drop database if exists ${name} with (force)`); await a.end(); // never leave a half-made database
    throw e;
  }
  await c.end();
  await ensurePgBossSchema(name);
  return 'created';
}

if (import.meta.main) {
  const r = await setup(process.env.ROCK_DB ?? 'rock_mvp', process.argv.includes('--reset'));
  console.log(r === 'created' ? 'DB を作り、合成データを入れました（最新の移行を適用済み）。' : r === 'migrated' ? '既存の DB に未適用の移行を適用しました（データは保持）。' : '既存の DB は最新です。そのまま使います。');
}
