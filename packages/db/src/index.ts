import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';

pg.types.setTypeParser(20, Number); // bigint: amounts are capped far below 2^53 by the schema
pg.types.setTypeParser(1082, (v) => v); // date stays 'YYYY-MM-DD', no time zone shift

export const ADMIN_URL = process.env.ROCK_ADMIN_URL ?? 'postgres://postgres:rock_local_only@127.0.0.1:55440/postgres';
export const dbUrl = (name: string) => { const u = new URL(ADMIN_URL); u.pathname = '/' + name; return u.href; };

/** Runtime role used by the HTTP app. It is intentionally NOT the table owner: RLS and REVOKE apply to it. */
export const APP_ROLE = 'rock_app';
export const appPassword = () => process.env.ROCK_APP_PASSWORD ?? 'rock_app_local_only';

export type ResolvedDbConfig = {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  connectionString: string;
};

const FORBIDDEN_DB_QUERY_PARAMS = new Set(['host', 'hostaddr', 'port', 'dbname', 'service', 'passfile']);

/**
 * Single source of truth for app DB connection parameters.
 * Rejects query-parameter target overrides, multi-host strings, Unix socket paths,
 * and percent-encoded host characters while preserving connection options such as
 * sslmode and application_name for normal environments.
 */
export const resolveAppDbConfig = (name: string, env: Record<string, string | undefined> = process.env): ResolvedDbConfig => {
  const adminRaw = env.ROCK_ADMIN_URL ?? 'postgres://postgres:rock_local_only@127.0.0.1:55440/postgres';
  const base = env.ROCK_APP_URL ?? (() => {
    const u = new URL(adminRaw);
    u.pathname = '/' + name;
    return u.href;
  })();
  const u = new URL(base);
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new Error('DB URL のプロトコルは postgres: または postgresql: である必要があります。');
  }
  for (const key of u.searchParams.keys()) {
    if (FORBIDDEN_DB_QUERY_PARAMS.has(key.toLowerCase())) {
      throw new Error('DB URL のクエリパラメータによる接続先上書き（host/hostaddr/port/dbname/service/passfile）は許可されていません。');
    }
  }
  if (!u.hostname || u.hostname.includes(',') || u.hostname.startsWith('/') || u.hostname.includes('%')) {
    throw new Error('DB URL のホスト名が曖昧または不正です。単一のホストを指定してください。');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = u.port ? Number(u.port) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('DB URL のポート番号が不正です。');
  }
  const password = env.ROCK_APP_PASSWORD ?? 'rock_app_local_only';
  // Preserve non-routing query options (e.g. sslmode, application_name, connect_timeout).
  const out = new URL(u.href);
  out.username = APP_ROLE;
  out.password = password;
  out.pathname = '/' + encodeURIComponent(name);
  return {
    host,
    port,
    database: name,
    user: APP_ROLE,
    password,
    connectionString: out.href,
  };
};

export const resolveAppDbUrl = (name: string, env: Record<string, string | undefined> = process.env): string =>
  resolveAppDbConfig(name, env).connectionString;
export const appDbUrl = (name: string) => resolveAppDbUrl(name, process.env);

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

function makePool(_name: string, conn: string | ResolvedDbConfig): pg.Pool {
  const connectionString = typeof conn === 'string' ? conn : conn.connectionString;
  return new pg.Pool({ connectionString, max: 10, options: '-c timezone=Asia/Tokyo -c statement_timeout=5000' });
}

/** Least-privilege app-role connection. Tenant-scoped tables are guarded by RLS using the AsyncLocalStorage tenant. */
export function openAppDb(name?: string, env: Record<string, string | undefined> = process.env): DbCore {
  const dbName = name ?? env.ROCK_DB ?? 'rock_mvp';
  return buildDb(makePool(dbName, resolveAppDbConfig(dbName, env)), true);
}

/** Owner connection for setup, migrations, fixtures and direct test inspection; HTTP requests go through `.app`. */
export function openDb(name = process.env.ROCK_DB ?? 'rock_mvp'): Db {
  const owner = buildDb(makePool(name, dbUrl(name)), false);
  const app = openAppDb(name);
  return { ...owner, app, close: async () => { await Promise.all([owner.close(), app.close()]); } };
}
