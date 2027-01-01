import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { invalidateTenantPolicy } from '../src/authz.ts';
import { ensureTenantPolicyLoaded } from '../src/modules/access-policy.ts';
import { HttpError } from '../src/access.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_access_policy_dyn';
process.env.ROCK_DB = DB;
enableSyntheticTestPolicy();

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);
});

after(async () => {
  invalidateTenantPolicy(TENANT);
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-rock-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('dynamic access policy prevents admin lockout/escalation, rotates epoch, enforces restrictions live, and audits changes', async () => {
  // Non-admin denied.
  assert.equal((await api(USER.aoki, 'GET', '/admin/access-policy')).status, 403);
  assert.equal((await api(USER.east, 'PUT', '/admin/access-policy', { expectedRevision: 1, overrides: {} })).status, 403);

  const initial = await api(USER.director, 'GET', '/admin/access-policy');
  assert.equal(initial.status, 200);
  assert.equal(initial.body.policyRevision, 1);
  assert.equal(initial.body.adminImmutable, true);

  // Admin lockout prevented.
  const lockout = await api(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: 1,
    overrides: { admin: { denyActions: { Deal: ['read'] } } },
  });
  assert.equal(lockout.status, 422);
  assert.equal(lockout.body.code, 'ADMIN_LOCKOUT_PREVENTED');

  // Escalation keys rejected.
  const esc = await api(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: 1,
    overrides: { rep: { grantActions: { Quote: ['approve'] } } },
  });
  assert.equal(esc.status, 422);
  assert.equal(esc.body.code, 'PRIVILEGE_ESCALATION_DENIED');

  // Out-of-scope action (`read`) and non-enforced field rejected.
  assert.equal((await api(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: 1,
    overrides: { rep: { denyActions: { Deal: ['read'] } } },
  })).status, 422);

  // Concurrent first PUT/PUT (0 rows before lock): exactly one succeeds (200) and one gets 409 POLICY_CONFLICT.
  const [raceA, raceB] = await Promise.all([
    api(USER.director, 'PUT', '/admin/access-policy', {
      expectedRevision: 1,
      overrides: {
        rep: { denyActions: { Deal: ['create'] } },
        manager: { denyActions: { Deal: ['create'] }, denyFields: { Deal: ['management_note'] } },
      },
    }),
    api(USER.director, 'PUT', '/admin/access-policy', {
      expectedRevision: 1,
      overrides: {
        rep: { denyActions: { Deal: ['create'] } },
        manager: { denyActions: { Deal: ['create'] }, denyFields: { Deal: ['management_note'] } },
      },
    }),
  ]);
  const statuses = [raceA.status, raceB.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const updated = raceA.status === 200 ? raceA : raceB;
  const conflict = raceA.status === 409 ? raceA : raceB;
  assert.equal(updated.body.policyRevision, 2);
  assert.ok(updated.body.accessEpoch.startsWith('rock-access-v2-'));
  assert.equal(conflict.body.code, 'POLICY_CONFLICT');

  // Immediate enforcement on /me capabilities and Deal creation for rep AND manager (additive roles must not bypass).
  const repMe = await api(USER.aoki, 'GET', '/me');
  assert.equal(repMe.status, 200);
  assert.equal(repMe.body.capabilities.Deal.create, false);
  const deniedCreate = await api(USER.aoki, 'POST', '/deals', { name: 'Blocked Deal' });
  assert.equal(deniedCreate.status, 403);

  const mgrDeniedCreate = await api(USER.east, 'POST', '/deals', { name: 'Blocked Mgr Deal' });
  assert.equal(mgrDeniedCreate.status, 403);
  const aokiDeal = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select id from rock.deal where tenant_id = $1 and owner_id = $2 and archived_at is null limit 1',
    [TENANT, USER.aoki],
  )))).rows[0];
  assert.ok(aokiDeal);
  const mgrReadDeal = await api(USER.east, 'GET', `/deals/${aokiDeal.id}`);
  assert.equal(mgrReadDeal.status, 200);
  assert.equal('management_note' in mgrReadDeal.body, false, 'manager management_note must be stripped');

  // Lead conversion enforces destination Deal.create permission.
  const leadCreated = await api(USER.aoki, 'POST', '/leads', { companyName: '変換テスト社', source: 'web' });
  assert.equal(leadCreated.status, 201);
  const convertDenied = await api(USER.aoki, 'POST', `/leads/${leadCreated.body.id}/convert`, {});
  assert.equal(convertDenied.status, 403);

  // CSV imports enforce dynamic denyActions on Deal.create.
  const importDenied = await api(USER.east, 'POST', '/imports/deals', {
    csv: 'name,accountName,stage,amount,closeDate\nBlocked CSV,Acme,contact,1000,2026-12-31',
    dryRun: true,
  });
  assert.equal(importDenied.status, 403);

  // Admin retains full Deal.create capability.
  const adminMe = await api(USER.director, 'GET', '/me');
  assert.equal(adminMe.body.capabilities.Deal.create, true);

  // Simulate process restart cache eviction -> policy reloads from DB.
  invalidateTenantPolicy(TENANT);
  const repMeAfterEvict = await api(USER.aoki, 'GET', '/me');
  assert.equal(repMeAfterEvict.body.capabilities.Deal.create, false);

  // Public API Bearer token loads policy from DB even after cache eviction.
  const prevPubApi = process.env.ROCK_PUBLIC_API_ENABLED;
  const prevMcp = process.env.ROCK_MCP_ENABLED;
  process.env.ROCK_PUBLIC_API_ENABLED = 'true';
  process.env.ROCK_MCP_ENABLED = 'true';
  try {
    const tokRes = await api(USER.director, 'POST', '/tokens', { name: 'policy-test', userId: USER.aoki, scopes: ['api:read', 'api:write'], expiresInDays: 7 });
    assert.equal(tokRes.status, 201);
    invalidateTenantPolicy(TENANT);
    const pubDenied = await app.request('/api/v1/deals', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${tokRes.body.token}` },
      body: JSON.stringify({ name: 'Blocked Via Public API' }),
    });
    assert.equal(pubDenied.status, 403);
  } finally {
    if (prevPubApi === undefined) delete process.env.ROCK_PUBLIC_API_ENABLED;
    else process.env.ROCK_PUBLIC_API_ENABLED = prevPubApi;
    if (prevMcp === undefined) delete process.env.ROCK_MCP_ENABLED;
    else process.env.ROCK_MCP_ENABLED = prevMcp;
  }

  // DB failure in ensureTenantPolicyLoaded must fail closed with 503.
  const brokenDb = { read: async () => { throw new Error('db down'); } } as any;
  await assert.rejects(
    () => ensureTenantPolicyLoaded(brokenDb, TENANT),
    (e: unknown) => e instanceof HttpError && e.status === 503 && e.code === 'ACCESS_POLICY_UNAVAILABLE',
  );

  // Reset restores defaults and rotates revision + epoch again.
  const reset = await api(USER.director, 'POST', '/admin/access-policy/reset', { expectedRevision: 2 });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.policyRevision, 3);
  assert.notEqual(reset.body.accessEpoch, updated.body.accessEpoch);
  const repMeRestored = await api(USER.aoki, 'GET', '/me');
  assert.equal(repMeRestored.body.capabilities.Deal.create, true);

  // Dynamic field denials apply to CSV imports and lead conversion.
  const fieldDeny = await api(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: 3,
    overrides: {
      manager: { denyFields: { Contact: ['email'] } },
      rep: { denyFields: { Contact: ['email'], Deal: ['primary_contact_id'] } },
    },
  });
  assert.equal(fieldDeny.status, 200);
  const existingAcct = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select name from rock.account where tenant_id = $1 and archived_at is null limit 1',
    [TENANT],
  )))).rows[0];
  assert.ok(existingAcct);
  const importFieldDenied = await api(USER.east, 'POST', '/imports/contacts', {
    csv: `accountName,name,email\n${existingAcct.name},Deny Email User,blocked@example.com`,
    dryRun: true,
  });
  assert.equal(importFieldDenied.status, 403);
  assert.equal(importFieldDenied.body.code, 'FIELD_NOT_ALLOWED');

  const leadWithEmail = await api(USER.aoki, 'POST', '/leads', { companyName: 'メール拒否社', email: 'lead@example.com', source: 'web' });
  assert.equal(leadWithEmail.status, 201);
  const convertEmailDenied = await api(USER.aoki, 'POST', `/leads/${leadWithEmail.body.id}/convert`, {});
  assert.equal(convertEmailDenied.status, 403);
  assert.equal(convertEmailDenied.body.code, 'FIELD_NOT_ALLOWED');

  const leadNoEmail = await api(USER.aoki, 'POST', '/leads', { companyName: '連絡先非リンク社', source: 'web' });
  assert.equal(leadNoEmail.status, 201);
  const convertNoPrimary = await api(USER.aoki, 'POST', `/leads/${leadNoEmail.body.id}/convert`, {});
  assert.equal(convertNoPrimary.status, 201);
  assert.equal(convertNoPrimary.body.deal.primary_contact_id ?? null, null);

  // Secondary reads (deal contacts & duplicates) strip denied Contact.email; merge rejects denied field fill.
  const acctRow = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select id from rock.account where tenant_id = $1 and archived_at is null limit 1',
    [TENANT],
  )))).rows[0];
  const dupEmail = 'dup-mask@example.com';
  const c1 = await api(USER.director, 'POST', '/contacts', { accountId: acctRow.id, name: '連絡先1', email: '', ownerId: USER.east });
  const c2 = await api(USER.director, 'POST', '/contacts', { accountId: acctRow.id, name: '連絡先2', email: dupEmail, ownerId: USER.east });
  const c3 = await api(USER.director, 'POST', '/contacts', { accountId: acctRow.id, name: '連絡先3', email: dupEmail, ownerId: USER.east });
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);
  assert.equal(c3.status, 201);
  const dirRoles = await api(USER.director, 'GET', `/deals/${aokiDeal.id}/contacts`);
  const addRole = await api(USER.director, 'POST', `/deals/${aokiDeal.id}/contacts`, {
    contactId: c2.body.id, role: 'champion', contactRolesToken: dirRoles.body.contactRolesToken,
  });
  assert.equal(addRole.status, 201);
  const mgrRoles = await api(USER.east, 'GET', `/deals/${aokiDeal.id}/contacts`);
  assert.equal(mgrRoles.status, 200);
  const maskedRole = mgrRoles.body.items.find((r: any) => r.contactId === c2.body.id);
  assert.ok(maskedRole);
  assert.equal('contactEmail' in maskedRole, false, 'denied Contact.email must be omitted in deal contacts response');

  const mgrDups = await api(USER.east, 'GET', '/duplicates');
  assert.equal(mgrDups.status, 200);
  assert.equal(
    mgrDups.body.groups.some((g: any) => g.entity === 'contact' && g.match === 'email'),
    false,
    'denied Contact.email must not produce email duplicate group keys',
  );

  const mgrMergeDenied = await api(USER.east, 'POST', '/duplicates/merge', {
    entity: 'contact',
    primaryId: c1.body.id,
    duplicateIds: [c2.body.id],
  });
  assert.equal(mgrMergeDenied.status, 403);
  assert.equal(mgrMergeDenied.body.code, 'FIELD_NOT_ALLOWED');

  // Insights (/review & /reports) strip denied Deal.next_step / Deal.lost_reason; /me exposes dealCreateFields.
  const denyDealFields = await api(USER.director, 'PUT', '/admin/access-policy', {
    expectedRevision: 4,
    overrides: {
      rep: { denyFields: { Deal: ['next_step', 'lost_reason'], Contact: ['email'] } },
      manager: { denyFields: { Deal: ['next_step', 'lost_reason'] } },
    },
  });
  assert.equal(denyDealFields.status, 200);
  const reviewMasked = await api(USER.east, 'GET', '/review');
  assert.equal(reviewMasked.status, 200);
  assert.ok(reviewMasked.body.items.length > 0);
  assert.equal(reviewMasked.body.items.every((it: any) => !('next_step' in it)), true, 'denied Deal.next_step must be omitted from /review');
  const reportsMasked = await api(USER.east, 'GET', '/reports');
  assert.equal(reportsMasked.status, 200);
  assert.deepEqual(reportsMasked.body.lossReasons, [], 'denied Deal.lost_reason must not leak via /reports lossReasons');
  const repMeFields = await api(USER.aoki, 'GET', '/me');
  assert.equal(repMeFields.status, 200);
  assert.equal(repMeFields.body.dealCreateFields.includes('next_step'), false);
  assert.equal(repMeFields.body.dealUpdateFields.includes('next_step'), false);
  assert.equal(repMeFields.body.dealUpdateFields.includes('lost_reason'), false);
  assert.equal(repMeFields.body.contactCreateFields.includes('email'), false);
  assert.equal(repMeFields.body.contactUpdateFields.includes('email'), false);

  // Audit entries recorded (initial update, reset, fieldDeny, denyDealFields).
  const auditCnt = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action in ('access_policy.update', 'access_policy.reset') and outcome = 'success'",
    [TENANT],
  )))).rows[0]?.n ?? 0;
  assert.equal(auditCnt, 4);
});
