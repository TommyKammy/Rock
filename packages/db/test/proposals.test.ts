import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { type Db, openDb, runWithTenant } from '../src/index.ts';
import { TENANT, USER } from '../src/seed.ts';
import { setup } from '../src/setup.ts';

const DB = 'rock_mvp_test_proposals_db';
const T2 = '33333333-3333-4333-8333-333333333333';
let db: Db; let dealId: string; let dealVersion: number; let t2DealId: string; let t2UserId: string;

async function clearOpen(): Promise<void> {
  await db.write((q) => q("update rock.ai_change_proposal set status='rejected', decision_reason_code='HUMAN_REJECTED', decided_at=now(), retention_until=now()+interval '30 days' where status='open'"));
}

async function insertProposal(over: Record<string, unknown> = {}): Promise<string> {
  const id = String(over.id ?? randomUUID());
  const v = {
    id, tenant_id: TENANT, target_id: dealId, effect_kind: 'deal.update', base_version: dealVersion,
    base_values: { next_step: '旧' }, proposed_values: { next_step: '新' }, evidence: { inputSha256: 'a'.repeat(64), inputChars: 10, sourceDealVersion: dealVersion },
    field_names: ['next_step'], generator: { ruleSet: 'proposal-rules', ruleVersion: 1, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_line_v1'] },
    origin_kind: 'rule', derived_from_id: null, human_edited_fields: [], status: 'open', decision_reason_code: null,
    expires_at: new Date(Date.now() + 7 * 86400000).toISOString(), payload_purged_at: null, retention_until: null, created_by: USER.aoki,
    ...over,
  };
  await db.write((q) => q(
    `insert into rock.ai_change_proposal
      (id, tenant_id, target_type, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, derived_from_id, human_edited_fields, status, decision_reason_code, expires_at, payload_purged_at, retention_until, created_by)
     values ($1,$2,'deal',$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,$9::text[],$10::jsonb,$11,$12,$13::text[],$14,$15,$16,$17,$18,$19)`,
    [v.id, v.tenant_id, v.target_id, v.effect_kind, v.base_version, v.base_values === null ? null : JSON.stringify(v.base_values), v.proposed_values === null ? null : JSON.stringify(v.proposed_values), v.evidence === null ? null : JSON.stringify(v.evidence), v.field_names, JSON.stringify(v.generator), v.origin_kind, v.derived_from_id, v.human_edited_fields, v.status, v.decision_reason_code, v.expires_at, v.payload_purged_at, v.retention_until, v.created_by],
  ));
  return id;
}

before(async () => {
  await setup(DB, true); db = openDb(DB);
  const d = (await db.read((q) => q('select id, version from rock.deal where tenant_id=$1 and owner_id=$2 and archived_at is null order by id limit 1', [TENANT, USER.aoki]))).rows[0];
  dealId = d.id; dealVersion = Number(d.version);
  t2UserId = randomUUID(); const role = randomUUID(); const account = randomUUID(); t2DealId = randomUUID();
  await db.write(async (q) => {
    await q('insert into rock.tenant (id, name) values ($1, $2)', [T2, '提案RLS検証テナント']);
    await q('insert into rock.sales_role (id, tenant_id, name, is_admin, sort) values ($1,$2,$3,false,1)', [role, T2, 'RLS検証担当']);
    await q('insert into rock.app_user (id, tenant_id, role_id, name, sort, email) values ($1,$2,$3,$4,0,$5)', [t2UserId, T2, role, '別テナント 花子', 'proposal-rls@rock.example']);
    await q('insert into rock.account (id, tenant_id, name, owner_id) values ($1,$2,$3,$4)', [account, T2, 'RLS検証取引先', t2UserId]);
    await q('insert into rock.deal (id, tenant_id, account_id, name, stage, amount, close_date, owner_id) values ($1,$2,$3,$4,$5,0,current_date,$6)', [t2DealId, T2, account, 'RLS検証商談', 'contact', t2UserId]);
  });
});
after(async () => { await db.close(); });

test('019 grants: rock_app cannot delete proposals, update/delete/truncate apply records, or delete control rows', async () => {
  const privileges = async (table: string) => (await db.read((q) => q(
    `select has_table_privilege('rock_app', $1, 'SELECT') as sel, has_table_privilege('rock_app', $1, 'INSERT') as ins, has_table_privilege('rock_app', $1, 'UPDATE') as upd, has_table_privilege('rock_app', $1, 'DELETE') as del, has_table_privilege('rock_app', $1, 'TRUNCATE') as trunc`,
    ['rock.' + table],
  ))).rows[0];
  assert.deepEqual(await privileges('ai_change_proposal'), { sel: true, ins: true, upd: true, del: false, trunc: false });
  assert.deepEqual(await privileges('ai_proposal_apply'), { sel: true, ins: true, upd: false, del: false, trunc: false });
  assert.deepEqual(await privileges('ai_proposal_control'), { sel: true, ins: true, upd: true, del: false, trunc: false });
  for (const t of ['ai_change_proposal', 'ai_proposal_apply', 'ai_proposal_control']) {
    const r = (await db.read((q) => q("select relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='rock' and c.relname=$1", [t]))).rows[0];
    assert.equal(r.relrowsecurity, true, t + ' has RLS enabled');
    const p = (await db.read((q) => q("select count(*)::int as n from pg_policies where schemaname='rock' and tablename=$1 and policyname='tenant_isolation'", [t]))).rows[0];
    assert.equal(p.n, 1, t + ' has explicit tenant_isolation policy');
  }
});

test('019 proposal constraints: one open per creator/target/kind, check rules and partial purge columns', async () => {
  const first = await insertProposal();
  await assert.rejects(() => insertProposal(), (e: any) => e.code === '23505', 'second open proposal for same creator/target/kind is rejected');
  await insertProposal({ effect_kind: 'task.create', field_names: ['title'], base_values: {}, proposed_values: { title: 'タスク' } });
  // Another user may hold an open proposal for the same target and effect kind.
  await insertProposal({ created_by: USER.koyanagi });
  // Once the first is terminal, a new open proposal can be created.
  await db.write((q) => q("update rock.ai_change_proposal set status='rejected', decision_reason_code='HUMAN_REJECTED', decided_at=now(), retention_until=now()+interval '30 days' where id=$1", [first]));
  await insertProposal();
  // CHECK integrity.
  await assert.rejects(() => insertProposal({ field_names: [] }), (e: any) => e.code === '23514');
  await assert.rejects(() => insertProposal({ origin_kind: 'llm' }), (e: any) => e.code === '23514');
  await assert.rejects(() => insertProposal({ base_values: null }), (e: any) => e.code === '23514', 'unpurged proposal requires payload columns');
  await assert.rejects(() => insertProposal({ status: 'rejected' }), (e: any) => e.code === '23514', 'rejected requires decision_reason_code and retention_until');
  await assert.rejects(() => insertProposal({ status: 'rejected', decision_reason_code: 'HUMAN_REJECTED' }), (e: any) => e.code === '23514', 'terminal state requires retention_until');
  await assert.rejects(() => insertProposal({ status: 'open', decision_reason_code: 'HUMAN_REJECTED' }), (e: any) => e.code === '23514');
  await assert.rejects(() => insertProposal({ human_edited_fields: ['due_date'] }), (e: any) => e.code === '23514', 'edited fields must be a subset of field_names');
  await assert.rejects(() => insertProposal({ status: 'rejected', decision_reason_code: 'BOGUS', retention_until: new Date() }), (e: any) => e.code === '23514');
  const purged = await insertProposal({ status: 'rejected', decision_reason_code: 'HUMAN_REJECTED', retention_until: new Date(Date.now() - 1000), payload_purged_at: new Date(), base_values: null, proposed_values: null, evidence: null });
  assert.ok(purged);
  const applyId = randomUUID();
  await db.write((q) => q("insert into rock.ai_proposal_apply (tenant_id, proposal_id, applied_by, base_version, result, idempotency_key) values ($1,$2,$3,$4,'{}'::jsonb,'idem-1')", [TENANT, purged, USER.aoki, dealVersion]));
  await assert.rejects(() => db.write((q) => q("insert into rock.ai_proposal_apply (tenant_id, proposal_id, applied_by, base_version, result, idempotency_key) values ($1,$2,$3,$4,'{}'::jsonb,'idem-2')", [TENANT, purged, USER.aoki, dealVersion])), (e: any) => e.code === '23505', 'one apply row per proposal');
  await assert.rejects(() => db.write((q) => q("insert into rock.ai_proposal_apply (tenant_id, proposal_id, applied_by, base_version, result, idempotency_key) values ($1,$2,$3,$4,'{}'::jsonb,'idem-1')", [TENANT, first, USER.aoki, dealVersion])), (e: any) => e.code === '23505', 'idempotency key is unique per tenant');
});

test('019 triggers: proposals are immutable except state/purge transitions; apply rows are append-only even for owner', async () => {
  await clearOpen();
  const id = await insertProposal({ proposed_values: { next_step: '変更前' } });
  for (const sql of [
    ['update rock.ai_change_proposal set proposed_values = $2::jsonb where id=$1', JSON.stringify({ next_step: '改ざん' })],
    ['update rock.ai_change_proposal set generator = $2::jsonb where id=$1', JSON.stringify({ evil: true })],
    ['update rock.ai_change_proposal set expires_at = now() + interval \'99 days\' where id=$1', undefined],
    ['update rock.ai_change_proposal set field_names = array[\'next_step\',\'title\'] where id=$1', undefined],
    ['update rock.ai_change_proposal set target_id = $2 where id=$1', t2DealId],
  ] as const) {
    await assert.rejects(() => db.write((q) => sql[1] === undefined ? q(sql[0], [id]) : q(sql[0], [id, sql[1]])), /immutable|immutable columns|payload is immutable/, String(sql[0]));
  }
  await assert.rejects(() => db.write((q) => q('delete from rock.ai_change_proposal where id=$1', [id])), /immutable/);
  await assert.rejects(() => db.write((q) => q('truncate rock.ai_change_proposal')), /immutable|cannot truncate/);
  // Valid human rejection and payload purge.
  await db.write((q) => q("update rock.ai_change_proposal set status='rejected', decision_reason_code='HUMAN_REJECTED', decided_by=$2, decided_at=now(), retention_until=now()+interval '30 days', updated_at=now() where id=$1", [id, USER.aoki]));
  // A rejected proposal cannot transition again or be edited except purging.
  await assert.rejects(() => db.write((q) => q("update rock.ai_change_proposal set status='open', decision_reason_code=null, retention_until=null where id=$1", [id])), /invalid state transition/);
  await assert.rejects(() => db.write((q) => q("update rock.ai_change_proposal set base_values=null, proposed_values=null, evidence=null where id=$1", [id])), /payload is immutable|payload_purged_at/);
  await assert.rejects(() => db.write((q) => q("update rock.ai_change_proposal set payload_purged_at=now() where id=$1", [id])), /payload is immutable|payload_purged_at requires/);
  await db.write((q) => q("update rock.ai_change_proposal set base_values=null, proposed_values=null, evidence=null, payload_purged_at=now(), updated_at=now() where id=$1", [id]));
  const row = (await db.read((q) => q('select base_values, proposed_values, evidence, payload_purged_at from rock.ai_change_proposal where id=$1', [id]))).rows[0];
  assert.deepEqual([row.base_values, row.proposed_values, row.evidence], [null, null, null]); assert.ok(row.payload_purged_at);
  await assert.rejects(() => db.write((q) => q("update rock.ai_change_proposal set proposed_values='{\"next_step\":\"復活\"}'::jsonb where id=$1", [id])), /immutable/);
  // Append-only apply ledger, even for the owner.
  const proposal2 = await insertProposal(); const applyProposal = randomUUID();
  await db.write((q) => q("update rock.ai_change_proposal set status='applied', retention_until=now()+interval '90 days', applied_at=now(), applied_by=$2, updated_at=now() where id=$1", [proposal2, USER.aoki]));
  await db.write((q) => q("insert into rock.ai_proposal_apply (tenant_id, proposal_id, applied_by, base_version, result, idempotency_key) values ($1,$2,$3,$4,'{}'::jsonb,$5)", [TENANT, proposal2, USER.aoki, dealVersion, 'idem-apply-1']));
  await assert.rejects(() => db.write((q) => q("update rock.ai_proposal_apply set result='{}'::jsonb where proposal_id=$1", [proposal2])), /append-only/);
  await assert.rejects(() => db.write((q) => q('delete from rock.ai_proposal_apply where proposal_id=$1', [proposal2])), /append-only/);
  await assert.rejects(() => db.write((q) => q('truncate rock.ai_proposal_apply')), /append-only|cannot truncate/);
  assert.ok(applyProposal);
});

test('019 RLS isolates proposals, applies and controls by tenant and fails closed without context', async () => {
  await clearOpen();
  // Use direct inserts with tenant context via owner? RLS applies to rock_app only; insert fixtures as owner for both tenants.
  const p1 = await insertProposal();
  const t2Id = randomUUID();
  await db.write((q) => q("insert into rock.ai_change_proposal (id, tenant_id, target_id, effect_kind, base_version, base_values, proposed_values, evidence, field_names, generator, created_by, expires_at) values ($1,$2,$3,'deal.update',1,'{}'::jsonb,'{\"next_step\":\"t2\"}'::jsonb,'{}'::jsonb,array['next_step'],'{}'::jsonb,$4, now()+interval '7 days')", [t2Id, T2, t2DealId, t2UserId]));
  await db.write((q) => q("insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1,true,$2)", [TENANT, USER.aoki]));
  await db.write((q) => q("insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1,false,$2)", [T2, t2UserId]));
  const count = (table: string) => db.app!.read(async (q) => (await q('select count(*)::int as n from rock.' + table)).rows[0].n as number);
  for (const table of ['ai_change_proposal', 'ai_proposal_control', 'ai_proposal_apply']) {
    assert.equal(await count(table), 0, table + ' no tenant context returns 0 rows');
    assert.ok(await runWithTenant(TENANT, () => count(table)) > 0, table + ' tenant rows visible under tenant context');
  }
  assert.equal(await runWithTenant(T2, () => count('ai_change_proposal')), 1);
  const t1Count = await runWithTenant(TENANT, () => count('ai_change_proposal'));
  assert.ok(t1Count >= 1);
  const t1Control = await runWithTenant(TENANT, () => db.app!.read(async (q) => (await q('select enabled from rock.ai_proposal_control')).rows));
  assert.deepEqual(t1Control.map((r: any) => r.enabled), [true]);
  assert.equal(await runWithTenant(T2, () => count('ai_proposal_control')), 1);
  // Cross-tenant writes fail WITH CHECK.
  const crossUpdate = await runWithTenant(T2, () => db.app!.write((q) => q("update rock.ai_change_proposal set updated_at=now() where id=$1", [p1])));
  assert.equal(crossUpdate.rowCount, 0, 'RLS hides another tenant proposal from UPDATE');
  await assert.rejects(() => runWithTenant(T2, () => db.app!.write((q) => q("insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1,true,$2)", [TENANT, t2UserId]))), (e: any) => e.code === '42501');
  // App-role privilege enforcement on append-only apply ledger is tested at DB grant level; triggers also protect owner.
  await assert.rejects(() => runWithTenant(TENANT, () => db.app!.write((q) => q('delete from rock.ai_change_proposal where id=$1', [p1]))), (e: any) => e.code === '42501');
});

test('020 guards: terminal columns immutable, applied requires actor/time, incident ledger append-only and control cannot downgrade', async () => {
  const privileges = async (table: string) => (await db.read((q) => q(
    "select has_table_privilege('rock_app', $1, 'SELECT') as sel, has_table_privilege('rock_app', $1, 'INSERT') as ins, has_table_privilege('rock_app', $1, 'UPDATE') as upd, has_table_privilege('rock_app', $1, 'DELETE') as del, has_table_privilege('rock_app', $1, 'TRUNCATE') as trunc",
    ['rock.' + table],
  ))).rows[0];
  assert.deepEqual(await privileges('ai_proposal_incident_ref'), { sel: true, ins: true, upd: false, del: false, trunc: false });
  const rls = (await db.read((q) => q("select relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='rock' and c.relname='ai_proposal_incident_ref'"))).rows[0];
  assert.equal(rls.relrowsecurity, true);
  const pol = (await db.read((q) => q("select count(*)::int as n from pg_policies where schemaname='rock' and tablename='ai_proposal_incident_ref' and policyname='tenant_isolation'"))).rows[0];
  assert.equal(pol.n, 1);

  await clearOpen();
  const id = await insertProposal();
  await db.write((q) => q("update rock.ai_change_proposal set status='rejected', decision_reason_code='HUMAN_REJECTED', decided_by=$2, decided_at=now(), retention_until=now()+interval '30 days', updated_at=now() where id=$1", [id, USER.aoki]));
  for (const [sql, params] of [
    ["update rock.ai_change_proposal set decision_reason_code='REGENERATED' where id=$1", [id]],
    ["update rock.ai_change_proposal set retention_until=now()+interval '99 days' where id=$1", [id]],
    ["update rock.ai_change_proposal set decided_by=$2 where id=$1", [id, USER.director ?? USER.aoki]],
    ["update rock.ai_change_proposal set decided_at=now()-interval '1 day' where id=$1", [id]],
    ["update rock.ai_change_proposal set updated_at=now()+interval '1 day' where id=$1", [id]],
  ] as const) {
    await assert.rejects(() => db.write((q) => q(sql, [...params])), /terminal decision|updated_at cannot/, sql);
  }
  const openForApply = await insertProposal();
  await assert.rejects(() => db.write((q) => q("update rock.ai_change_proposal set status='applied', retention_until=now()+interval '90 days', applied_at=now() where id=$1", [openForApply])), /requires applied_at and applied_by/);
  await assert.rejects(() => db.write((q) => q("update rock.ai_change_proposal set status='applied', retention_until=now()+interval '90 days', applied_by=$2 where id=$1", [openForApply, USER.aoki])), /requires applied_at and applied_by/);
  await assert.rejects(() => db.write((q) => q("update rock.ai_change_proposal set applied_by=$2 where id=$1", [openForApply, USER.aoki])), /only allowed when applied/);
  await db.write((q) => q("update rock.ai_change_proposal set status='applied', retention_until=now()+interval '90 days', applied_at=now(), applied_by=$2, updated_at=now() where id=$1", [openForApply, USER.aoki]));
  await assert.rejects(() => db.write((q) => q("update rock.ai_change_proposal set applied_by=$2 where id=$1", [openForApply, USER.director ?? USER.aoki])), /terminal decision/);

  // Control fixture: reset to enabled then move to incident stop.
  await db.write((q) => q("insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1,true,$2) on conflict (tenant_id) do update set enabled=true, updated_by=excluded.updated_by, stop_kind=null, stopped_at=null, stopped_by=null, incident_ref=null", [TENANT, USER.aoki]));
  await db.write((q) => q("update rock.ai_proposal_control set enabled=false, stop_kind='incident', stopped_by=$2, stopped_at=now(), reason_code='DB_INCIDENT_TEST' where tenant_id=$1", [TENANT, USER.director]));
  await assert.rejects(() => db.write((q) => q("update rock.ai_proposal_control set stop_kind='normal' where tenant_id=$1", [TENANT])), /downgraded/);
  await assert.rejects(() => db.write((q) => q("update rock.ai_proposal_control set stop_kind=null, enabled=true, incident_ref=null where tenant_id=$1", [TENANT])), /recorded PO approval reference/);
  await assert.rejects(() => db.write((q) => q("update rock.ai_proposal_control set stop_kind=null, enabled=true, incident_ref='PO-INC-20261225-99' where tenant_id=$1", [TENANT])), /foreign key|approval reference/);
  await assert.rejects(() => db.write((q) => q("insert into rock.ai_proposal_incident_ref (tenant_id, incident_ref, used_by) values ($1,'PO-INC-20261225-00',$2)", [TENANT, USER.director])), (e: any) => e.code === '23514');
  const ref = 'PO-INC-20261225-01';
  await db.write((q) => q("insert into rock.ai_proposal_incident_ref (tenant_id, incident_ref, used_by) values ($1,$2,$3)", [TENANT, ref, USER.director]));
  await assert.rejects(() => db.write((q) => q("insert into rock.ai_proposal_incident_ref (tenant_id, incident_ref, used_by) values ($1,$2,$3)", [TENANT, ref, USER.aoki])), (e: any) => e.code === '23505');
  await assert.rejects(() => db.write((q) => q("update rock.ai_proposal_incident_ref set used_by=$3 where tenant_id=$1 and incident_ref=$2", [TENANT, ref, USER.aoki])), /append-only/);
  await assert.rejects(() => db.write((q) => q("delete from rock.ai_proposal_incident_ref where tenant_id=$1 and incident_ref=$2", [TENANT, ref])), /append-only/);
  await assert.rejects(() => db.write((q) => q("truncate rock.ai_proposal_incident_ref")), /append-only|cannot truncate/);
  await db.write((q) => q("update rock.ai_proposal_control set enabled=true, stop_kind=null, incident_ref=$2, reason_code='DB_INCIDENT_RESUMED' where tenant_id=$1", [TENANT, ref]));
  const c = (await db.read((q) => q('select enabled, stop_kind, incident_ref from rock.ai_proposal_control where tenant_id=$1', [TENANT]))).rows[0];
  assert.deepEqual(c, { enabled: true, stop_kind: null, incident_ref: ref });
  // RLS on the new ledger: no context returns 0; other tenant cannot see or insert this tenant's reference.
  assert.equal((await db.app!.read(async (q) => (await q('select count(*)::int as n from rock.ai_proposal_incident_ref')).rows[0].n)), 0);
  assert.equal(await runWithTenant(TENANT, async () => (await db.app!.read(async (q) => (await q('select count(*)::int as n from rock.ai_proposal_incident_ref')).rows[0].n))), 1);
  assert.equal(await runWithTenant(T2, async () => (await db.app!.read(async (q) => (await q('select count(*)::int as n from rock.ai_proposal_incident_ref')).rows[0].n))), 0);
  await assert.rejects(() => runWithTenant(T2, () => db.app!.write((q) => q("insert into rock.ai_proposal_incident_ref (tenant_id, incident_ref, used_by) values ($1,'PO-INC-20261225-02',$2)", [TENANT, t2UserId]))), (e: any) => e.code === '42501');
});

test('021 M3: applied/applied_at/applied_by correspondence is enforced by CHECK on INSERT as well as UPDATE, including rock_app inserts', async () => {
  await clearOpen();
  const sql = "insert into rock.ai_change_proposal (id,tenant_id,target_type,target_id,effect_kind,base_version,base_values,proposed_values,evidence,field_names,generator,origin_kind,human_edited_fields,status,expires_at,created_by,retention_until,applied_at,applied_by) values ($1,$2,'deal',$3,'deal.update',$4,$5::jsonb,$6::jsonb,$7::jsonb,ARRAY['next_step'],$8::jsonb,'rule','{}'::text[],$9,now()+interval '7 days',$10,$11,$12,$13)";
  const baseValues = JSON.stringify({ next_step: '旧' }); const proposedValues = JSON.stringify({ next_step: '新' });
  const evidence = JSON.stringify({ inputSha256: 'a'.repeat(64), inputChars: 10 }); const generator = JSON.stringify({ ruleSet: 'proposal-rules', ruleVersion: 3, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: ['next_step_line_v3'] });
  const args = (id: string, status: string, retention: string | null, appliedAt: string | null, appliedBy: string | null, tenant = TENANT, target = dealId, base = dealVersion, creator = USER.aoki) =>
    [id, tenant, target, base, baseValues, proposedValues, evidence, generator, status, creator, retention, appliedAt, appliedBy];
  const retention = new Date(Date.now() + 90 * 86400000).toISOString();
  await assert.rejects(() => db.write((q) => q(sql, args(randomUUID(), 'applied', retention, null, null))), (e: any) => e.code === '23514');
  await assert.rejects(() => runWithTenant(TENANT, () => db.app!.write((q) => q(sql, args(randomUUID(), 'applied', retention, null, null)))), (e: any) => e.code === '23514', 'rock_app cannot insert an applied proposal without actor/time');
  await assert.rejects(() => db.write((q) => q(sql, args(randomUUID(), 'applied', retention, new Date().toISOString(), null))), (e: any) => e.code === '23514');
  await assert.rejects(() => db.write((q) => q(sql, args(randomUUID(), 'open', null, null, USER.aoki))), (e: any) => e.code === '23514', 'non-applied proposals cannot carry applied_by');
  await assert.rejects(() => db.write((q) => q(sql, args(randomUUID(), 'open', null, new Date().toISOString(), null))), (e: any) => e.code === '23514', 'non-applied proposals cannot carry applied_at');
  const okId = randomUUID();
  await runWithTenant(TENANT, () => db.app!.write((q) => q(sql, args(okId, 'applied', retention, new Date().toISOString(), USER.aoki))));
  assert.equal((await db.read((q) => q('select status, applied_by from rock.ai_change_proposal where id=$1', [okId]))).rows[0].status, 'applied');
});
