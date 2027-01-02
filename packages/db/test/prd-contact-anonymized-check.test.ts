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
const MIG055_SQL = readFileSync(new URL('../migrations/055_contact_anonymized_check.sql', import.meta.url), 'utf8');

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

async function prepareDbUpTo(dbName: string, exclusiveVersionPrefix: string): Promise<{
  tenant1: string;
  user1: string;
  account1: string;
  deal1: string;
  tenant2: string;
  user2: string;
  account2: string;
  deal2: string;
}> {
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
    const tenant1 = (await c.query('select id from rock.tenant order by id limit 1')).rows[0].id as string;
    const user1 = (await c.query('select id from rock.app_user where tenant_id = $1 order by id limit 1', [tenant1])).rows[0].id as string;
    const account1 = (await c.query('select id from rock.account where tenant_id = $1 order by id limit 1', [tenant1])).rows[0].id as string;
    const deal1 = (await c.query('select id from rock.deal where tenant_id = $1 order by id limit 1', [tenant1])).rows[0].id as string;

    const tenant2 = randomUUID();
    const role2 = randomUUID();
    const user2 = randomUUID();
    const account2 = randomUUID();
    const deal2 = randomUUID();
    await c.query("insert into rock.tenant (id, name) values ($1, 'PRD第二テナント')", [tenant2]);
    await c.query("insert into rock.sales_role (id, tenant_id, name, is_admin) values ($1, $2, '管理者', true)", [role2, tenant2]);
    await c.query(
      "insert into rock.app_user (id, tenant_id, role_id, name, sort, email, active) values ($1, $2, $3, '第二管理者', 1, 'prd2@example.test', true)",
      [user2, tenant2, role2],
    );
    await c.query(
      "insert into rock.account (id, tenant_id, owner_id, name) values ($1, $2, $3, '第二取引先')",
      [account2, tenant2, user2],
    );
    await c.query(
      "insert into rock.deal (id, tenant_id, account_id, owner_id, name, stage, amount, close_date) values ($1, $2, $3, $4, '第二商談', 'discovery', 1000, '2027-06-30')",
      [deal2, tenant2, account2, user2],
    );
    await c.query('commit');
    return { tenant1, user1, account1, deal1, tenant2, user2, account2, deal2 };
  } finally {
    await c.end();
  }
}

async function insertCleanAnonymized(c: pg.Client, tenantId: string, accountId: string, ownerId: string, dealId?: string): Promise<string> {
  const id = randomUUID();
  await c.query(
    `insert into rock.contact
       (id, tenant_id, account_id, owner_id, name, title, department, email, phone, mobile, custom, is_primary, anonymized_at)
     values ($1, $2, $3, $4, '匿名化済み担当者', '', '', '', '', '', '{}'::jsonb, false, now())`,
    [id, tenantId, accountId, ownerId],
  );
  if (dealId) {
    await c.query(
      `insert into rock.deal_contact_role (tenant_id, deal_id, contact_id, role, is_primary, note)
       values ($1, $2, $3, 'evaluator', false, '')`,
      [tenantId, dealId, id],
    );
  }
  return id;
}

test('055 applies cleanly on multi-tenant DB without mutating any contact, role, deal, or token', async () => {
  await withTempDb('rock_mvp_test_prd_055_clean', async (dbName) => {
    const ids = await prepareDbUpTo(dbName, '055_');
    const c = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    await c.connect();
    try {
      await insertCleanAnonymized(c, ids.tenant1, ids.account1, ids.user1, ids.deal1);
      await insertCleanAnonymized(c, ids.tenant2, ids.account2, ids.user2, ids.deal2);

      const snapContactsBefore = (await c.query('select id, name, title, department, email, phone, mobile, custom, is_primary, anonymized_at, version, updated_at from rock.contact order by id')).rows;
      const snapRolesBefore = (await c.query('select id, deal_id, contact_id, role, is_primary, note, updated_at from rock.deal_contact_role order by id')).rows;
      const snapDealsBefore = (await c.query('select id, version, updated_at, touched_at, contact_roles_token from rock.deal order by id')).rows;

      const ownerIdentity = await readOwnerDbIdentity(dbName);
      const res = await applyMigrations(dbName, { expectedIdentity: ownerIdentity });
      assert.deepEqual(res.applied, ['055_contact_anonymized_check']);

      const snapContactsAfter = (await c.query('select id, name, title, department, email, phone, mobile, custom, is_primary, anonymized_at, version, updated_at from rock.contact order by id')).rows;
      const snapRolesAfter = (await c.query('select id, deal_id, contact_id, role, is_primary, note, updated_at from rock.deal_contact_role order by id')).rows;
      const snapDealsAfter = (await c.query('select id, version, updated_at, touched_at, contact_roles_token from rock.deal order by id')).rows;

      assert.deepEqual(snapContactsAfter, snapContactsBefore);
      assert.deepEqual(snapRolesAfter, snapRolesBefore);
      assert.deepEqual(snapDealsAfter, snapDealsBefore);

      const constraint = (await c.query(
        "select conname from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
      )).rows;
      assert.equal(constraint.length, 1);

      // Re-running is a no-op
      const rerun = await applyMigrations(dbName, { expectedIdentity: ownerIdentity });
      assert.deepEqual(rerun.applied, []);
    } finally {
      await c.end();
    }
  });
});

test('055 aborts whole migration transaction (including pending 054) on dirty contact, dirty role note, or dirty role primary in any tenant without leaking PII', async () => {
  const cases: Array<{
    label: string;
    setupDirty: (c: pg.Client, ids: Awaited<ReturnType<typeof prepareDbUpTo>>) => Promise<{ secretTokens: string[] }>;
    expectedMsg: RegExp;
  }> = [
    {
      label: 're-entered contact fields in second tenant',
      setupDirty: async (c, ids) => {
        const ctId = randomUUID();
        const secretName = '秘密再入力氏名XYZ';
        const secretEmail = 'secret-reinput@example.test';
        await c.query(
          `insert into rock.contact
             (id, tenant_id, account_id, owner_id, name, title, department, email, phone, mobile, custom, is_primary, anonymized_at)
           values ($1, $2, $3, $4, $5, '役職秘密', '部署秘密', $6, '03-9999-0000', '090-9999-0000', '{"k":"v"}'::jsonb, true, now())`,
          [ctId, ids.tenant2, ids.account2, ids.user2, secretName, secretEmail],
        );
        return { secretTokens: [ctId, secretName, secretEmail, '役職秘密', '部署秘密', '03-9999-0000', '090-9999-0000'] };
      },
      expectedMsg: /contacts=1, roles=0/,
    },
    {
      label: 'dirty deal_contact_role note in second tenant',
      setupDirty: async (c, ids) => {
        const ctId = await insertCleanAnonymized(c, ids.tenant2, ids.account2, ids.user2);
        const roleId = randomUUID();
        const secretNote = '非公開関係者メモSECRET';
        await c.query(
          `insert into rock.deal_contact_role (id, tenant_id, deal_id, contact_id, role, is_primary, note)
           values ($1, $2, $3, $4, 'champion', false, $5)`,
          [roleId, ids.tenant2, ids.deal2, ctId, secretNote],
        );
        return { secretTokens: [ctId, roleId, secretNote] };
      },
      expectedMsg: /contacts=0, roles=1/,
    },
    {
      label: 'dirty deal_contact_role is_primary in second tenant',
      setupDirty: async (c, ids) => {
        const ctId = await insertCleanAnonymized(c, ids.tenant2, ids.account2, ids.user2);
        const roleId = randomUUID();
        await c.query(
          `insert into rock.deal_contact_role (id, tenant_id, deal_id, contact_id, role, is_primary, note)
           values ($1, $2, $3, $4, 'decision_maker', true, '')`,
          [roleId, ids.tenant2, ids.deal2, ctId],
        );
        return { secretTokens: [ctId, roleId] };
      },
      expectedMsg: /contacts=0, roles=1/,
    },
  ];

  for (let i = 0; i < cases.length; i += 1) {
    const tc = cases[i]!;
    await withTempDb(`rock_mvp_test_prd_055_dirty_${i}`, async (dbName) => {
      // Stop at 053 so both 054 and 055 are pending in the SAME transaction.
      const ids = await prepareDbUpTo(dbName, '054_');
      const c = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
      await c.connect();
      try {
        const { secretTokens } = await tc.setupDirty(c, ids);
        const contactsBefore = (await c.query('select id, name, email, is_primary, custom from rock.contact order by id')).rows;
        const rolesBefore = (await c.query('select id, note, is_primary from rock.deal_contact_role order by id')).rows;

        await assert.rejects(
          () => applyMigrations(dbName),
          (err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            assert.match(msg, tc.expectedMsg, `${tc.label}: unexpected message: ${msg}`);
            for (const secret of secretTokens) {
              assert.equal(msg.includes(secret), false, `${tc.label}: error message leaked ${secret}`);
            }
            return true;
          },
        );

        // Verify pending 054 was ALSO rolled back
        const col054 = (await c.query(
          "select count(*)::int as n from information_schema.columns where table_schema='rock' and table_name='deal' and column_name='contact_roles_token'",
        )).rows[0].n;
        assert.equal(col054, 0, `${tc.label}: 054 column must be rolled back`);
        const migRows = (await c.query(
          "select version from rock.schema_migration where version in ('054_deal_contact_roles_token', '055_contact_anonymized_check')",
        )).rows;
        assert.equal(migRows.length, 0, `${tc.label}: neither 054 nor 055 may be recorded`);

        // Verify no data was modified or deleted
        assert.deepEqual((await c.query('select id, name, email, is_primary, custom from rock.contact order by id')).rows, contactsBefore);
        assert.deepEqual((await c.query('select id, note, is_primary from rock.deal_contact_role order by id')).rows, rolesBefore);
      } finally {
        await c.end();
      }
    });
  }
});

test('055 fails closed when row_security_active is true (rock_app / RLS-enabled role)', async () => {
  await withTempDb('rock_mvp_test_prd_055_rls', async (dbName) => {
    const ids = await prepareDbUpTo(dbName, '055_');
    const c = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    await c.connect();
    try {
      // Seed a dirty contact so a naive RLS-restricted count would see 0 rows.
      await c.query(
        `insert into rock.contact
           (id, tenant_id, account_id, owner_id, name, anonymized_at)
         values ($1, $2, $3, $4, 'RLS遮蔽汚れ行', now())`,
        [randomUUID(), ids.tenant2, ids.account2, ids.user2],
      );

      // 1. Via SET LOCAL ROLE rock_app (no rock.tenant_id set -> would silently see 0 rows without guard)
      await c.query('begin');
      await c.query('set local role rock_app');
      await assert.rejects(() => c.query(MIG055_SQL), /row level security is active/i);
      await c.query('rollback');
    } finally {
      await c.end();
    }

    // 2. Via separate app DB connection (rock_app directly)
    const appDb = openAppDb(dbName);
    try {
      await assert.rejects(
        () => appDb.write((q) => q(MIG055_SQL)),
        /row level security is active/i,
      );
    } finally {
      await appDb.close();
    }
  });
});

test('after 055, direct SQL UPDATE/INSERT violating any of the 8 anonymized contact columns fails with 23514', async () => {
  await withTempDb('rock_mvp_test_prd_055_check', async (dbName) => {
    const ids = await prepareDbUpTo(dbName, '055_');
    await applyMigrations(dbName);
    const c = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    await c.connect();
    try {
      const cleanId = await insertCleanAnonymized(c, ids.tenant1, ids.account1, ids.user1);

      const updates: Array<[string, unknown[]]> = [
        ["update rock.contact set name = '再入力' where id = $1", [cleanId]],
        ["update rock.contact set title = '部長' where id = $1", [cleanId]],
        ["update rock.contact set department = '営業部' where id = $1", [cleanId]],
        ["update rock.contact set email = 'x@example.test' where id = $1", [cleanId]],
        ["update rock.contact set phone = '03-1111-2222' where id = $1", [cleanId]],
        ["update rock.contact set mobile = '090-1111-2222' where id = $1", [cleanId]],
        ["update rock.contact set custom = '{\"a\":1}'::jsonb where id = $1", [cleanId]],
        ['update rock.contact set is_primary = true where id = $1', [cleanId]],
      ];
      for (const [sql, params] of updates) {
        await assert.rejects(
          () => c.query(sql, params),
          (err: any) => err?.code === '23514' && String(err?.constraint) === 'contact_anonymized_invariants',
          `expected 23514 for: ${sql}`,
        );
      }

      // Direct INSERT of violating anonymized row is rejected
      await assert.rejects(
        () => c.query(
          `insert into rock.contact (tenant_id, account_id, owner_id, name, is_primary, anonymized_at)
           values ($1, $2, $3, '匿名化済み担当者', true, now())`,
          [ids.tenant1, ids.account1, ids.user1],
        ),
        (err: any) => err?.code === '23514' && String(err?.constraint) === 'contact_anonymized_invariants',
      );

      // Valid non-violating updates on clean anonymized contact still succeed
      await c.query('update rock.contact set archived_at = now(), version = version + 1 where id = $1', [cleanId]);
      // Non-anonymized contact can hold normal values
      const normalId = randomUUID();
      await c.query(
        `insert into rock.contact (id, tenant_id, account_id, owner_id, name, email, is_primary)
         values ($1, $2, $3, $4, '通常担当者', 'ok@example.test', true)`,
        [normalId, ids.tenant1, ids.account1, ids.user1],
      );
      await c.query("update rock.contact set title = '課長' where id = $1", [normalId]);
    } finally {
      await c.end();
    }
  });
});

test('fresh setup installs contact_anonymized_invariants and owner DB identity guard rejects mismatches', async () => {
  await withTempDb('rock_mvp_test_prd_055_fresh', async (dbName) => {
    assert.equal(await setup(dbName, true), 'created');
    const c = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    await c.connect();
    try {
      const con = (await c.query(
        "select conname from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
      )).rows;
      assert.equal(con.length, 1);
    } finally {
      await c.end();
    }

    const ownerId = await readOwnerDbIdentity(dbName);
    const appDb = openAppDb(dbName);
    try {
      const appId = await appDb.read(async (q) => {
        const r = (await q(
          `select current_database() as db,
                  (select oid::text from pg_database where datname = current_database()) as oid,
                  host(inet_server_addr()) as addr,
                  inet_server_port() as port`,
        )).rows[0];
        return {
          database: String(r.db),
          oid: String(r.oid),
          serverAddr: r.addr === null || r.addr === undefined ? null : String(r.addr),
          serverPort: r.port === null || r.port === undefined ? null : Number(r.port),
        };
      });
      assert.deepEqual(ownerId, appId);
    } finally {
      await appDb.close();
    }

    // Matching identity succeeds
    assert.deepEqual((await applyMigrations(dbName, { expectedIdentity: ownerId })).applied, []);
  });

  await withTempDb('rock_mvp_test_prd_055_identity_mismatch', async (dbName) => {
    await prepareDbUpTo(dbName, '055_');
    const ownerId = await readOwnerDbIdentity(dbName);
    const mismatches = [
      { ...ownerId, database: 'other_db' },
      { ...ownerId, oid: '999999999' },
      { ...ownerId, serverAddr: '127.0.0.2' },
      { ...ownerId, serverPort: 54321 },
    ];
    for (const bad of mismatches) {
      await assert.rejects(() => applyMigrations(dbName, { expectedIdentity: bad }), /owner DB identity mismatch/);
    }
    const c = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    await c.connect();
    try {
      const con = (await c.query(
        "select count(*)::int as n from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
      )).rows[0].n;
      assert.equal(con, 0, 'mismatched identity must not apply migration 055');
    } finally {
      await c.end();
    }
  });
});

test('055 rejects active lock contention via NOWAIT and rejects non-read-committed isolation levels', async () => {
  await withTempDb('rock_mvp_test_prd_055_guards', async (dbName) => {
    const ids = await prepareDbUpTo(dbName, '055_');
    const holder = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    const runner = new pg.Client({ connectionString: dbUrl(dbName), options: '-c timezone=Asia/Tokyo' });
    await holder.connect();
    await runner.connect();
    try {
      // 1. Direct execution under repeatable read must abort immediately
      await runner.query('begin isolation level repeatable read');
      await assert.rejects(() => runner.query(MIG055_SQL), /read committed/i);
      await runner.query('rollback');

      // 2. Concurrent FOR UPDATE lock on rock.contact causes NOWAIT abort (55P03) and rolls back cleanly (with watchdog timer)
      const ctId = await insertCleanAnonymized(holder, ids.tenant1, ids.account1, ids.user1);
      await holder.query('begin');
      await holder.query('select id from rock.contact where id = $1 for update', [ctId]);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void holder.query('rollback').catch(() => undefined);
      }, 5000);
      try {
        await assert.rejects(
          () => applyMigrations(dbName),
          (err: any) => err?.code === '55P03',
        );
      } finally {
        clearTimeout(timer);
      }
      assert.equal(timedOut, false, 'NOWAIT test timed out waiting for lock release');
      await holder.query('rollback');

      const con = (await runner.query(
        "select count(*)::int as n from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
      )).rows[0].n;
      assert.equal(con, 0, 'NOWAIT abort must leave no constraint');

      // 3. Cross-tenant deal_contact_role row referencing anonymized contact is also detected
      //    AND autocommit direct SQL execution (no outer BEGIN) must NOT add the CHECK constraint on failure.
      const roleId = randomUUID();
      await runner.query(
        `insert into rock.deal_contact_role (id, tenant_id, deal_id, contact_id, role, is_primary, note)
         values ($1, $2, $3, $4, 'evaluator', false, '越境残存')`,
        [roleId, ids.tenant2, ids.deal2, ctId],
      );
      await assert.rejects(
        () => runner.query(MIG055_SQL),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.match(msg, /contacts=0, roles=1/);
          assert.equal(msg.includes('越境残存'), false);
          return true;
        },
      );
      const conAfterAutocommitFail = (await runner.query(
        "select count(*)::int as n from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
      )).rows[0].n;
      assert.equal(conAfterAutocommitFail, 0, 'autocommit direct execution must not add CHECK constraint when guard fails');

      // Clean the cross-tenant row and confirm applyMigrations succeeds even when DB default isolation is repeatable read
      await runner.query('delete from rock.deal_contact_role where id = $1', [roleId]);
      const admin = new pg.Client(ADMIN_URL);
      await admin.connect();
      try {
        await admin.query(`alter database ${dbName} set default_transaction_isolation = 'repeatable read'`);
      } finally {
        await admin.end();
      }
      const migRes = await applyMigrations(dbName);
      assert.deepEqual(migRes.applied, ['055_contact_anonymized_check']);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await runner.query('rollback').catch(() => undefined);
      await holder.end();
      await runner.end();
    }
  });
});
