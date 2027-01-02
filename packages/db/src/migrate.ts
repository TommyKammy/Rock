// Versioned schema migrations for Rock. The original schema.sql is the frozen v0.2 baseline (001);
// every later structural change lives in packages/db/migrations/NNN_name.sql and is applied once, in order.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { APP_ROLE, appPassword, dbUrl } from './index.ts';
import { ensurePgBossSchema } from './pgboss-setup.ts';

type Client = pg.Client | pg.PoolClient;
export type MigrationResult = { applied: string[]; versions: string[] };

const MIGRATIONS_URL = new URL('../migrations/', import.meta.url);
const BASELINE_VERSION = '001_v0_2_baseline';
const REQUIRED_BASELINE_TABLES = [
  'rock.tenant', 'rock.app_user', 'rock.sales_role', 'rock.deal', 'rock.quote_approval',
  'rock.note_document', 'rock.custom_field_def', 'rock.user_session', 'rock.outbox_event', 'rock.audit_event',
];
const DB_NAME_RE = /^rock_mvp(_test(_[a-z0-9_]+)?)?$/;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Creates/synchronises the least-privilege runtime role. Only the migration/owner connection runs this. */
export async function ensureAppRole(client: Client): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(APP_ROLE)) throw new Error('invalid app role name');
  const literal = "'" + appPassword().replaceAll("'", "''") + "'";
  const exists = await client.query('select 1 from pg_roles where rolname = $1', [APP_ROLE]);
  if (exists.rowCount) await client.query(`alter role "${APP_ROLE}" with login password ${literal}`);
  else await client.query(`create role "${APP_ROLE}" login password ${literal}`);
}

type Migration = { version: string; sql: string; checksum: string };

/** Numbered SQL migrations after the frozen baseline, ordered by filename. */
export function listMigrations(): Migration[] {
  return readdirSync(MIGRATIONS_URL, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^\d{3}_[a-z0-9_]+\.sql$/.test(entry.name))
    .map((entry) => {
      const version = entry.name.replace(/\.sql$/, '');
      const sql = readFileSync(new URL(entry.name, MIGRATIONS_URL), 'utf8');
      return { version, sql, checksum: sha256(sql) };
    })
    .sort((a, b) => a.version.localeCompare(b.version));
}

function baselineMigration(): Migration {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  return { version: BASELINE_VERSION, sql, checksum: sha256(sql) };
}

async function hasBaselineTables(client: Client): Promise<boolean> {
  for (const table of REQUIRED_BASELINE_TABLES) {
    const r = await client.query('select to_regclass($1) as name', [table]);
    if (!r.rows[0]?.name) return false;
  }
  return true;
}

/**
 * Applies pending migrations inside the caller's open transaction. Used by setup (fresh DB) and migrateClient (existing DB).
 * - The first time, an already-present v0.2 schema is recorded as baseline 001 without re-running schema.sql.
 * - Each applied checksum is verified later, so editing a released migration fails closed.
 */
export async function migrateInTransaction(client: Client): Promise<MigrationResult> {
  await client.query("select pg_advisory_xact_lock(hashtext('rock_schema_migrations'))");
  await ensureAppRole(client);
  const hasTable = await client.query("select to_regclass('rock.schema_migration') as name");
  if (!hasTable.rows[0]?.name) {
    if (!(await hasBaselineTables(client))) {
      throw new Error('Rock baseline schema was not found. Run a fresh db:setup --reset (this database is not a v0.2 baseline).');
    }
    await client.query(`create table rock.schema_migration (
      version text primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now()
    )`);
  }
  const migrations = [baselineMigration(), ...listMigrations()];
  const appliedRows = (await client.query('select version, checksum from rock.schema_migration order by version')).rows as { version: string; checksum: string }[];
  const applied = new Map(appliedRows.map((row) => [row.version, row.checksum]));
  for (const migration of migrations) {
    const recorded = applied.get(migration.version);
    if (recorded !== undefined && recorded !== migration.checksum) {
      throw new Error(`Migration checksum mismatch for ${migration.version}; released migrations must not be edited.`);
    }
  }
  const rawThresholdBp = process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP;
  if (rawThresholdBp !== undefined) {
    if (rawThresholdBp === '' || !/^\d+$/.test(rawThresholdBp)) {
      throw new Error('ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP must be a digits-only integer between 0 and 10000 (empty string and whitespace are not allowed).');
    }
    const parsedThreshold = Number(rawThresholdBp);
    if (!Number.isSafeInteger(parsedThreshold) || parsedThreshold < 0 || parsedThreshold > 10000) {
      throw new Error('ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP must be a digits-only integer between 0 and 10000.');
    }
    await client.query("select set_config('rock.discount_approval_threshold_bp', $1, true)", [String(parsedThreshold)]);
  }
  const newlyApplied: string[] = [];
  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;
    if (migration.version === BASELINE_VERSION) {
      // setup has just executed schema.sql into this transaction, or this is an existing v0.2 database.
      await client.query('insert into rock.schema_migration (version, name, checksum) values ($1, $2, $3)', [migration.version, 'schema.sql (v0.2 baseline)', migration.checksum]);
    } else {
      await client.query(migration.sql);
      await client.query('insert into rock.schema_migration (version, name, checksum) values ($1, $2, $3)', [migration.version, migration.version, migration.checksum]);
    }
    newlyApplied.push(migration.version);
  }
  return { applied: newlyApplied, versions: migrations.map((m) => m.version) };
}

export type OwnerDbIdentity = {
  database: string;
  oid: string;
  serverAddr: string | null;
  serverPort: number | null;
};

export async function readDbIdentityInTx(client: Client): Promise<OwnerDbIdentity> {
  const row = (await client.query(
    `select current_database() as db,
            (select oid::text from pg_database where datname = current_database()) as oid,
            host(inet_server_addr()) as addr,
            inet_server_port() as port`,
  )).rows[0];
  return {
    database: String(row.db),
    oid: String(row.oid),
    serverAddr: row.addr === null || row.addr === undefined ? null : String(row.addr),
    serverPort: row.port === null || row.port === undefined ? null : Number(row.port),
  };
}

function sameOwnerDbIdentity(a: OwnerDbIdentity, b: OwnerDbIdentity): boolean {
  return a.database === b.database
    && a.oid === b.oid
    && a.serverAddr === b.serverAddr
    && a.serverPort === b.serverPort;
}

/** Reads the target database identity using the migration/owner connection (read-only). */
export async function readOwnerDbIdentity(name = process.env.ROCK_DB ?? 'rock_mvp'): Promise<OwnerDbIdentity> {
  if (!DB_NAME_RE.test(name)) throw new Error(`refusing to manage database ${name}`);
  const client = new pg.Client({ connectionString: dbUrl(name), options: '-c timezone=Asia/Tokyo' });
  await client.connect();
  try {
    return await readDbIdentityInTx(client);
  } finally {
    await client.end();
  }
}

/** Applies pending migrations to an existing database in its own transaction. */
export async function applyMigrations(
  name = process.env.ROCK_DB ?? 'rock_mvp',
  opts?: { expectedIdentity?: OwnerDbIdentity },
): Promise<MigrationResult> {
  if (!DB_NAME_RE.test(name)) throw new Error(`refusing to manage database ${name}`);
  const client = new pg.Client({ connectionString: dbUrl(name), options: '-c timezone=Asia/Tokyo' });
  await client.connect();
  let result: MigrationResult;
  try {
    await client.query('begin isolation level read committed');
    if (opts?.expectedIdentity) {
      const actual = await readDbIdentityInTx(client);
      if (!sameOwnerDbIdentity(actual, opts.expectedIdentity)) {
        throw new Error(
          `Migration aborted: owner DB identity mismatch (expected=${JSON.stringify(opts.expectedIdentity)}, actual=${JSON.stringify(actual)})`,
        );
      }
    }
    result = await migrateInTransaction(client);
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => undefined);
    throw e;
  } finally {
    await client.end();
  }
  await ensurePgBossSchema(name);
  return result;
}

function parseMigrateCliArgs(args: string[]): { printIdentity: boolean; expectedIdentity?: OwnerDbIdentity } {
  let printIdentity = false;
  let expectedDb: string | undefined;
  let expectedOid: string | undefined;
  let expectedServerAddr: string | undefined;
  let expectedServerPortRaw: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') continue;
    if (a === '--print-identity') { printIdentity = true; continue; }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    const readAllowEmpty = (): string => {
      if (eq >= 0) return a.slice(eq + 1).trim();
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${key} の値を指定してください。`);
      return v.trim();
    };
    if (key === '--expected-db') expectedDb = readAllowEmpty();
    else if (key === '--expected-oid') expectedOid = readAllowEmpty();
    else if (key === '--expected-server-addr') expectedServerAddr = readAllowEmpty();
    else if (key === '--expected-server-port') expectedServerPortRaw = readAllowEmpty();
    else throw new Error(`不明な引数です: ${a}`);
  }

  const hasAnyExpected = expectedDb !== undefined
    || expectedOid !== undefined
    || expectedServerAddr !== undefined
    || expectedServerPortRaw !== undefined;

  if (printIdentity && hasAnyExpected) {
    throw new Error('--print-identity と --expected-* は同時に指定できません。');
  }
  if (!hasAnyExpected) return { printIdentity };

  if (!expectedDb || !expectedOid || expectedServerAddr === undefined || expectedServerPortRaw === undefined) {
    throw new Error('--expected-db / --expected-oid / --expected-server-addr / --expected-server-port は 4 つすべて指定してください。');
  }
  const serverAddr = expectedServerAddr === '' || expectedServerAddr.toLowerCase() === 'null' ? null : expectedServerAddr;
  let serverPort: number | null;
  if (expectedServerPortRaw === '' || expectedServerPortRaw.toLowerCase() === 'null') {
    serverPort = null;
  } else {
    const parsed = Number(expectedServerPortRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
      throw new Error('--expected-server-port には null または 1〜65535 の整数を指定してください。');
    }
    serverPort = parsed;
  }
  return {
    printIdentity: false,
    expectedIdentity: {
      database: expectedDb,
      oid: expectedOid,
      serverAddr,
      serverPort,
    },
  };
}

if (import.meta.main) {
  const cli = parseMigrateCliArgs(process.argv.slice(2));
  if (cli.printIdentity || cli.expectedIdentity) {
    const envDb = (process.env.ROCK_DB ?? '').trim();
    if (!envDb) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください。');
    if (cli.printIdentity) {
      const id = await readOwnerDbIdentity(envDb);
      console.log(JSON.stringify(id, null, 2));
    } else {
      const result = await applyMigrations(envDb, { expectedIdentity: cli.expectedIdentity });
      console.log(result.applied.length ? `適用した移行: ${result.applied.join(', ')}` : 'すべての移行は適用済みです。');
    }
  } else {
    const name = process.env.ROCK_DB ?? 'rock_mvp';
    const result = await applyMigrations(name);
    console.log(result.applied.length ? `適用した移行: ${result.applied.join(', ')}` : 'すべての移行は適用済みです。');
  }
}
