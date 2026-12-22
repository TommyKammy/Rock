import pg from 'pg';

pg.types.setTypeParser(20, Number); // bigint: amounts are capped far below 2^53 by the schema
pg.types.setTypeParser(1082, (v) => v); // date stays 'YYYY-MM-DD', no time zone shift

export const ADMIN_URL = process.env.ROCK_ADMIN_URL ?? 'postgres://postgres:rock_local_only@127.0.0.1:55440/postgres';
export const dbUrl = (name: string) => { const u = new URL(ADMIN_URL); u.pathname = `/${name}`; return u.href; };

export type Q = (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
export type Db = ReturnType<typeof openDb>;

export function openDb(name = process.env.ROCK_DB ?? 'rock_mvp') {
  const pool = new pg.Pool({ connectionString: dbUrl(name), max: 10, options: '-c timezone=Asia/Tokyo -c statement_timeout=5000' });
  pool.on('error', (e) => console.error('db pool:', e.message));
  async function tx<T>(begin: string, fn: (q: Q) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    let broken: Error | undefined;
    try {
      await c.query(begin);
      const out = await fn((s, p) => c.query(s, p as any[]));
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch((x: Error) => { broken = x; });
      throw e;
    } finally { c.release(broken); }
  }
  return {
    /** Reads of one response share one snapshot, so a list and its totals always agree. */
    read: <T>(fn: (q: Q) => Promise<T>) => tx('begin isolation level repeatable read read only', fn),
    write: <T>(fn: (q: Q) => Promise<T>) => tx('begin', fn),
    close: () => pool.end(),
  };
}
