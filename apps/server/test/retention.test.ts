import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_retention';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];
async function idOf(sql: string, params: unknown[] = []) { return ((await db.write((q) => q(sql, params))).rows[0]).id as string; }

test('retention API is admin-only, validated, and preview/run require explicit confirmation', async () => {
  assert.equal((await call(null, 'GET', '/retention')).status, 401);
  for (const [method, path, body] of [['GET', '/retention', undefined], ['PUT', '/retention', { policy: { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730 } }], ['POST', '/retention/run', { confirm: true }]] as const) {
    assert.equal((await call(USER.east, method, path, body)).status, 403, method + ' ' + path);
  }
  for (const action of ['retention.view', 'retention.update', 'retention.run']) assert.ok((await one("select count(*)::int as n from rock.audit_event where action=$1 and outcome='denied'", [action]))!.n >= 1, action);
  const initial = await get(USER.director, '/retention');
  assert.deepEqual(initial.policy, { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 180 });
  assert.equal(initial.updatedAt, null);
  assert.deepEqual(Object.keys(initial.preview).sort(), ['contacts', 'contactsWithDeals', 'deals', 'leads', 'syncedActivities']);
  const badPolicies = [
    { leadArchiveDays: 365, contactAnonymizeDays: 1095 }, { leadArchiveDays: 29, contactAnonymizeDays: 1095, dealArchiveDays: 730 },
    { leadArchiveDays: 365, contactAnonymizeDays: 179, dealArchiveDays: 730 }, { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 89 },
    { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 6 },
    { leadArchiveDays: 3651, contactAnonymizeDays: 1095, dealArchiveDays: 730 }, { leadArchiveDays: 1.5, contactAnonymizeDays: 1095, dealArchiveDays: 730 },
    { leadArchiveDays: '365', contactAnonymizeDays: 1095, dealArchiveDays: 730 }, { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, extra: 1 },
  ];
  for (const p of badPolicies) assert.equal((await call(USER.director, 'PUT', '/retention', { policy: p })).status, 422, JSON.stringify(p));
  assert.equal((await call(USER.director, 'PUT', '/retention', {})).status, 422);
  for (const b of [{}, { confirm: false }, { confirm: 'true' }, { confirm: true, kinds: [] }, { confirm: true, kinds: ['unknown'] }, { confirm: true, kinds: ['leads', 'leads'] }, { confirm: true, extra: true }]) {
    assert.equal((await call(USER.director, 'POST', '/retention/run', b)).status, 422, JSON.stringify(b));
  }
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action='retention.run' and outcome='success'"))!.n, 0);
});

test('preview is read-only; run soft-archives old leads/deals and anonymizes eligible contacts only; second run is a no-op', async () => {
  const account = await one('select id from rock.account where tenant_id=$1 and archived_at is null limit 1', [TENANT]);
  const oldLead = await idOf("insert into rock.lead (tenant_id, company_name, contact_name, email, phone, owner_id, status, touched_at, updated_at, created_at) values ($1,'保持期限超過リード','旧担当','old-lead@example.test','03-0000','$2',$3,now()-interval '500 days',now()-interval '500 days',now()-interval '500 days') returning id".replace("'$2'", '$2'), [TENANT, USER.aoki, 'unqualified']);
  const recentLead = await idOf("insert into rock.lead (tenant_id, company_name, contact_name, owner_id, status, touched_at, updated_at, created_at) values ($1,'保持期限内リード','新担当',$2,'new',now()-interval '10 days',now()-interval '10 days',now()-interval '10 days') returning id", [TENANT, USER.aoki]);
  const convertedLead = await idOf("insert into rock.lead (tenant_id, company_name, contact_name, owner_id, status, converted_at, touched_at, updated_at, created_at) values ($1,'変換済み旧リード','担当',$2,'qualified',now()-interval '500 days',now()-interval '500 days',now()-interval '500 days',now()-interval '500 days') returning id", [TENANT, USER.aoki]);
  const oldDeal = await idOf("insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, stage_since, created_at, updated_at) values ($1,$2,$3,'保持期限超過商談','won',1000000,'2024-01-01',now()-interval '800 days',now()-interval '800 days',now()-interval '800 days') returning id", [TENANT, account.id, USER.aoki]);
  const recentWon = await idOf("insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, stage_since, created_at, updated_at) values ($1,$2,$3,'最近の受注商談','won',1000000,'2026-12-01',now()-interval '10 days',now()-interval '10 days',now()-interval '10 days') returning id", [TENANT, account.id, USER.aoki]);
  const oldContact = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, title, department, email, phone, mobile, custom, updated_at, created_at) values ($1,$2,$3,'保持期限超過担当者','課長','営業', 'old-contact@example.test','03-1111','090-1111','{\"memo\":\"pii\"}'::jsonb, now()-interval '1300 days', now()-interval '1300 days') returning id", [TENANT, account.id, USER.aoki]);
  const activeContact = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, email, updated_at, created_at) values ($1,$2,$3,'進行中商談の担当者','active-contact@example.test',now()-interval '1300 days',now()-interval '1300 days') returning id", [TENANT, account.id, USER.aoki]);
  const activeDeal = await idOf("insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, primary_contact_id, created_at, updated_at) values ($1,$2,$3,'進行中商談','discovery',1000000,'2027-02-01',$4,now()-interval '1300 days',now()-interval '1300 days') returning id", [TENANT, account.id, USER.aoki, activeContact]);
  const syncConn = await idOf("insert into rock.external_sync_connection (tenant_id, user_id, provider, account_email, enabled) values ($1,$2,'google','aoki@example.test',false) returning id", [TENANT, USER.aoki]);
  const oldUnrecordedSync = await idOf("insert into rock.synced_activity (tenant_id, connection_id, user_id, provider, external_id, kind, subject, occurred_at) values ($1,$2,$3,'google','gmail:old-unrec','email','古い未記録メール',now()-interval '200 days') returning id", [TENANT, syncConn, USER.aoki]);
  const oldRecordedSync = await idOf("insert into rock.synced_activity (tenant_id, connection_id, user_id, provider, external_id, kind, subject, occurred_at, recorded_deal_id) values ($1,$2,$3,'google','gmail:old-rec','email','古い記録済みメール',now()-interval '200 days',$4) returning id", [TENANT, syncConn, USER.aoki, activeDeal]);
  const recentSync = await idOf("insert into rock.synced_activity (tenant_id, connection_id, user_id, provider, external_id, kind, subject, occurred_at) values ($1,$2,$3,'google','gmail:recent','email','最近の未記録メール',now()-interval '5 days') returning id", [TENANT, syncConn, USER.aoki]);

  const before = await get(USER.director, '/retention');
  assert.ok(before.preview.leads >= 1 && before.preview.deals >= 1 && before.preview.contacts >= 1 && before.preview.syncedActivities === 1);
  // Preview/GET changed nothing.
  assert.equal((await one('select archived_at from rock.lead where id=$1', [oldLead])).archived_at, null);
  assert.equal((await one('select anonymized_at from rock.contact where id=$1', [oldContact])).anonymized_at, null);

  // Save policy and check audit/outbox; preview remains read-only.
  const put = await call(USER.director, 'PUT', '/retention', { policy: { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 180 } });
  assert.equal(put.status, 200, JSON.stringify(put.body)); assert.ok(put.body.updatedAt);
  assert.deepEqual(put.body.policy, { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 180 });
  assert.equal((await one("select count(*)::int as n from rock.outbox_event where event_type='retention.updated'"))!.n, 1);
  assert.ok((await one("select count(*)::int as n from rock.audit_event where action='retention.update' and outcome='success'"))!.n >= 1);

  // Run leads only first: only the old ungurated unconverted lead is archived.
  const leadsOnly = await call(USER.director, 'POST', '/retention/run', { confirm: true, kinds: ['leads'] });
  assert.equal(leadsOnly.status, 200, JSON.stringify(leadsOnly.body));
  assert.ok(leadsOnly.body.counts.leads >= 1); assert.equal(leadsOnly.body.counts.contacts, 0); assert.equal(leadsOnly.body.counts.deals, 0); assert.equal(leadsOnly.body.counts.syncedActivities, 0);
  assert.notEqual((await one('select archived_at from rock.lead where id=$1', [oldLead])).archived_at, null);
  assert.equal((await one('select archived_at from rock.lead where id=$1', [recentLead])).archived_at, null);
  assert.equal((await one('select archived_at from rock.lead where id=$1', [convertedLead])).archived_at, null);
  assert.equal((await one('select archived_at from rock.deal where id=$1', [oldDeal])).archived_at, null, 'deal not archived when only leads requested');
  assert.equal((await one('select anonymized_at from rock.contact where id=$1', [oldContact])).anonymized_at, null);

  // Then contacts + deals + syncedActivities: old unrecorded sync deleted; recorded/recent preserved.
  const preRest = await get(USER.director, '/retention');
  const rest = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['contacts', 'deals', 'syncedActivities'],
    confirmedKinds: ['contacts', 'deals', 'syncedActivities'],
    confirmedPolicy: preRest.policy,
    confirmedContacts: preRest.preview.contactsWithDeals,
  });
  assert.equal(rest.status, 200, JSON.stringify(rest.body));
  assert.ok(rest.body.counts.deals >= 1); assert.ok(rest.body.counts.contacts >= 1); assert.equal(rest.body.counts.leads, 0); assert.equal(rest.body.counts.syncedActivities, 1);
  assert.equal(await one('select id from rock.synced_activity where id=$1', [oldUnrecordedSync]), undefined);
  assert.ok(await one('select id from rock.synced_activity where id=$1', [oldRecordedSync]));
  assert.ok(await one('select id from rock.synced_activity where id=$1', [recentSync]));
  assert.notEqual((await one('select archived_at from rock.deal where id=$1', [oldDeal])).archived_at, null);
  assert.equal((await one('select archived_at from rock.deal where id=$1', [recentWon])).archived_at, null);
  assert.equal((await one('select archived_at from rock.deal where id=$1', [activeDeal])).archived_at, null);
  const anonymized = await one('select name, title, email, phone, mobile, custom, anonymized_at, is_primary from rock.contact where id=$1', [oldContact]);
  assert.equal(anonymized.name, '匿名化済み担当者'); assert.equal(anonymized.email, ''); assert.equal(anonymized.phone, ''); assert.equal(anonymized.mobile, '');
  assert.deepEqual(anonymized.custom, {}); assert.ok(anonymized.anonymized_at); assert.equal(anonymized.is_primary, false);
  const preserved = await one('select name, email, anonymized_at from rock.contact where id=$1', [activeContact]);
  assert.deepEqual([preserved.name, preserved.email, preserved.anonymized_at], ['進行中商談の担当者', 'active-contact@example.test', null]);

  // Audit/outbox record only counts/kinds/policy, no PII; second run with the same policy is a zero-count no-op.
  const audit = await one("select detail from rock.audit_event where action='retention.run' and outcome='success' order by id desc limit 1");
  assert.equal(JSON.stringify(audit.detail).includes('old-contact@example.test'), false);
  assert.deepEqual(audit.detail.kinds, ['contacts', 'deals', 'syncedActivities']); assert.ok(audit.detail.counts.contacts >= 1);
  assert.ok((await one("select count(*)::int as n from rock.outbox_event where event_type='retention.applied'"))!.n >= 2);
  const preAgain = await get(USER.director, '/retention');
  const again = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['leads', 'contacts', 'deals', 'syncedActivities'],
    confirmedKinds: ['leads', 'contacts', 'deals', 'syncedActivities'],
    confirmedPolicy: preAgain.policy,
    confirmedContacts: preAgain.preview.contactsWithDeals,
  });
  assert.equal(again.status, 200); assert.deepEqual(again.body.counts, { leads: 0, contacts: 0, deals: 0, syncedActivities: 0 });
});

test('retention safeguards: recently won deal protects old contact; archived old contacts are anonymized', async () => {
  const account = await one('select id from rock.account where tenant_id=$1 and archived_at is null limit 1', [TENANT]);
  const protectedContact = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, email, updated_at, created_at) values ($1,$2,$3,'最近受注の旧担当','recent-won-contact@example.test',now()-interval '1300 days',now()-interval '1300 days') returning id", [TENANT, account.id, USER.aoki]);
  await idOf("insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, primary_contact_id, stage_since, created_at, updated_at) values ($1,$2,$3,'最近受注の保護商談','won',1000000,'2026-12-01',$4,now()-interval '10 days',now()-interval '10 days',now()-interval '10 days') returning id", [TENANT, account.id, USER.aoki, protectedContact]);
  const archivedContact = await idOf("insert into rock.contact (tenant_id, account_id, owner_id, name, email, updated_at, created_at) values ($1,$2,$3,'アーカイブ済み旧担当','archived-old-contact@example.test',now()-interval '1300 days',now()-interval '1300 days') returning id", [TENANT, account.id, USER.aoki]);
  await db.write((q) => q('update rock.contact set archived_at = now() where id = $1', [archivedContact]));
  const preRun = await get(USER.director, '/retention');
  const run = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['contacts'],
    confirmedKinds: ['contacts'],
    confirmedPolicy: preRun.policy,
    confirmedContacts: preRun.preview.contacts,
  });
  assert.equal(run.status, 200, JSON.stringify(run.body));
  const kept = await one('select name, email, anonymized_at from rock.contact where id=$1', [protectedContact]);
  assert.deepEqual([kept.name, kept.email, kept.anonymized_at], ['最近受注の旧担当', 'recent-won-contact@example.test', null], 'contact linked to a recently won deal stays intact');
  const anon = await one('select name, email, anonymized_at from rock.contact where id=$1', [archivedContact]);
  assert.equal(anon.name, '匿名化済み担当者'); assert.equal(anon.email, ''); assert.ok(anon.anonymized_at, 'archived old contact is also anonymized');
});
