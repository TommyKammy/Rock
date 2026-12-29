import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { type Db, openDb, runWithTenant } from '../src/index.ts';
import { TENANT, USER } from '../src/seed.ts';
import { setup } from '../src/setup.ts';

const DB = 'rock_mvp_test_rls';
const T2 = '22222222-2222-4222-8222-222222222222';
let owner: Db;
let app: NonNullable<Db['app']>;

before(async () => {
  await setup(DB, true);
  owner = openDb(DB);
  app = owner.app!;
  await owner.write(async (q) => {
    const role = randomUUID(); const user = randomUUID(); const account = randomUUID(); const deal = randomUUID();
    await q('insert into rock.tenant (id, name) values ($1, $2)', [T2, 'RLS検証テナント']);
    await q('insert into rock.sales_role (id, tenant_id, name, is_admin, sort) values ($1, $2, $3, false, 1)', [role, T2, 'RLS検証担当']);
    await q('insert into rock.app_user (id, tenant_id, role_id, name, sort, email) values ($1, $2, $3, $4, 0, $5)', [user, T2, role, '別テナント 太郎', 'rls-t2@rock.example']);
    await q('insert into rock.account (id, tenant_id, name, owner_id) values ($1, $2, $3, $4)', [account, T2, 'RLS検証取引先', user]);
    await q('insert into rock.deal (id, tenant_id, account_id, name, stage, amount, close_date, owner_id) values ($1, $2, $3, $4, $5, 0, current_date, $6)', [deal, T2, account, 'RLS検証商談', 'contact', user]);
  });
});
after(async () => { await owner.close(); });

const appCount = (table: string) => app.read(async (q) => (await q('select count(*)::int as n from rock.' + table)).rows[0].n as number);

test('rock_app is a non-owner, non-superuser role and every tenant-scoped business table has RLS', async () => {
  const role = (await owner.read((q) => q("select rolsuper, rolbypassrls from pg_roles where rolname = 'rock_app'"))).rows[0];
  assert.deepEqual(role, { rolsuper: false, rolbypassrls: false });
  const ownership = (await owner.read((q) => q("select tableowner from pg_tables where schemaname = 'rock' and tablename = 'deal'"))).rows[0];
  assert.notEqual(ownership.tableowner, 'rock_app');
  const missing = (await owner.read((q) => q(`select c.table_name from information_schema.columns c
    join pg_class rel on rel.relname = c.table_name join pg_namespace ns on ns.oid = rel.relnamespace and ns.nspname = c.table_schema
    where c.table_schema = 'rock' and c.column_name = 'tenant_id' and c.table_name not in ('sales_role', 'app_user')
      and not rel.relrowsecurity`))).rows;
  assert.deepEqual(missing, [], 'every tenant_id table except the small login directory must have RLS enabled');
  const noPolicy = (await owner.read((q) => q(`select c.table_name from information_schema.columns c
    where c.table_schema = 'rock' and c.column_name = 'tenant_id' and c.table_name not in ('sales_role', 'app_user')
      and not exists (select 1 from pg_policies p where p.schemaname = 'rock' and p.tablename = c.table_name and p.policyname = 'tenant_isolation')`))).rows;
  assert.deepEqual(noPolicy, []);
});

test('RLS fails closed without tenant context, isolates tenants, and rejects cross-tenant writes', async () => {
  const ownerT1 = (await owner.read((q) => q('select count(*)::int as n from rock.deal where tenant_id = $1', [TENANT]))).rows[0].n;
  const ownerT2 = (await owner.read((q) => q('select count(*)::int as n from rock.deal where tenant_id = $1', [T2]))).rows[0].n;
  assert.ok(ownerT1 > 0 && ownerT2 === 1);
  assert.equal(await appCount('deal'), 0, 'no tenant context: RLS returns no rows');
  assert.equal(await runWithTenant(TENANT, () => appCount('deal')), ownerT1);
  assert.equal(await runWithTenant(T2, () => appCount('deal')), ownerT2);
  assert.equal(await runWithTenant(TENANT, () => appCount('account')) > 0, true);
  assert.equal(await runWithTenant(T2, () => appCount('account')), 1);

  // Cross-tenant INSERT under the first tenant's context is refused by the WITH CHECK policy.
  const t2 = (await owner.read((q) => q('select id, account_id, owner_id from rock.deal where tenant_id = $1 limit 1', [T2]))).rows[0];
  await assert.rejects(
    () => runWithTenant(TENANT, () => app.write((q) => q("insert into rock.deal (tenant_id, account_id, name, stage, amount, close_date, owner_id) values ($1, $2, '越境挿入', 'contact', 0, current_date, $3)", [T2, t2.account_id, t2.owner_id]))),
    (e: any) => e.code === '42501',
  );
  // Cross-tenant UPDATE/DELETE are filtered out by the USING policy and touch zero rows.
  const upd = await runWithTenant(T2, () => app.write((q) => q("update rock.deal set name = '越境更新' where tenant_id = $1", [TENANT])));
  assert.equal(upd.rowCount, 0);
  const del = await runWithTenant(T2, () => app.write((q) => q('delete from rock.deal where tenant_id = $1', [TENANT])));
  assert.equal(del.rowCount, 0);
  assert.equal((await owner.read((q) => q('select count(*)::int as n from rock.deal where tenant_id = $1 and name = $2', [TENANT, '越境更新']))).rows[0].n, 0);
  // Reads of the other tenant under the wrong context see nothing.
  assert.equal(await runWithTenant(T2, () => appCount('deal')) === ownerT1, false);
});

test('migrations 014/015 tables isolate dashboard layouts and AI gateway settings per tenant', async () => {
  await runWithTenant(TENANT, () => app.write(async (q) => {
    await q("insert into rock.ai_gateway_settings (tenant_id, base_url, admin_key_cipher, admin_key_last4, monthly_budget_usd) values ($1, 'https://litellm.example', 'v1.test', 'abcd', 1) on conflict (tenant_id) do update set base_url = excluded.base_url", [TENANT]);
    await q("insert into rock.dashboard_layout (tenant_id, user_id, page, layout) values ($1, $2, 'insights', '[]'::jsonb) on conflict (tenant_id, user_id, page) do update set layout = excluded.layout", [TENANT, USER.director]);
  }));
  assert.equal(await runWithTenant(TENANT, () => appCount('ai_gateway_settings')), 1);
  assert.equal(await runWithTenant(TENANT, () => appCount('dashboard_layout')), 1);
  assert.equal(await runWithTenant(T2, () => appCount('ai_gateway_settings')), 0, 'other tenant cannot read AI gateway settings');
  assert.equal(await runWithTenant(T2, () => appCount('dashboard_layout')), 0, 'other tenant cannot read dashboard layouts');
  await assert.rejects(() => runWithTenant(T2, () => app.write((q) => q("insert into rock.ai_gateway_settings (tenant_id, base_url) values ($1, 'https://cross.example')", [TENANT]))), (e: any) => e.code === '42501');
  await assert.rejects(() => runWithTenant(T2, () => app.write((q) => q("insert into rock.dashboard_layout (tenant_id, user_id, page, layout) values ($1, $2, 'insights', '[]'::jsonb)", [TENANT, USER.director]))), (e: any) => e.code === '42501');
});

test('audit_event is append-only: app role may insert/read but not update/delete/truncate; even the owner trigger rejects mutation', async () => {
  const inserted = await runWithTenant(TENANT, () => app.write((q) => q("insert into rock.audit_event (tenant_id, action, object_type, outcome) values ($1, 'probe.append', 'security', 'success') returning id", [TENANT])));
  const id = inserted.rows[0].id;
  assert.ok(id);
  assert.equal(await runWithTenant(TENANT, () => app.read(async (q) => (await q("select count(*)::int as n from rock.audit_event where action = 'probe.append'")).rows[0].n)), 1);
  assert.equal(await runWithTenant(T2, () => app.read(async (q) => (await q("select count(*)::int as n from rock.audit_event where action = 'probe.append'")).rows[0].n)), 0);

  for (const sql of ["update rock.audit_event set outcome = 'failure' where id = $1", 'delete from rock.audit_event where id = $1']) {
    await assert.rejects(() => runWithTenant(TENANT, () => app.write((q) => q(sql, [id]))), (e: any) => e.code === '42501');
  }
  // The owner also cannot mutate or truncate audit rows (trigger guard).
  await assert.rejects(() => owner.write((q) => q("update rock.audit_event set outcome = 'failure' where id = $1", [id])), /append-only/);
  await assert.rejects(() => owner.write((q) => q('delete from rock.audit_event where id = $1', [id])), /append-only/);
  await assert.rejects(() => owner.write((q) => q('truncate rock.audit_event')), /append-only/);
  assert.equal((await owner.read((q) => q('select count(*)::int as n from rock.audit_event where id = $1', [id]))).rows[0].n, 1);

  // Migration history is owner-only.
  await assert.rejects(() => app.read((q) => q('select * from rock.schema_migration')), (e: any) => e.code === '42501');
});

test('migration 050: ai_worker_context/idempotency RLS, column-level UPDATE, monotonic stage, row-kind CHECK, lineage trigger, and split unique indexes', async () => {
  const deal1 = (await owner.read((q) => q('select id, owner_id from rock.deal where tenant_id = $1 and archived_at is null limit 1', [TENANT]))).rows[0];
  const deal2 = (await owner.read((q) => q('select id, owner_id from rock.deal where tenant_id = $1 limit 1', [T2]))).rows[0];
  const workerId = randomUUID();
  const fp = 'a'.repeat(64);
  const idemHash = 'b'.repeat(64);
  const reqHash = 'c'.repeat(64);

  // Seed ai_worker_control (stage 1) and ai_worker as owner.
  await owner.write(async (q) => {
    await q(
      `insert into rock.ai_worker_control (singleton, tenant_id, stage, expires_at, stopped)
       values (true, $1, '1', '2027-03-31T23:59:59+09:00', false)
       on conflict (singleton) do update set stage = excluded.stage, expires_at = excluded.expires_at, stopped = false`,
      [TENANT],
    );
    await q(
      `insert into rock.ai_worker (id, tenant_id, name, role_name, sponsor_user_id, registered_expires_at, created_by)
       values ($1, $2, 'RLS AI Worker', 'stalled_deal_drafter', $3, '2027-03-31T23:59:59+09:00', $3)`,
      [workerId, TENANT, USER.director],
    );
  });

  // rock_app CANNOT update stage or expires_at on ai_worker_control (column-level GRANT).
  await assert.rejects(
    () => runWithTenant(TENANT, () => app.write((q) => q("update rock.ai_worker_control set stage = '2' where singleton = true"))),
    (e: any) => e.code === '42501',
  );
  await assert.rejects(
    () => runWithTenant(TENANT, () => app.write((q) => q("update rock.ai_worker_control set expires_at = '2027-03-30T00:00:00+09:00' where singleton = true"))),
    (e: any) => e.code === '42501',
  );
  // rock_app CAN still update stop/resume columns.
  await runWithTenant(TENANT, () => app.write((q) => q("update rock.ai_worker_control set stopped = true, stop_kind = 'normal', stop_reason = 'rls test' where singleton = true")));
  await runWithTenant(TENANT, () => app.write((q) => q("update rock.ai_worker_control set stopped = false, stop_kind = null, resume_reason = 'rls resume' where singleton = true")));

  // Monotonic stage trigger (even for owner): skipping 1 -> 3 fails; 1 -> 2 succeeds; 2 -> 1 fails.
  await assert.rejects(
    () => owner.write((q) => q("update rock.ai_worker_control set stage = '3' where singleton = true")),
    /one step forward/,
  );
  await owner.write((q) => q("update rock.ai_worker_control set stage = '2' where singleton = true"));
  await assert.rejects(
    () => owner.write((q) => q("update rock.ai_worker_control set stage = '1' where singleton = true")),
    /one step forward/,
  );

  // Proposal 3-row-kind CHECK & split unique indexes.
  const ctxId = randomUUID();
  const baseEv = { contextId: ctxId, readAt: '2026-12-29T00:00:00.000Z', fingerprint: fp, returnedRefs: [], citedRefs: [] };
  const ruleGen = { ruleSet: 'v3', ruleVersion: 3, inputKinds: ['manual'], ruleIds: ['next_step_line_v3'] };
  const agentGen = { source: 'agent', schemaVersion: 1, roleName: 'stalled_deal_drafter' };

  // Invalid shape: rule with null created_by rejected; agent root with non-null created_by rejected.
  await assert.rejects(
    () => owner.write((q) => q(
      `insert into rock.ai_change_proposal (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, status, expires_at, created_by)
       values ($1,'deal',$2,'deal.update',1,'{}'::jsonb,'{"next_step":"x"}'::jsonb,'{}'::jsonb,'{next_step}'::text[],$3::jsonb,'rule','open',clock_timestamp() + interval '7 days',null)`,
      [TENANT, deal1.id, JSON.stringify(ruleGen)],
    )),
    (e: any) => e.code === '23514',
  );
  await assert.rejects(
    () => owner.write((q) => q(
      `insert into rock.ai_change_proposal (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, ai_worker_id, status, expires_at, created_by)
       values ($1,'deal',$2,'deal.update',1,'{}'::jsonb,'{"next_step":"x"}'::jsonb,$3::jsonb,'{next_step}'::text[],$4::jsonb,'agent',$5,'open',clock_timestamp() + interval '7 days',$6)`,
      [TENANT, deal1.id, JSON.stringify(baseEv), JSON.stringify(agentGen), workerId, USER.director],
    )),
    (e: any) => e.code === '23514',
  );

  // Valid agent root + human-revised child + concurrent open rule proposal by the SAME user all coexist.
  const expIso = new Date(Date.now() + 7 * 86400_000).toISOString();
  const agentRootId = (await owner.write((q) => q(
    `insert into rock.ai_change_proposal (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, ai_worker_id, status, expires_at, created_by)
     values ($1,'deal',$2,'deal.update',1,'{"next_step":"old"}'::jsonb,'{"next_step":"ai"}'::jsonb,$3::jsonb,'{next_step}'::text[],$4::jsonb,'agent',$5,'open',$6::timestamptz,null)
     returning id`,
    [TENANT, deal1.id, JSON.stringify(baseEv), JSON.stringify(agentGen), workerId, expIso],
  ))).rows[0].id as string;

  // Lineage guard rejects mismatched base_version on derived agent proposal.
  await assert.rejects(
    () => owner.write((q) => q(
      `insert into rock.ai_change_proposal (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, ai_worker_id, derived_from_id, human_edited_fields, status, expires_at, created_by)
       values ($1,'deal',$2,'deal.update',99,'{"next_step":"old"}'::jsonb,'{"next_step":"human"}'::jsonb,$3::jsonb,'{next_step}'::text[],$4::jsonb,'agent',$5,$6,'{next_step}'::text[],'open',$7::timestamptz,$8)`,
      [TENANT, deal1.id, JSON.stringify(baseEv), JSON.stringify(agentGen), workerId, agentRootId, expIso, USER.director],
    )),
    /must match parent/,
  );

  // Lineage guard rejects tampered fingerprint on derived agent proposal.
  await assert.rejects(
    () => owner.write((q) => q(
      `insert into rock.ai_change_proposal (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, ai_worker_id, derived_from_id, human_edited_fields, status, expires_at, created_by)
       values ($1,'deal',$2,'deal.update',1,'{"next_step":"old"}'::jsonb,'{"next_step":"human"}'::jsonb,$3::jsonb,'{next_step}'::text[],$4::jsonb,'agent',$5,$6,'{next_step}'::text[],'open',$7::timestamptz,$8)`,
      [TENANT, deal1.id, JSON.stringify({ ...baseEv, fingerprint: 'f'.repeat(64) }), JSON.stringify(agentGen), workerId, agentRootId, expIso, USER.director],
    )),
    /parent evidence metadata/,
  );

  // Supersede agent root -> insert valid human-revised agent row -> insert open rule row by same USER.director.
  await owner.write((q) => q(
    `update rock.ai_change_proposal set status = 'superseded', decided_at = clock_timestamp(), retention_until = clock_timestamp() + interval '30 days' where id = $1`,
    [agentRootId],
  ));
  await owner.write((q) => q(
    `insert into rock.ai_change_proposal (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, ai_worker_id, derived_from_id, human_edited_fields, status, expires_at, created_by)
     values ($1,'deal',$2,'deal.update',1,'{"next_step":"old"}'::jsonb,'{"next_step":"human"}'::jsonb,$3::jsonb,'{next_step}'::text[],$4::jsonb,'agent',$5,$6,'{next_step}'::text[],'open',$7::timestamptz,$8)`,
    [TENANT, deal1.id, JSON.stringify(baseEv), JSON.stringify(agentGen), workerId, agentRootId, expIso, USER.director],
  ));
  await owner.write((q) => q(
    `insert into rock.ai_change_proposal (tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, status, expires_at, created_by)
     values ($1,'deal',$2,'deal.update',1,'{"next_step":"old"}'::jsonb,'{"next_step":"rule"}'::jsonb,'{}'::jsonb,'{next_step}'::text[],$3::jsonb,'rule','open',$4::timestamptz,$5)`,
    [TENANT, deal1.id, JSON.stringify(ruleGen), expIso, USER.director],
  ));

  // ai_worker_context & ai_worker_idempotency RLS + WITH CHECK isolation.
  await runWithTenant(TENANT, () => app.write(async (q) => {
    await q(
      `insert into rock.ai_worker_context (id, tenant_id, ai_worker_id, deal_id, deal_owner_id, deal_version, read_at, expires_at, fingerprint)
       values ($1,$2,$3,$4,$5,1,clock_timestamp(),clock_timestamp() + interval '24 hours',$6)`,
      [ctxId, TENANT, workerId, deal1.id, deal1.owner_id, fp],
    );
    await q(
      `insert into rock.ai_worker_idempotency (tenant_id, ai_worker_id, operation, idempotency_key_hash, request_hash, proposal_id, deal_id, response_status, initial_proposal_status)
       values ($1,$2,'draft.submit',$3,$4,$5,$6,201,'open')`,
      [TENANT, workerId, idemHash, reqHash, agentRootId, deal1.id],
    );
  }));
  assert.equal(await runWithTenant(TENANT, () => appCount('ai_worker_context')), 1);
  assert.equal(await runWithTenant(T2, () => appCount('ai_worker_context')), 0);
  assert.equal(await runWithTenant(TENANT, () => appCount('ai_worker_idempotency')), 1);
  assert.equal(await runWithTenant(T2, () => appCount('ai_worker_idempotency')), 0);
  await assert.rejects(
    () => runWithTenant(T2, () => app.write((q) => q(
      `insert into rock.ai_worker_context (tenant_id, ai_worker_id, deal_id, deal_owner_id, deal_version, read_at, expires_at, fingerprint)
       values ($1,$2,$3,$4,1,clock_timestamp(),clock_timestamp() + interval '24 hours',$5)`,
      [TENANT, workerId, deal1.id, deal1.owner_id, fp],
    ))),
    (e: any) => e.code === '42501',
  );
  // Cross-tenant composite FK rejected even for owner.
  await assert.rejects(
    () => owner.write((q) => q(
      `insert into rock.ai_worker_context (tenant_id, ai_worker_id, deal_id, deal_owner_id, deal_version, read_at, expires_at, fingerprint)
       values ($1,$2,$3,$4,1,clock_timestamp(),clock_timestamp() + interval '24 hours',$5)`,
      [TENANT, workerId, deal2.id, deal1.owner_id, fp],
    )),
    (e: any) => e.code === '23503',
  );
});
