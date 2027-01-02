import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { ADMIN_URL, dbUrl, openAppDb } from '../src/index.ts';
import { applyMigrations, ensureAppRole, listMigrations, readOwnerDbIdentity } from '../src/migrate.ts';
import { seed } from '../src/seed.ts';
import { setup } from '../src/setup.ts';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const MIG056_SQL = readFileSync(new URL('../migrations/056_contact_reports_to.sql', import.meta.url), 'utf8');

async function withTempDb(name: string, fn: (dbName: string) => Promise<void>): Promise<void> {
  const admin = new pg.Client(ADMIN_URL);
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.query(`create database ${name}`);
  } finally {
    await admin.end();
  }
  try {
    await fn(name);
  } finally {
    const cleanup = new pg.Client(ADMIN_URL);
    await cleanup.connect();
    try {
      await cleanup.query(`drop database if exists ${name} with (force)`);
    } finally {
      await cleanup.end();
    }
  }
}

async function prepareDbUpTo(dbName: string, exclusiveVersionPrefix: string) {
  const c = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
  await c.connect();
  try {
    await c.query('begin');
    await ensureAppRole(c);
    const schemaSql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
    await c.query(schemaSql);
    await seed((s, p) => c.query(s, p as any[]));
    await c.query(`create table rock.schema_migration (
      version text primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now()
    )`);
    await c.query(
      'insert into rock.schema_migration (version, name, checksum) values ($1, $2, $3)',
      ['001_v0_2_baseline', 'schema.sql (v0.2 baseline)', sha256(schemaSql)],
    );
    for (const m of listMigrations().filter((x) => x.version < exclusiveVersionPrefix)) {
      await c.query(m.sql);
      await c.query(
        'insert into rock.schema_migration (version, name, checksum) values ($1, $2, $3)',
        [m.version, m.version, sha256(m.sql)],
      );
    }
    const tenantId = (await c.query('select id from rock.tenant order by id limit 1')).rows[0].id as string;
    const userId = (await c.query('select id from rock.app_user where tenant_id = $1 order by id limit 1', [tenantId])).rows[0].id as string;
    const accounts = (await c.query('select id from rock.account where tenant_id = $1 order by id limit 2', [tenantId])).rows.map((r) => String(r.id));
    await c.query('commit');
    return { tenantId, userId, account1: accounts[0], account2: accounts[1] };
  } finally {
    await c.end();
  }
}

test('056 upgrades cleanly from 055, is idempotent, and rejects RLS or non-read-committed execution', async () => {
  await withTempDb('rock_mvp_test_pre1_056_upgrade', async (dbName) => {
    await prepareDbUpTo(dbName, '056_');
    const id = await readOwnerDbIdentity(dbName);
    const res = await applyMigrations(dbName, { expectedIdentity: id });
    assert.deepEqual(res.applied, ['056_contact_reports_to']);

    const rerun = await applyMigrations(dbName, { expectedIdentity: id });
    assert.deepEqual(rerun.applied, []);

    const owner = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    await owner.connect();
    try {
      await owner.query('begin isolation level repeatable read');
      await assert.rejects(() => owner.query(MIG056_SQL), /read committed/i);
      await owner.query('rollback');
    } finally {
      await owner.end();
    }

    const appDb = openAppDb(dbName);
    try {
      await assert.rejects(
        () => appDb.write((q) => q(MIG056_SQL)),
        /(row level security is active|must be owner|permission denied)/i,
      );
    } finally {
      await appDb.close();
    }
  });
});

test('056 enforces self-reference CHECK, same-account composite FK, anonymized CHECK, and single-statement account merge FK', async () => {
  await withTempDb('rock_mvp_test_pre1_056_constraints', async (dbName) => {
    await setup(dbName, true);
    const c = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    await c.connect();
    try {
      const tenantId = (await c.query('select id from rock.tenant order by id limit 1')).rows[0].id as string;
      const userId = (await c.query('select id from rock.app_user where tenant_id = $1 order by id limit 1', [tenantId])).rows[0].id as string;
      const acc1 = randomUUID();
      const acc2 = randomUUID();
      await c.query("insert into rock.account (id, tenant_id, owner_id, name) values ($1, $3, $4, 'PRE1取引先A'), ($2, $3, $4, 'PRE1取引先B')", [acc1, acc2, tenantId, userId]);

      const cMgr = randomUUID();
      const cSub = randomUUID();
      const cOther = randomUUID();
      const cArchMgr = randomUUID();
      await c.query(
        `insert into rock.contact (id, tenant_id, account_id, owner_id, name)
         values ($1, $5, $6, $8, '部長'), ($2, $5, $6, $8, '課長'), ($3, $5, $7, $8, '他社担当'), ($4, $5, $6, $8, 'アーカイブ上司')`,
        [cMgr, cSub, cOther, cArchMgr, tenantId, acc1, acc2, userId],
      );
      await c.query('update rock.contact set archived_at = now() where id = $1', [cArchMgr]);

      // Self-reference rejected with 23514
      await assert.rejects(
        () => c.query('update rock.contact set reports_to_contact_id = $1 where id = $1', [cMgr]),
        (err: any) => err?.code === '23514' && err?.constraint === 'contact_reports_to_no_self',
      );

      // Cross-account manager rejected with 23503
      await assert.rejects(
        () => c.query('update rock.contact set reports_to_contact_id = $2 where id = $1', [cSub, cOther]),
        (err: any) => err?.code === '23503' && err?.constraint === 'contact_reports_to_fk',
      );

      // Valid hierarchy incl. archived manager
      await c.query('update rock.contact set reports_to_contact_id = $2 where id = $1', [cMgr, cArchMgr]);
      await c.query('update rock.contact set reports_to_contact_id = $2 where id = $1', [cSub, cMgr]);

      // Single-statement account merge moves active + archived contacts together under ON UPDATE NO ACTION NOT DEFERRABLE FK
      await c.query('update rock.contact set account_id = $2, version = version + 1, updated_at = now() where tenant_id = $1 and account_id = $3', [tenantId, acc2, acc1]);
      const moved = (await c.query('select id, account_id, reports_to_contact_id from rock.contact where id = any($1::uuid[]) order by id', [[cMgr, cSub, cArchMgr]])).rows;
      assert.equal(moved.length, 3);
      for (const row of moved) assert.equal(row.account_id, acc2);

      // Anonymized contact CHECK rejects non-null reports_to_contact_id with 23514
      const cAnon = randomUUID();
      await c.query(
        `insert into rock.contact (id, tenant_id, account_id, owner_id, name, anonymized_at)
         values ($1, $2, $3, $4, '匿名化済み担当者', now())`,
        [cAnon, tenantId, acc2, userId],
      );
      await assert.rejects(
        () => c.query('update rock.contact set reports_to_contact_id = $2 where id = $1', [cAnon, cMgr]),
        (err: any) => err?.code === '23514' && err?.constraint === 'contact_anonymized_invariants',
      );
      await assert.rejects(
        () => c.query(
          `insert into rock.contact (id, tenant_id, account_id, owner_id, name, anonymized_at, reports_to_contact_id)
           values ($1, $2, $3, $4, '匿名化済み担当者', now(), $5)`,
          [randomUUID(), tenantId, acc2, userId, cMgr],
        ),
        (err: any) => err?.code === '23514' && err?.constraint === 'contact_anonymized_invariants',
      );
    } finally {
      await c.end();
    }
  });
});
