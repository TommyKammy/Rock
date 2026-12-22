import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

pg.types.setTypeParser(20, Number); // bigint: amounts are capped far below 2^53 by the schema
pg.types.setTypeParser(1082, (v) => v); // date stays 'YYYY-MM-DD', no time zone shift

export const ADMIN_URL = process.env.ROCK_ADMIN_URL ?? 'postgres://postgres:rock_local_only@127.0.0.1:55440/postgres';
export const dbUrl = (name: string) => { const u = new URL(ADMIN_URL); u.pathname = '/' + name; return u.href; };

/** Runtime role used by the HTTP app. It is intentionally NOT the table owner: RLS and REVOKE apply to it. */
export const APP_ROLE = 'rock_app';
export const appPassword = () => process.env.ROCK_APP_PASSWORD ?? 'rock_app_local_only';
export const appDbUrl = (name: string) => {
  // ROCK_APP_URL lets production supply only the least-privilege connection details; no owner credential is needed to start.
  const u = new URL(process.env.ROCK_APP_URL ?? dbUrl(name));
  u.pathname = '/' + name;
  u.username = APP_ROLE;
  u.password = appPassword();
  return u.href;
};

const tenantContext = new AsyncLocalStorage<string>();
/** Bind a request/tenant operation to its tenant id. The app-role DB layer sets rock.tenant_id locally in each transaction. */
export const runWithTenant = <T>(tenantId: string, fn: () => T | Promise<T>): T | Promise<T> => tenantContext.run(tenantId, fn);
export const currentTenantId = () => tenantContext.getStore();

export type Q = (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }>;
export type DbCore = {
  /** Reads of one response share one snapshot, so a list and its totals always agree. */
  read: <T>(fn: (q: Q) => Promise<T>) => Promise<T>;
  write: <T>(fn: (q: Q) => Promise<T>) => Promise<T>;
  close: () => Promise<void>;
};
/** `app` is the least-privilege, RLS-enforcing connection used by createApp for HTTP requests. */
export type Db = DbCore & { app?: DbCore };

function buildDb(pool: pg.Pool, withTenant: boolean): DbCore {
  pool.on('error', (e) => console.error('db pool:', e.message));
  async function tx<T>(begin: string, fn: (q: Q) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    let broken: Error | undefined;
    try {
      await c.query(begin);
      if (withTenant) {
        const tenantId = tenantContext.getStore();
        if (tenantId) await c.query("select set_config('rock.tenant_id', $1, true)", [tenantId]);
      }
      const out = await fn((s, p) => c.query(s, p as any[]));
      await c.query('commit');
      return out;
    } catch (e) {
      await c.query('rollback').catch((x: Error) => { broken = x; });
      throw e;
    } finally { c.release(broken); }
  }
  return {
    read: <T>(fn: (q: Q) => Promise<T>) => tx('begin isolation level repeatable read read only', fn),
    write: <T>(fn: (q: Q) => Promise<T>) => tx('begin', fn),
    close: () => pool.end(),
  };
}

function makePool(name: string, url: string): pg.Pool {
  return new pg.Pool({ connectionString: url, max: 10, options: '-c timezone=Asia/Tokyo -c statement_timeout=5000' });
}

/** Least-privilege app-role connection. Tenant-scoped tables are guarded by RLS using the AsyncLocalStorage tenant. */
export function openAppDb(name = process.env.ROCK_DB ?? 'rock_mvp'): DbCore {
  return buildDb(makePool(name, appDbUrl(name)), true);
}

/** Owner connection for setup, migrations, fixtures and direct test inspection; HTTP requests go through `.app`. */
export function openDb(name = process.env.ROCK_DB ?? 'rock_mvp'): Db {
  const owner = buildDb(makePool(name, dbUrl(name)), false);
  const app = openAppDb(name);
  return { ...owner, app, close: async () => { await Promise.all([owner.close(), app.close()]); } };
}
