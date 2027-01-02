import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { setAttachmentStorageForTest } from '../src/modules/attachments.ts';
import { inspectAnonymizedContacts } from '../src/contact-anonymize-inspect-cli.ts';
import { runContactReanonymize } from '../src/contact-reanonymize-cli.ts';

const DB = 'rock_mvp_test_prc_anonymization';
process.env.ROCK_DB = DB;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

const SYNTHETIC_ENV: Record<string, string> = {
  ROCK_DB: DB,
  ROCK_DATA_MODE: 'synthetic-only',
  ROCK_SYNTHETIC_ONLY_APPROVER: 'test-po',
  ROCK_SYNTHETIC_ONLY_PURPOSE: 'prc-anonymization-test',
  ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2030-12-31T23:59:59+09:00',
};
const CFG = { host: '127.0.0.1', port: 55440, database: DB };

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  setAttachmentStorageForTest(undefined);
  await db.close();
});

async function call(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json, text };
}

const one = async (sql: string, p: unknown[] = []) => (await db.read((q) => q(sql, p))).rows[0];
const rows = async (sql: string, p: unknown[] = []) => (await db.read((q) => q(sql, p))).rows;
const idOf = async (sql: string, p: unknown[] = []) => (await db.write((q) => q(sql, p))).rows[0].id as string;

async function newAccount(name: string, ownerId = USER.aoki): Promise<string> {
  const r = await call(USER.director, 'POST', '/accounts', { name, ownerId });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

async function newContact(accountId: string, name: string, ownerId = USER.aoki): Promise<string> {
  const r = await call(USER.director, 'POST', '/contacts', { accountId, name, email: `${randomUUID()}@example.test`, ownerId });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

async function newDeal(accountId: string, name: string, ownerId = USER.aoki, primaryContactId?: string, stage = 'discovery'): Promise<string> {
  const r = await call(USER.director, 'POST', '/deals', {
    accountId,
    name,
    ownerId,
    stage,
    amount: 100000,
    closeDate: '2027-06-30',
    ...(primaryContactId ? { primaryContactId } : {}),
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.id;
}

async function anonymizeDirectly(contactId: string): Promise<void> {
  await db.write((q) => q(
    `update rock.contact
        set name = '匿名化済み担当者', title = '', department = '', email = '', phone = '', mobile = '',
            custom = '{}'::jsonb, is_primary = false, anonymized_at = now(), updated_at = now()
      where id = $1`,
    [contactId],
  ));
}

async function uploadAttachment(user: string, objectType: string, objectId: string, fileName: string, content: string) {
  const form = new FormData();
  form.set('objectType', objectType);
  form.set('objectId', objectId);
  form.set('file', new File([content], fileName, { type: 'text/plain' }));
  const res = await app.request('/api/attachments', {
    method: 'POST',
    headers: { 'x-rock-user': user },
    body: form,
  });
  return { status: res.status, body: await res.json() as any };
}

test('6.1 anonymized contact matrix across all APIs, uppercase unchanged IDs, task caller/assignee visibility, and attachment cleanup', async () => {
  const acc = await newAccount('PRC制限商社', USER.aoki);
  const anon = await newContact(acc, 'PRC匿名対象', USER.aoki);
  const hiddenAnon = await newContact(acc, 'PRC不可視匿名', USER.koyanagi);
  const activeCt = await newContact(acc, 'PRC通常担当', USER.aoki);
  const deal = await newDeal(acc, 'PRC制限商談', USER.aoki, anon);
  const leadId = await idOf(
    "insert into rock.lead (tenant_id, owner_id, company_name, status) values ($1,$2,'PRC変換リード','new') returning id",
    [TENANT, USER.aoki],
  );

  // Set up role, task, case, and attachment BEFORE anonymization.
  let tok = (await call(USER.aoki, 'GET', `/deals/${deal}/contacts`)).body.contactRolesToken as string;
  const roleRes = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, {
    contactId: anon, role: 'champion', isPrimary: true, note: '旧メモ', contactRolesToken: tok,
  });
  assert.equal(roleRes.status, 201);
  tok = roleRes.body.contactRolesToken;

  const taskRes = await call(USER.aoki, 'POST', '/tasks', { title: '匿名タスク', contactId: anon, accountId: acc, dealId: deal });
  assert.equal(taskRes.status, 201);
  const caseRes = await call(USER.aoki, 'POST', '/cases', { accountId: acc, contactId: anon, subject: '匿名ケース' });
  assert.equal(caseRes.status, 201);

  const mem = new Map<string, Uint8Array>();
  let failDelete = false;
  setAttachmentStorageForTest({
    backend: 'local',
    put: async (k, b) => { mem.set(k, b); },
    get: async (k) => { const b = mem.get(k); if (!b) throw new Error('missing'); return b; },
    del: async (k) => { if (failDelete) throw new Error('cleanup boom'); mem.delete(k); },
  });
  const attBefore = await uploadAttachment(USER.aoki, 'contact', anon, 'before.txt', 'hello');
  assert.equal(attBefore.status, 201);

  await anonymizeDirectly(anon);
  await anonymizeDirectly(hiddenAnon);

  // Screen contact API exposes anonymized flag; display/archive/restore still work
  const cGet = await call(USER.aoki, 'GET', `/contacts/${anon}`);
  assert.equal(cGet.status, 200);
  assert.equal(cGet.body.anonymized, true);
  const cList = await call(USER.aoki, 'GET', `/contacts?accountId=${acc}`);
  assert.equal(cList.body.find((x: any) => x.id === anon).anonymized, true);
  assert.equal((await call(USER.aoki, 'GET', `/contacts/${activeCt}`)).body.anonymized, false);

  // Disallowed mutations -> 422 CONTACT_ANONYMIZED
  const upd = await call(USER.aoki, 'PATCH', `/contacts/${anon}`, { version: cGet.body.version, name: '再入力氏名' });
  assert.deepEqual([upd.status, upd.body.code], [422, 'CONTACT_ANONYMIZED']);
  const rolePatch = await call(USER.aoki, 'PATCH', `/deals/${deal}/contacts/${anon}`, { note: '再入力', contactRolesToken: tok });
  assert.deepEqual([rolePatch.status, rolePatch.body.code], [422, 'CONTACT_ANONYMIZED']);
  const rolePostDup = await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: anon, role: 'other', contactRolesToken: tok });
  assert.deepEqual([rolePostDup.status, rolePostDup.body.code], [422, 'CONTACT_ANONYMIZED']);
  const deal2 = await newDeal(acc, 'PRC新規主担当商談', USER.aoki);
  const deal2Set = await call(USER.aoki, 'PATCH', `/deals/${deal2}`, { version: 1, primaryContactId: anon });
  assert.deepEqual([deal2Set.status, deal2Set.body.code], [422, 'CONTACT_ANONYMIZED']);
  const taskNew = await call(USER.aoki, 'POST', '/tasks', { title: '新規匿名', contactId: anon });
  assert.deepEqual([taskNew.status, taskNew.body.code], [422, 'CONTACT_ANONYMIZED']);
  const caseNew = await call(USER.aoki, 'POST', '/cases', { accountId: acc, contactId: anon, subject: '新規匿名ケース' });
  assert.deepEqual([caseNew.status, caseNew.body.code], [422, 'CONTACT_ANONYMIZED']);
  const leadConv = await call(USER.aoki, 'POST', `/leads/${leadId}/convert`, { accountId: acc, contactId: anon });
  assert.deepEqual([leadConv.status, leadConv.body.code], [422, 'CONTACT_ANONYMIZED']);
  const attAdd = await uploadAttachment(USER.aoki, 'contact', anon, 'after.txt', 'blocked');
  assert.deepEqual([attAdd.status, attAdd.body.code], [422, 'CONTACT_ANONYMIZED']);
  assert.equal(mem.size, 1, 'blocked upload must not leave a stored file');

  // Unchanged anonymized contact ID (including UPPERCASE same UUID!) can still be edited on deal, task, and case
  const dealEdit = await call(USER.aoki, 'PATCH', `/deals/${deal}`, {
    version: (await one('select version from rock.deal where id = $1', [deal])).version,
    nextStep: '大文字同一ID編集',
    primaryContactId: anon.toUpperCase(),
  });
  assert.equal(dealEdit.status, 200, JSON.stringify(dealEdit.body));
  const taskEdit = await call(USER.aoki, 'PATCH', `/tasks/${taskRes.body.id}`, {
    version: (await one('select version from rock.task where id = $1', [taskRes.body.id])).version,
    title: '大文字同一IDタスク',
    contactId: anon.toUpperCase(),
  });
  assert.equal(taskEdit.status, 200, JSON.stringify(taskEdit.body));
  const caseEdit = await call(USER.aoki, 'PATCH', `/cases/${caseRes.body.id}`, {
    version: (await one('select version from rock."case" where id = $1', [caseRes.body.id])).version,
    subject: '大文字同一IDケース',
    contactId: anon.toUpperCase(),
  });
  assert.equal(caseEdit.status, 200, JSON.stringify(caseEdit.body));

  // Task caller/assignee visibility mismatch: write-shared user (fujino) cannot learn if hiddenAnon is anonymized
  const sharedDeal = await newDeal(acc, 'PRC共有商談', USER.director);
  assert.equal((await call(USER.director, 'POST', `/deals/${sharedDeal}/team`, { userId: USER.fujino, role: 'support', accessLevel: 'write' })).status, 201);
  assert.equal((await call(USER.director, 'POST', `/deals/${sharedDeal}/team`, { userId: USER.koyanagi, role: 'support', accessLevel: 'read' })).status, 201);
  // Create task BEFORE anonymizing hiddenAnon (so the link is legitimately pre-existing)
  await db.write((q) => q('update rock.contact set anonymized_at = null where id = $1', [hiddenAnon]));
  const sharedTask = await call(USER.director, 'POST', '/tasks', { title: '共有タスク', assigneeId: USER.koyanagi, dealId: sharedDeal, contactId: hiddenAnon });
  assert.equal(sharedTask.status, 201, JSON.stringify(sharedTask.body));
  await anonymizeDirectly(hiddenAnon);
  // Editing title without changing hiddenAnon still works for write-shared user
  const sharedTaskEdit = await call(USER.fujino, 'PATCH', `/tasks/${sharedTask.body.id}`, {
    version: sharedTask.body.version,
    title: '共有タスク更新',
    contactId: hiddenAnon.toUpperCase(),
  });
  assert.equal(sharedTaskEdit.status, 200, JSON.stringify(sharedTaskEdit.body));
  // Shared task PATCH where assignee (koyanagi) CAN see hiddenAnon, caller (fujino) CANNOT -> generic 422 (NOT CONTACT_ANONYMIZED)
  const sharedTaskNoCt = await call(USER.director, 'POST', '/tasks', { title: '共有タスク新規リンク', assigneeId: USER.koyanagi, dealId: sharedDeal });
  assert.equal(sharedTaskNoCt.status, 201, JSON.stringify(sharedTaskNoCt.body));
  const callerCannotSeePatch = await call(USER.fujino, 'PATCH', `/tasks/${sharedTaskNoCt.body.id}`, {
    version: sharedTaskNoCt.body.version,
    contactId: hiddenAnon,
  });
  assert.equal(callerCannotSeePatch.status, 422);
  assert.notEqual(callerCannotSeePatch.body.code, 'CONTACT_ANONYMIZED');
  // Rep patching forbidden ownerId on an anonymized contact returns FIELD_NOT_ALLOWED + denied audit (checked before CONTACT_ANONYMIZED)
  const deniedBefore = (await one("select count(*)::int as n from rock.audit_event where action = 'contact.update' and outcome = 'denied' and object_id = $1", [anon])).n;
  const repOwnerPatch = await call(USER.aoki, 'PATCH', `/contacts/${anon}`, { version: cGet.body.version, ownerId: USER.koyanagi });
  assert.deepEqual([repOwnerPatch.status, repOwnerPatch.body.code], [422, 'FIELD_NOT_ALLOWED']);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'contact.update' and outcome = 'denied' and object_id = $1", [anon])).n, deniedBefore + 1);
  // Newly assigning a hidden anonymized contact returns generic link 422 (NOT CONTACT_ANONYMIZED)
  const hiddenNew = await call(USER.aoki, 'POST', '/tasks', { title: '不可視匿名新規', contactId: hiddenAnon });
  assert.equal(hiddenNew.status, 422);
  assert.notEqual(hiddenNew.body.code, 'CONTACT_ANONYMIZED');
  assert.equal((await call(USER.aoki, 'GET', `/contacts/${hiddenAnon}`)).status, 404);
  assert.equal((await call(USER.aoki, 'POST', `/deals/${deal}/contacts`, { contactId: hiddenAnon, role: 'other', contactRolesToken: tok })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/cases', { accountId: acc, contactId: hiddenAnon, subject: '不可視ケース' })).status, 422);
  assert.notEqual((await call(USER.aoki, 'POST', '/cases', { accountId: acc, contactId: hiddenAnon, subject: '不可視ケース' })).body.code, 'CONTACT_ANONYMIZED');

  // Task archive + restore allowed even with anonymized contact
  const tArch = await call(USER.aoki, 'POST', `/tasks/${taskRes.body.id}/archive`, { version: taskEdit.body.version });
  assert.equal(tArch.status, 200);
  const tRest = await call(USER.aoki, 'POST', `/tasks/${taskRes.body.id}/restore`, { version: (await one('select version from rock.task where id = $1', [taskRes.body.id])).version });
  assert.equal(tRest.status, 200);

  // Attachment view/delete allowed; mid-upload anonymization cleans up orphan (and logs cleanup_orphan on failure)
  assert.equal((await call(USER.aoki, 'GET', `/attachments?objectType=contact&objectId=${anon}`)).body.items.length, 1);
  assert.equal((await call(USER.aoki, 'DELETE', `/attachments/${attBefore.body.id}`)).status, 200);
  assert.equal(mem.size, 0);

  const raceCt = await newContact(acc, 'PRC途中匿名', USER.aoki);
  const origPut = mem.set.bind(mem);
  let raceTriggered = false;
  failDelete = true;
  setAttachmentStorageForTest({
    backend: 'local',
    put: async (k, b) => {
      origPut(k, b);
      if (!raceTriggered) { raceTriggered = true; await anonymizeDirectly(raceCt); }
    },
    get: async (k) => mem.get(k)!,
    del: async (k) => { if (failDelete) throw new Error('cleanup boom'); mem.delete(k); },
  });
  const logged: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    const midRace = await uploadAttachment(USER.aoki, 'contact', raceCt, 'mid.txt', 'mid');
    assert.deepEqual([midRace.status, midRace.body.code], [422, 'CONTACT_ANONYMIZED']);
    assert.equal((await one("select count(*)::int as n from rock.attachment where object_type = 'contact' and object_id = $1 and status = 'ready'", [raceCt])).n, 0);
    assert.ok(logged.some((l) => l.includes('attachment.cleanup_orphan')), 'expected cleanup_orphan log');
    assert.ok(logged.every((l) => !l.includes('mid.txt')), 'cleanup log must not leak filename');
  } finally {
    console.error = origErr;
    failDelete = false;
    setAttachmentStorageForTest(undefined);
  }

  // Contact role deletion allowed on anonymized contact
  const roleDel = await call(USER.aoki, 'DELETE', `/deals/${deal}/contacts/${anon}`, { contactRolesToken: tok });
  assert.equal(roleDel.status, 200);

  // Contact archive/restore allowed on anonymized contact
  const cArch = await call(USER.aoki, 'POST', `/contacts/${anon}/archive`, { version: cGet.body.version });
  assert.equal(cArch.status, 200);
  const cRest = await call(USER.aoki, 'POST', `/contacts/${anon}/restore`, { version: (await one('select version from rock.contact where id = $1', [anon])).version });
  assert.equal(cRest.status, 200);
});

test('6.3/6.4 stage change locks unchanged primary contact, retention clears role note/primary, and preview/confirmation guards work', async () => {
  const acc = await newAccount('PRC保持商社', USER.aoki);
  // 900-day won deal example: policy deal=730, contact=1095, contact updated 1300 days ago
  const ct900 = await idOf(
    "insert into rock.contact (tenant_id, account_id, owner_id, name, email, updated_at, created_at) values ($1,$2,$3,'900日対象','c900@example.test',now()-interval '1300 days',now()-interval '1300 days') returning id",
    [TENANT, acc, USER.aoki],
  );
  const deal900 = await idOf(
    "insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, primary_contact_id, stage_since, created_at, updated_at) values ($1,$2,$3,'900日受注商談','won',1000,'2024-06-01',$4,now()-interval '900 days',now()-interval '1300 days',now()-interval '900 days') returning id",
    [TENANT, acc, USER.aoki, ct900],
  );
  // Add a role on a separate deal for ct900 (with note and primary flag)
  const roleDeal = await newDeal(acc, 'PRC役割消去商談', USER.aoki);
  let rTok = (await call(USER.aoki, 'GET', `/deals/${roleDeal}/contacts`)).body.contactRolesToken as string;
  const rAdd = await call(USER.aoki, 'POST', `/deals/${roleDeal}/contacts`, {
    contactId: ct900, role: 'decision_maker', isPrimary: true, note: '消えるメモ', contactRolesToken: rTok,
  });
  assert.equal(rAdd.status, 201);
  rTok = rAdd.body.contactRolesToken;

  // Test with DEFAULT policy (no row saved in rock.retention_policy)
  const pDefault = await call(USER.director, 'GET', '/retention');
  assert.equal(pDefault.status, 200);
  assert.equal(pDefault.body.updatedAt, null);
  assert.equal(pDefault.body.preview.contacts, 0, 'standalone contact preview excludes 900-day won deal');
  assert.equal(pDefault.body.preview.contactsWithDeals, 1, 'combined preview counts contact after 900-day won deal archive');

  // Omitted kinds / missing confirmation -> 422
  assert.equal((await call(USER.director, 'POST', '/retention/run', { confirm: true })).status, 422);
  assert.equal((await call(USER.director, 'POST', '/retention/run', { confirm: true, kinds: ['contacts'] })).status, 422);

  // Kind mismatch (extra or missing kind) -> 409 RETENTION_CONFLICT
  const kindMismatch = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['contacts', 'deals', 'syncedActivities'],
    confirmedKinds: ['contacts', 'deals'],
    confirmedPolicy: pDefault.body.policy,
    confirmedContacts: 1,
  });
  assert.deepEqual([kindMismatch.status, kindMismatch.body.code], [409, 'RETENTION_CONFLICT']);

  // Policy change with same count -> 409 RETENTION_CONFLICT
  const polMismatch = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['deals', 'contacts'],
    confirmedKinds: ['contacts', 'deals'],
    confirmedPolicy: { ...pDefault.body.policy, dealArchiveDays: 729 },
    confirmedContacts: 1,
  });
  assert.deepEqual([polMismatch.status, polMismatch.body.code], [409, 'RETENTION_CONFLICT']);

  // Count increased since preview -> 409 RETENTION_CONFLICT (rolls back deal900 archive too!)
  const countLow = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['deals', 'contacts'],
    confirmedKinds: ['contacts', 'deals'],
    confirmedPolicy: pDefault.body.policy,
    confirmedContacts: 0,
  });
  assert.deepEqual([countLow.status, countLow.body.code], [409, 'RETENTION_CONFLICT']);
  assert.equal((await one('select archived_at from rock.deal where id = $1', [deal900])).archived_at, null);

  // Order-only difference in confirmedKinds succeeds; deals archived + contact anonymized + role note/primary cleared + token rotated
  const beforeDeal900 = await one('select version, contact_roles_token from rock.deal where id = $1', [deal900]);
  const beforeRoleDeal = await one('select version, updated_at, touched_at, contact_roles_token from rock.deal where id = $1', [roleDeal]);
  const runOk = await call(USER.director, 'POST', '/retention/run', {
    confirm: true,
    kinds: ['deals', 'contacts'],
    confirmedKinds: ['contacts', 'deals'],
    confirmedPolicy: pDefault.body.policy,
    confirmedContacts: 5, // larger than actual 1 -> succeeds and returns actual count 1
  });
  assert.equal(runOk.status, 200, JSON.stringify(runOk.body));
  assert.equal(runOk.body.counts.contacts, 1);
  assert.equal(runOk.body.counts.deals, 1);

  const afterDeal900 = await one('select version, archived_at, contact_roles_token from rock.deal where id = $1', [deal900]);
  assert.ok(afterDeal900.archived_at);
  assert.equal(afterDeal900.version, beforeDeal900.version + 1);
  assert.equal(afterDeal900.contact_roles_token, beforeDeal900.contact_roles_token);

  const afterRoleDeal = await one('select version, updated_at, touched_at, contact_roles_token from rock.deal where id = $1', [roleDeal]);
  assert.notEqual(afterRoleDeal.contact_roles_token, beforeRoleDeal.contact_roles_token);
  assert.equal(afterRoleDeal.version, beforeRoleDeal.version);
  assert.equal(new Date(afterRoleDeal.updated_at).getTime(), new Date(beforeRoleDeal.updated_at).getTime());
  assert.equal(new Date(afterRoleDeal.touched_at).getTime(), new Date(beforeRoleDeal.touched_at).getTime());
  const clearedRole = await one('select role, is_primary, note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [roleDeal, ct900]);
  assert.deepEqual([clearedRole.role, clearedRole.is_primary, clearedRole.note], ['decision_maker', false, '']);

  // Stage change on deal with anonymized/invisible primary contact succeeds and locks unchanged primary contact
  const hiddenPrimary = await newContact(acc, 'PRC不可視主担当', USER.koyanagi);
  const dHidden = await newDeal(acc, 'PRC不可視主商談', USER.director, hiddenPrimary, 'won');
  await anonymizeDirectly(hiddenPrimary);
  assert.equal((await call(USER.director, 'POST', `/deals/${dHidden}/team`, { userId: USER.aoki, role: 'support', accessLevel: 'write' })).status, 201);
  const wonToLost = await call(USER.aoki, 'PATCH', `/deals/${dHidden}`, { version: 1, stage: 'lost', lostReason: 'テスト' });
  assert.equal(wonToLost.status, 200, JSON.stringify(wonToLost.body));
  const reopen = await call(USER.aoki, 'PATCH', `/deals/${dHidden}`, { version: wonToLost.body.version, stage: 'proposal' });
  assert.equal(reopen.status, 200, JSON.stringify(reopen.body));
});

test('6.5 multi-tenant inspection, deterministic fingerprint, and approved re-anonymization safety guards', async () => {
  const secondTenant = randomUUID().toLowerCase();
  const secondAdmin = randomUUID().toLowerCase();
  const secondRole = randomUUID().toLowerCase();
  const secondAcc = randomUUID().toLowerCase();
  const secondCt = randomUUID().toLowerCase();
  // Simulate a pre-055 legacy dirty anonymized contact in the second tenant.
  const constraintDef = (await one(
    "select pg_get_constraintdef(oid) as def from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
  ))?.def as string | undefined;
  assert.ok(constraintDef, 'migration 055 must install contact_anonymized_invariants');
  try {
    await db.write(async (q) => {
      await q("insert into rock.tenant (id, name) values ($1, 'PRC第二テナント')", [secondTenant]);
      await q("insert into rock.sales_role (id, tenant_id, name, is_admin) values ($1, $2, '管理者', true)", [secondRole, secondTenant]);
      await q("insert into rock.app_user (id, tenant_id, role_id, name, sort, email, active) values ($1, $2, $3, '第二管理者', 1, 'adm2@example.test', true)", [secondAdmin, secondTenant, secondRole]);
      await q("insert into rock.account (id, tenant_id, owner_id, name) values ($1, $2, $3, '第二取引先')", [secondAcc, secondTenant, secondAdmin]);
      await q('alter table rock.contact drop constraint contact_anonymized_invariants');
      await q(
        "insert into rock.contact (id, tenant_id, account_id, owner_id, name, is_primary, anonymized_at) values ($1, $2, $3, $4, '再入力名', true, now())",
        [secondCt, secondTenant, secondAcc, secondAdmin],
      );
      // Re-attach constraint immediately as NOT VALID so subsequent writes stay protected during the test.
      await q(`alter table rock.contact add constraint contact_anonymized_invariants ${constraintDef} not valid`);
    });

  // Insert dirty anonymized contact + dirty role note on primary tenant
  const acc1 = await newAccount('PRC再匿名商社', USER.aoki);
  const ct1 = await newContact(acc1, 'PRC再匿名元', USER.aoki);
  const deal1 = await newDeal(acc1, 'PRC再匿名商談', USER.aoki);
  const tok1 = (await call(USER.aoki, 'GET', `/deals/${deal1}/contacts`)).body.contactRolesToken as string;
  assert.equal((await call(USER.aoki, 'POST', `/deals/${deal1}/contacts`, {
    contactId: ct1, role: 'evaluator', isPrimary: true, note: '残存メモ秘密', contactRolesToken: tok1,
  })).status, 201);
  await db.write((q) => q(
    "update rock.contact set name = '匿名化済み担当者', title = '', department = '', email = '', phone = '', mobile = '', custom = '{}'::jsonb, is_primary = false, anonymized_at = now() where id = $1",
    [ct1],
  ));

  // Multi-tenant inspect finds both tenants without leaking PII/note text
  const allInsp = await inspectAnonymizedContacts(db.app!, CFG, { allTenants: true });
  assert.equal(allInsp.verified, true);
  assert.equal(allInsp.listedTenantCount, 2);
  assert.equal(allInsp.inspectedTenantCount, 2);
  assert.equal(JSON.stringify(allInsp).includes('残存メモ秘密'), false);
  assert.equal(JSON.stringify(allInsp).includes('再入力名'), false);

  // Single-tenant failure makes report unverified
  const failedInsp = await inspectAnonymizedContacts(db.app!, CFG, { allTenants: true, failTenantIds: new Set([secondTenant]) });
  assert.equal(failedInsp.verified, false);
  assert.equal(failedInsp.status, 'unverified');
  assert.equal(failedInsp.failedTenantCount, 1);

  const t1Insp = allInsp.tenants.find((t) => t.tenantId === TENANT.toLowerCase())!;
  assert.ok(t1Insp.roles.some((r) => r.dealId === deal1 && r.contactId === ct1));
  const fp1 = t1Insp.fingerprint;

  // Changing note text (same contact version & role ID!) changes fingerprint via microsecond updated_at
  await db.write((q) => q(
    "update rock.deal_contact_role set note = '別文面メモ', updated_at = updated_at + interval '1 microsecond' where deal_id = $1 and contact_id = $2",
    [deal1, ct1],
  ));
  const inspAfterNote = await inspectAnonymizedContacts(db.app!, CFG, { tenantId: TENANT });
  const fp2 = inspAfterNote.tenants[0].fingerprint;
  assert.notEqual(fp2, fp1, 'changing role note text must change fingerprint');

  const baseOpts = {
    tenantId: TENANT.toLowerCase(),
    actorId: USER.director.toLowerCase(),
    approvalId: 'APR-PRC-001',
    expectedHost: CFG.host,
    expectedPort: CFG.port,
    expectedDb: CFG.database,
    fingerprint: fp2,
    reason: 'pre_pr_c_remediation' as const,
  };

  // Wrong DB / host / port -> stops BEFORE fingerprint check, writes NO audit row
  const auditCount0 = (await one("select count(*)::int as n from rock.audit_event where action = 'contact.reanonymize'")).n;
  const wrongDb = await runContactReanonymize(db.app!, CFG, { ...baseOpts, expectedDb: 'wrong_db', apply: true }, SYNTHETIC_ENV);
  assert.equal(wrongDb.ok, false);
  assert.equal(wrongDb.errorCode, 'CONNECTION_MISMATCH');
  assert.equal(wrongDb.wroteFailureAudit, false);
  const wrongHost = await runContactReanonymize(db.app!, CFG, { ...baseOpts, expectedHost: '127.0.0.2', apply: true }, SYNTHETIC_ENV);
  assert.equal(wrongHost.ok, false);
  assert.equal(wrongHost.errorCode, 'CONNECTION_MISMATCH');
  assert.equal(wrongHost.wroteFailureAudit, false);
  const wrongPort = await runContactReanonymize(db.app!, CFG, { ...baseOpts, expectedPort: 54321, apply: true }, SYNTHETIC_ENV);
  assert.equal(wrongPort.ok, false);
  assert.equal(wrongPort.errorCode, 'CONNECTION_MISMATCH');
  assert.equal(wrongPort.wroteFailureAudit, false);

  // Per-tx DB identity switch between Step 1 db.read and Step 2 db.write -> CONNECTION_MISMATCH, zero audit writes
  const switchedIdentityDb = {
    ...db.app!,
    write: (fn: (q: any) => Promise<any>) => db.app!.write((q) => fn(async (sql: string, params?: any[]) => {
      if (sql.includes('current_database() as db')) {
        return { rows: [{ db: CFG.database, oid: '999999999', addr: '127.0.0.1', port: CFG.port }], rowCount: 1 };
      }
      return q(sql, params);
    })),
  };
  const midSwitchReanon = await runContactReanonymize(switchedIdentityDb, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV);
  assert.equal(midSwitchReanon.ok, false);
  assert.equal(midSwitchReanon.errorCode, 'CONNECTION_MISMATCH');
  assert.equal(midSwitchReanon.wroteFailureAudit, false);

  // Inspect per-tx DB identity switch -> unverified report
  const switchedInspectDb = {
    ...db.app!,
    read: (fn: (q: any) => Promise<any>) => db.app!.read(async (q) => {
      const tid = String((await q("select current_setting('rock.tenant_id', true) as tid")).rows[0]?.tid ?? '');
      return fn(async (sql: string, params?: any[]) => {
        if (tid && sql.includes('current_database() as db')) {
          return { rows: [{ db: CFG.database, oid: '999999999', addr: '127.0.0.1', port: CFG.port }], rowCount: 1 };
        }
        return q(sql, params);
      });
    }),
  };
  const midSwitchInsp = await inspectAnonymizedContacts(switchedInspectDb, CFG, { tenantId: TENANT });
  assert.equal(midSwitchInsp.verified, false);
  assert.equal(midSwitchInsp.status, 'unverified');
  assert.equal(midSwitchInsp.failedTenantCount, 1);

  // tenant_context_mismatch inside Step 2 db.write -> TENANT_MISMATCH, zero audit writes (no failure audit)
  const wrongTenantCtxDb = {
    ...db.app!,
    write: (fn: (q: any) => Promise<any>) => db.app!.write(async (q) => {
      await q("select set_config('rock.tenant_id', $1, true)", [secondTenant]);
      return fn(q);
    }),
  };
  const tenantMismatch = await runContactReanonymize(wrongTenantCtxDb, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV);
  assert.equal(tenantMismatch.ok, false);
  assert.equal(tenantMismatch.errorCode, 'TENANT_MISMATCH');
  assert.equal(tenantMismatch.wroteFailureAudit, false);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'contact.reanonymize'")).n, auditCount0);

  // Cross-tenant sales_role with is_admin=true -> rejected as ACTOR_NOT_ADMIN
  const crossTenantUser = randomUUID().toLowerCase();
  await db.write((q) => q(
    "insert into rock.app_user (id, tenant_id, role_id, name, sort, email, active) values ($1, $2, $3, '越境ロール', 99, 'cross-role@example.test', true)",
    [crossTenantUser, TENANT, secondRole],
  ));
  const crossRoleRes = await runContactReanonymize(db.app!, CFG, { ...baseOpts, actorId: crossTenantUser, apply: true }, SYNTHETIC_ENV);
  assert.equal(crossRoleRes.ok, false);
  assert.equal(crossRoleRes.errorCode, 'ACTOR_NOT_ADMIN');
  assert.equal(crossRoleRes.wroteFailureAudit, true);

  // Dry-run (apply: false) fingerprint mismatch -> rejected, NO failure audit written
  const auditBeforeDryMismatch = (await one("select count(*)::int as n from rock.audit_event where action = 'contact.reanonymize'")).n;
  const dryFpMismatch = await runContactReanonymize(db.app!, CFG, { ...baseOpts, fingerprint: fp1, apply: false }, SYNTHETIC_ENV);
  assert.equal(dryFpMismatch.ok, false);
  assert.equal(dryFpMismatch.errorCode, 'FINGERPRINT_MISMATCH');
  assert.equal(dryFpMismatch.wroteFailureAudit, false);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'contact.reanonymize'")).n, auditBeforeDryMismatch);

  // Non-admin actor -> rejected + failure audit written
  const nonAdmin = await runContactReanonymize(db.app!, CFG, { ...baseOpts, actorId: USER.aoki, apply: true }, SYNTHETIC_ENV);
  assert.equal(nonAdmin.ok, false);
  assert.equal(nonAdmin.errorCode, 'ACTOR_NOT_ADMIN');
  assert.equal(nonAdmin.wroteFailureAudit, true);

  // Expired synthetic-only env -> rejected
  const expired = await runContactReanonymize(db.app!, CFG, { ...baseOpts, apply: true }, {
    ...SYNTHETIC_ENV,
    ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00+09:00',
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.errorCode, 'NOT_SYNTHETIC_ONLY');

  // Expired synthetic-only env AFTER acquiring locks -> rejected and rolled back
  let calls = 0;
  const expiredMidLock = await runContactReanonymize(db.app!, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV, {
    getEnv: () => {
      calls += 1;
      return calls === 1 ? SYNTHETIC_ENV : { ...SYNTHETIC_ENV, ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00+09:00' };
    },
  });
  assert.equal(expiredMidLock.ok, false);
  assert.equal(expiredMidLock.errorCode, 'NOT_SYNTHETIC_ONLY');

  // Fingerprint mismatch (stale fp1) -> rejected + failure audit written + data untouched
  const fpMismatch = await runContactReanonymize(db.app!, CFG, { ...baseOpts, fingerprint: fp1, apply: true }, SYNTHETIC_ENV);
  assert.equal(fpMismatch.ok, false);
  assert.equal(fpMismatch.errorCode, 'FINGERPRINT_MISMATCH');
  assert.equal(fpMismatch.wroteFailureAudit, true);
  assert.equal((await one('select note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [deal1, ct1])).note, '別文面メモ');

  // Change-set mismatch / remaining item injected before commit -> rolled back cleanly
  const injectedRemain = await runContactReanonymize(db.app!, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV, {
    beforeCommitAssert: async (q) => {
      await q("update rock.deal_contact_role set note = '残余' where deal_id = $1 and contact_id = $2", [deal1, ct1]);
    },
  });
  assert.equal(injectedRemain.ok, false);
  assert.equal(injectedRemain.errorCode, 'REMAINING_ITEMS_FOUND');
  assert.equal((await one('select note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [deal1, ct1])).note, '別文面メモ');

  // P1-02 regression: tenant_context_mismatch during afterLocks or beforeCommitAssert writes ZERO audit rows (even when apply: true)
  const auditBeforeReinspectMismatch = (await one("select count(*)::int as n from rock.audit_event where action = 'contact.reanonymize'")).n;
  const mismatchAfterLocks = await runContactReanonymize(db.app!, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV, {
    afterLocks: async (q) => {
      await q("select set_config('rock.tenant_id', $1, true)", [secondTenant]);
    },
  });
  assert.equal(mismatchAfterLocks.ok, false);
  assert.equal(mismatchAfterLocks.errorCode, 'TENANT_MISMATCH');
  assert.equal(mismatchAfterLocks.wroteFailureAudit, false);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'contact.reanonymize'")).n, auditBeforeReinspectMismatch);
  assert.equal((await one('select note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [deal1, ct1])).note, '別文面メモ');

  const mismatchBeforeCommit = await runContactReanonymize(db.app!, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV, {
    beforeCommitAssert: async (q) => {
      await q("select set_config('rock.tenant_id', $1, true)", [secondTenant]);
    },
  });
  assert.equal(mismatchBeforeCommit.ok, false);
  assert.equal(mismatchBeforeCommit.errorCode, 'TENANT_MISMATCH');
  assert.equal(mismatchBeforeCommit.wroteFailureAudit, false);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'contact.reanonymize'")).n, auditBeforeReinspectMismatch);
  assert.equal((await one('select note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [deal1, ct1])).note, '別文面メモ');

  // Compound failure: tenant_context_mismatch AND expired synthetic-only env AFTER locks -> TENANT_MISMATCH wins, ZERO audit writes
  let compoundEnvCalls = 0;
  const compoundMismatch = await runContactReanonymize(db.app!, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV, {
    afterLocks: async (q) => {
      await q("select set_config('rock.tenant_id', $1, true)", [secondTenant]);
    },
    getEnv: () => {
      compoundEnvCalls += 1;
      return compoundEnvCalls === 1 ? SYNTHETIC_ENV : { ...SYNTHETIC_ENV, ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00+09:00' };
    },
  });
  assert.equal(compoundMismatch.ok, false);
  assert.equal(compoundMismatch.errorCode, 'TENANT_MISMATCH');
  assert.equal(compoundMismatch.wroteFailureAudit, false);
  assert.equal((await one("select count(*)::int as n from rock.audit_event where action = 'contact.reanonymize'")).n, auditBeforeReinspectMismatch);
  assert.equal((await one('select note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [deal1, ct1])).note, '別文面メモ');

  // CHANGE_SET_MISMATCH (apply: true) -> rolls back and records failure audit
  const mismatchSetDb = {
    ...db.app!,
    write: (fn: (q: any) => Promise<any>) => db.app!.write((q) => fn(async (sql: string, params?: any[]) => {
      const res = await q(sql, params);
      if (sql.includes('update rock.deal_contact_role') && sql.includes('returning r.id, r.deal_id')) {
        return { ...res, rows: [], rowCount: 0 };
      }
      return res;
    })),
  };
  const changeSetFail = await runContactReanonymize(mismatchSetDb, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV);
  assert.equal(changeSetFail.ok, false);
  assert.equal(changeSetFail.errorCode, 'CHANGE_SET_MISMATCH');
  assert.equal(changeSetFail.wroteFailureAudit, true);
  assert.equal((await one('select note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [deal1, ct1])).note, '別文面メモ');

  // Default dry-run (apply: false) changes nothing
  const dryRun = await runContactReanonymize(db.app!, CFG, { ...baseOpts, apply: false }, SYNTHETIC_ENV);
  assert.equal(dryRun.ok, true);
  assert.equal(dryRun.applied, false);
  assert.equal((await one('select note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [deal1, ct1])).note, '別文面メモ');

  // Approved apply succeeds: clears note/primary, rotates deal token only, keeps deal version/updated_at/touched_at, logs audit without PII
  const dBefore = await one('select version, updated_at, touched_at, contact_roles_token from rock.deal where id = $1', [deal1]);
  const applied = await runContactReanonymize(db.app!, CFG, { ...baseOpts, apply: true }, SYNTHETIC_ENV);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.applied, true);
  const dAfter = await one('select version, updated_at, touched_at, contact_roles_token from rock.deal where id = $1', [deal1]);
  assert.notEqual(dAfter.contact_roles_token, dBefore.contact_roles_token);
  assert.equal(dAfter.version, dBefore.version);
  assert.equal(new Date(dAfter.updated_at).getTime(), new Date(dBefore.updated_at).getTime());
  assert.equal(new Date(dAfter.touched_at).getTime(), new Date(dBefore.touched_at).getTime());
  const roleAfter = await one('select role, is_primary, note from rock.deal_contact_role where deal_id = $1 and contact_id = $2', [deal1, ct1]);
  assert.deepEqual([roleAfter.role, roleAfter.is_primary, roleAfter.note], ['evaluator', false, '']);

  const succAudit = await one("select detail from rock.audit_event where action = 'contact.reanonymize' and outcome = 'success' order by id desc limit 1");
  assert.equal(succAudit.detail.approvalId, 'APR-PRC-001');
  assert.equal(succAudit.detail.fingerprint, fp2);
  assert.equal(JSON.stringify(succAudit.detail).includes('別文面メモ'), false);

  // Clean up: second tenant still has its dirty row until explicitly remediated
  const finalInsp = await inspectAnonymizedContacts(db.app!, CFG, { allTenants: true });
  assert.equal(finalInsp.verified, true);
  assert.equal(finalInsp.tenants.find((t) => t.tenantId === TENANT.toLowerCase())!.counts.contacts, 0);
  assert.equal(finalInsp.tenants.find((t) => t.tenantId === secondTenant)!.counts.contacts, 1);
  } finally {
    await db.write(async (q) => {
      await q(
        "update rock.contact set name = '匿名化済み担当者', title = '', department = '', email = '', phone = '', mobile = '', custom = '{}'::jsonb, is_primary = false where id = $1",
        [secondCt],
      );
      await q('alter table rock.contact validate constraint contact_anonymized_invariants');
    });
    const validated = await one(
      "select convalidated from pg_constraint where conrelid = 'rock.contact'::regclass and conname = 'contact_anonymized_invariants'",
    );
    assert.equal(validated?.convalidated, true, 'contact_anonymized_invariants must be validated after test 6.5');
  }
});

test('retention serializes PUT /retention and POST /retention/run via advisory lock and coordinates lock wait with stage change', async () => {
  const db2 = openDb(DB);
  try {
    const acc = await newAccount('PRC同時実行商社', USER.aoki);
    const ctLock = await idOf(
      "insert into rock.contact (tenant_id, account_id, owner_id, name, email, updated_at, created_at) values ($1,$2,$3,'ロック待機担当','lock@example.test',now()-interval '1300 days',now()-interval '1300 days') returning id",
      [TENANT, acc, USER.aoki],
    );
    const dealLock = await idOf(
      "insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, primary_contact_id, stage_since, created_at, updated_at) values ($1,$2,$3,'ロック待機商談','won',1000,'2024-06-01',$4,now()-interval '1200 days',now()-interval '1300 days',now()-interval '1200 days') returning id",
      [TENANT, acc, USER.aoki, ctLock],
    );
    const pBefore = await call(USER.director, 'GET', '/retention');
    assert.equal(pBefore.status, 200);

    // 1. Hold advisory lock on db2 while PUT /retention AND POST /retention/run wait (verified via pg_blocking_pids on holder backend PID)
    let releaseAdv!: () => void;
    const advGate = new Promise<void>((res) => { releaseAdv = res; });
    let markHeld!: (pid: number) => void;
    const heldPromise = new Promise<number>((res) => { markHeld = res; });
    const advTx = db2.write(async (q) => {
      const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      await q("select pg_advisory_xact_lock(hashtext('rock:retention_policy'), hashtext($1))", [TENANT]);
      markHeld(pid);
      await advGate;
    });
    let putPromise: ReturnType<typeof call> | undefined;
    try {
      const holderPid = await heldPromise;
      putPromise = call(USER.director, 'PUT', '/retention', {
        policy: { ...pBefore.body.policy, dealArchiveDays: 720 },
      });
      let waitingPut = 0;
      for (let i = 0; i < 40; i += 1) {
        waitingPut = (await one(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)) and wait_event = 'advisory'",
          [holderPid],
        )).n;
        if (waitingPut >= 1) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(waitingPut >= 1, 'PUT /retention must be blocked by the retention advisory lock holder PID');
    } finally {
      releaseAdv();
      await advTx.catch(() => {});
    }
    const putRes = await putPromise!;
    assert.equal(putRes.status, 200, JSON.stringify(putRes.body));

    // Also verify POST /retention/run itself waits on the same tenant advisory lock holder PID
    let releaseAdvRun!: () => void;
    const advRunGate = new Promise<void>((res) => { releaseAdvRun = res; });
    let markRunHeld!: (pid: number) => void;
    const runHeldPromise = new Promise<number>((res) => { markRunHeld = res; });
    const advRunTx = db2.write(async (q) => {
      const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      await q("select pg_advisory_xact_lock(hashtext('rock:retention_policy'), hashtext($1))", [TENANT]);
      markRunHeld(pid);
      await advRunGate;
    });
    let staleRunPromise: ReturnType<typeof call> | undefined;
    try {
      const runHolderPid = await runHeldPromise;
      staleRunPromise = call(USER.director, 'POST', '/retention/run', {
        confirm: true,
        kinds: ['deals', 'contacts'],
        confirmedKinds: ['deals', 'contacts'],
        confirmedPolicy: pBefore.body.policy,
        confirmedContacts: 10,
      });
      let waitingRun = 0;
      for (let i = 0; i < 40; i += 1) {
        waitingRun = (await one(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)) and wait_event = 'advisory'",
          [runHolderPid],
        )).n;
        if (waitingRun >= 1) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(waitingRun >= 1, 'POST /retention/run must be blocked by the retention advisory lock holder PID');
    } finally {
      releaseAdvRun();
      await advRunTx.catch(() => {});
    }
    const staleRun = await staleRunPromise!;
    assert.deepEqual([staleRun.status, staleRun.body.code], [409, 'RETENTION_CONFLICT']);

    // 2. Real row-lock wait: hold FOR UPDATE on ctLock in db2 while stage change waits on FOR KEY SHARE (verified via pg_blocking_pids)
    let releaseCt!: () => void;
    const ctGate = new Promise<void>((res) => { releaseCt = res; });
    let markCtHeld!: (pid: number) => void;
    const ctHeldPromise = new Promise<number>((res) => { markCtHeld = res; });
    const dealVer = (await one('select version from rock.deal where id = $1', [dealLock])).version;
    const ctTx = db2.write(async (q) => {
      const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
      await q('select id from rock.contact where id = $1 for update', [ctLock]);
      markCtHeld(pid);
      await ctGate;
    });
    let stagePromise: ReturnType<typeof call> | undefined;
    try {
      const ctHolderPid = await ctHeldPromise;
      stagePromise = call(USER.aoki, 'PATCH', `/deals/${dealLock}`, {
        version: dealVer,
        stage: 'proposal',
      });
      let waitingStage = 0;
      for (let i = 0; i < 40; i += 1) {
        waitingStage = (await one(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid)) and wait_event in ('transactionid', 'tuple')",
          [ctHolderPid],
        )).n;
        if (waitingStage >= 1) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(waitingStage >= 1, 'stage change must be blocked by FOR UPDATE holder PID on unchanged primary contact');
    } finally {
      releaseCt();
      await ctTx.catch(() => {});
    }
    const stageRes = await stagePromise!;
    assert.equal(stageRes.status, 200, JSON.stringify(stageRes.body));
  } finally {
    await db2.close();
  }
});
