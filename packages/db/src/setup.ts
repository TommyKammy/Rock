// Creates the database and the synthetic data. --reset drops Rock's own database first.
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { ADMIN_URL, dbUrl } from './index.ts';
import { seed } from './seed.ts';

export async function setup(name: string, reset: boolean): Promise<'created' | 'kept'> {
  // Each test file may use its own throwaway database (rock_mvp_test_<slug>) so parallel runs never share state.
  if (!/^rock_mvp(_test(_[a-z0-9_]+)?)?$/.test(name)) throw new Error(`refusing to manage database ${name}`);
  const admin = new pg.Client(ADMIN_URL);
  await admin.connect();
  try {
    if (reset) await admin.query(`drop database if exists ${name} with (force)`);
    const has = await admin.query('select 1 from pg_database where datname = $1', [name]);
    if (has.rowCount) return 'kept';
    await admin.query(`create database ${name}`);
  } finally { await admin.end(); }
  const c = new pg.Client({ connectionString: dbUrl(name), options: '-c timezone=Asia/Tokyo' });
  await c.connect();
  try {
    await c.query('begin');
    await c.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    await seed((s, p) => c.query(s, p as any[]));
    await c.query('commit');
  } catch (e) {
    await c.end();
    const a = new pg.Client(ADMIN_URL); await a.connect();
    await a.query(`drop database if exists ${name} with (force)`); await a.end(); // never leave a half-made database
    throw e;
  }
  await c.end();
  return 'created';
}

if (import.meta.main) {
  const r = await setup(process.env.ROCK_DB ?? 'rock_mvp', process.argv.includes('--reset'));
  console.log(r === 'created' ? 'DB を作り、合成データを入れました。' : '既存の DB をそのまま使います。');
}
