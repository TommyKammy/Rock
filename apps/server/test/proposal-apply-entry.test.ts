import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { createSession } from '../src/request-auth.ts';
import { cookieHeader, readJsonSafe } from './helpers/http.ts';
import { clearTestPolicyEnv, enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_proposal_apply_entry';
process.env.ROCK_DB = DB;
const PROPOSALS = 'ROCK_P0_3_PROPOSALS_ENABLED';
const APPLY = 'ROCK_P0_3_APPLY_ENABLED';
const LEGACY = 'ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED';
const ORIGIN = 'http://127.0.0.1:8790';
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;

before(async () => {
  for (const k of [PROPOSALS, APPLY, LEGACY, 'ROCK_AUTH_MODE', 'ROCK_PUBLIC_URL']) delete process.env[k];
  enableSyntheticTestPolicy(); await setup(DB, true); db = openDb(DB); app = createApp(db);
});
after(async () => {
  for (const k of [PROPOSALS, APPLY, LEGACY, 'ROCK_AUTH_MODE', 'ROCK_PUBLIC_URL']) delete process.env[k];
  clearTestPolicyEnv(); await db.close();
});

async function request(method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...headers }, body });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const latestApplyAudit = async () => (await db.read((q) => q("select actor_id, object_type, object_id, outcome, detail from rock.audit_event where action='ai_proposal.apply' order by id desc limit 1"))).rows[0];
const applyAuditCount = async () => Number((await db.read((q) => q("select count(*)::int as n from rock.audit_event where action='ai_proposal.apply'"))).rows[0].n);
const adminId = USER.director;
async function enableControl(): Promise<void> {
  await db.write((q) => q("insert into rock.ai_proposal_control (tenant_id, enabled, updated_by, reason_code) values ($1,true,$2,'WP4_TEST') on conflict (tenant_id) do update set enabled=true, stop_kind=null, stopped_by=null, stopped_at=null, incident_ref=null, reason_code='WP4_TEST', updated_by=$2, updated_at=clock_timestamp()", [TENANT, adminId]));
}

test('WP4/D35/D41/D6/M4: apply entry returns fixed codes, audits authenticated refusals only, requires SSO session, exact Origin, legacy OFF, valid synthetic declaration and enabled tenant control', async () => {
  const id = randomUUID();
  // Default-off flags: no cookie/dev header -> auth middleware rejects before the route and writes no apply denial audit.
  assert.equal(await applyAuditCount(), 0);
  const anon = await request('POST', '/proposals/' + id + '/apply', {}, '{}');
  assert.equal(anon.status, 401, anon.text); assert.equal(await applyAuditCount(), 0, 'unauthenticated flag-off attempt is not audited as an apply denial');

  // Authenticated (dev header) attempts with flags OFF are 409 fixed codes, even for a malformed ID/body, and are audited with fixed-code-only detail.
  const offBoth = await request('POST', '/proposals/not-a-uuid/apply', { 'x-rock-user': USER.aoki }, '{not json');
  assert.equal(offBoth.status, 409, offBoth.text); assert.equal(offBoth.body.code, 'PROPOSALS_ENV_DISABLED');
  let a = await latestApplyAudit(); assert.equal(a.actor_id, USER.aoki); assert.equal(a.object_type, 'ai_proposal'); assert.equal(a.object_id, ''); assert.equal(a.outcome, 'denied'); assert.deepEqual(a.detail, { reason: 'PROPOSALS_ENV_DISABLED' });
  process.env[PROPOSALS] = 'true';
  const applyOff = await request('POST', '/proposals/' + id + '/apply', { 'x-rock-user': USER.aoki }, '{}');
  assert.equal(applyOff.status, 409, applyOff.text); assert.equal(applyOff.body.code, 'APPLY_DISABLED');
  a = await latestApplyAudit(); assert.equal(a.actor_id, USER.aoki); assert.equal(a.object_id, id); assert.deepEqual(a.detail, { reason: 'APPLY_DISABLED' });
  // Existing proposal availability remains reachable while only the apply flag is OFF.
  const avail = await request('GET', '/proposals/availability', { 'x-rock-user': USER.aoki }); assert.equal(avail.status, 200, avail.text);
  // Non-canonical flag values do not enable apply: exact "true" only.
  for (const bad of ['TRUE', '1', 'true ']) { process.env[APPLY] = bad; const r = await request('POST', '/proposals/' + id + '/apply', { 'x-rock-user': USER.aoki }, '{}'); assert.equal(r.status, 409); assert.equal(r.body.code, 'APPLY_DISABLED'); }
  process.env[APPLY] = 'true';

  // Both flags ON but dev header: never accepted as a human confirmation session.
  const devAuth = await request('POST', '/proposals/' + id + '/apply', { 'x-rock-user': USER.aoki }, '{}');
  assert.equal(devAuth.status, 403, devAuth.text); assert.equal(devAuth.body.code, 'SSO_SESSION_REQUIRED');
  a = await latestApplyAudit(); assert.equal(a.actor_id, USER.aoki); assert.deepEqual(a.detail, { reason: 'SSO_SESSION_REQUIRED' });
  const bearerWithDev = await request('POST', '/proposals/' + id + '/apply', { 'x-rock-user': USER.aoki, authorization: 'Bearer rock_pat_dummy.token' }, '{}');
  assert.equal(bearerWithDev.status, 403, bearerWithDev.text); assert.equal(bearerWithDev.body.code, 'API_TOKEN_NOT_ALLOWED');
  a = await latestApplyAudit(); assert.deepEqual(a.detail, { reason: 'API_TOKEN_NOT_ALLOWED' });

  // Switch the process into SSO mode and create a real opaque OIDC session for the human user.
  process.env.ROCK_AUTH_MODE = 'sso'; process.env.ROCK_PUBLIC_URL = ORIGIN;
  const session = await db.write((q) => createSession(q, { tenantId: TENANT, userId: USER.aoki, authMethod: 'oidc', provider: 'wp4-test' }));
  const cookie = { cookie: cookieHeader(session.token) };
  const bearerOnly = await request('POST', '/proposals/' + id + '/apply', { authorization: 'Bearer rock_pat_dummy.token', origin: ORIGIN }, '{}');
  assert.equal(bearerOnly.status, 401, bearerOnly.text); assert.equal((await latestApplyAudit()).detail.reason, 'API_TOKEN_NOT_ALLOWED', 'no new apply audit for unauthenticated bearer-only attempt');
  const devIgnoredInSso = await request('POST', '/proposals/' + id + '/apply', { 'x-rock-user': USER.aoki, origin: ORIGIN }, '{}');
  assert.equal(devIgnoredInSso.status, 401, devIgnoredInSso.text);

  // X-Rock-CSRF alone is not accepted for apply: Origin must be present and exactly equal to the public origin.
  const noOrigin = await request('POST', '/proposals/' + id + '/apply', { ...cookie, 'x-rock-csrf': '1' }, '{}');
  assert.equal(noOrigin.status, 403, noOrigin.text); assert.equal(noOrigin.body.code, 'ORIGIN_REQUIRED');
  a = await latestApplyAudit(); assert.equal(a.actor_id, USER.aoki); assert.deepEqual(a.detail, { reason: 'ORIGIN_REQUIRED' });
  for (const badOrigin of ['http://evil.example', ORIGIN + '/', ORIGIN + '/path', 'http://127.0.0.1:8791', 'null']) {
    const r = await request('POST', '/proposals/' + id + '/apply', { ...cookie, 'x-rock-csrf': '1', origin: badOrigin }, '{}');
    assert.equal(r.status, 403, badOrigin + ': ' + r.text);
  }
  // Exact Origin passes auth/entry, then the legacy flag blocks apply even when both new flags are ON.
  process.env[LEGACY] = 'true';
  const legacyOn = await request('POST', '/proposals/' + id + '/apply', { ...cookie, origin: ORIGIN }, '{}');
  assert.equal(legacyOn.status, 409, legacyOn.text); assert.equal(legacyOn.body.code, 'LEGACY_ASSISTANT_ENABLED');
  a = await latestApplyAudit(); assert.deepEqual(a.detail, { reason: 'LEGACY_ASSISTANT_ENABLED' });
  delete process.env[LEGACY];

  // A missing, invalid or expired synthetic-only declaration is rejected on every apply request.
  process.env.ROCK_SYNTHETIC_ONLY_EXPIRES_AT = '2000-01-01T00:00:00Z';
  const badSynth = await request('POST', '/proposals/' + id + '/apply', { ...cookie, origin: ORIGIN }, '{}');
  assert.equal(badSynth.status, 403, badSynth.text); assert.equal(badSynth.body.code, 'SYNTHETIC_ONLY_REQUIRED');
  a = await latestApplyAudit(); assert.deepEqual(a.detail, { reason: 'SYNTHETIC_ONLY_REQUIRED' });
  enableSyntheticTestPolicy();

  // Tenant control is default OFF; the stopped tenant gets the fixed 409 and a denial audit.
  const stopped = await request('POST', '/proposals/' + id + '/apply', { ...cookie, origin: ORIGIN }, '{"idempotencyKey":"x"}');
  assert.equal(stopped.status, 409, stopped.text); assert.equal(stopped.body.code, 'PROPOSALS_TENANT_DISABLED');
  a = await latestApplyAudit(); assert.equal(a.object_id, id); assert.deepEqual(a.detail, { reason: 'PROPOSALS_TENANT_DISABLED' });
  await enableControl();

  // Passing every WP4 entry guard reaches the WP4 placeholder only: always 409 APPLY_NOT_IMPLEMENTED, no body parse, no writes, no apply denial audit.
  const dealBefore = (await db.read((q) => q('select id, version, next_step, next_step_due_date from rock.deal where tenant_id=$1 and owner_id=$2 order by id limit 1', [TENANT, USER.aoki]))).rows[0];
  const countsBefore = (await db.read((q) => q("select (select count(*) from rock.task)::int as tasks, (select count(*) from rock.outbox_event)::int as outbox, (select count(*) from rock.ai_change_proposal)::int as proposals, (select count(*) from rock.ai_proposal_apply)::int as applies"))).rows[0];
  const auditsBefore = await applyAuditCount();
  const placeholder = await request('POST', '/proposals/' + id + '/apply', { ...cookie, origin: ORIGIN }, '{not json');
  assert.equal(placeholder.status, 409, placeholder.text); assert.equal(placeholder.body.code, 'APPLY_NOT_IMPLEMENTED');
  assert.equal(await applyAuditCount(), auditsBefore, 'placeholder is not a policy denial');
  const dealAfter = (await db.read((q) => q('select id, version, next_step, next_step_due_date from rock.deal where tenant_id=$1 and owner_id=$2 order by id limit 1', [TENANT, USER.aoki]))).rows[0];
  assert.deepEqual(dealAfter, dealBefore);
  const countsAfter = (await db.read((q) => q("select (select count(*) from rock.task)::int as tasks, (select count(*) from rock.outbox_event)::int as outbox, (select count(*) from rock.ai_change_proposal)::int as proposals, (select count(*) from rock.ai_proposal_apply)::int as applies"))).rows[0];
  assert.deepEqual(countsAfter, countsBefore);
  // A valid SSO session with an API-token Authorization header is still refused.
  const bearerWithSession = await request('POST', '/proposals/' + id + '/apply', { ...cookie, origin: ORIGIN, authorization: 'Bearer rock_pat_dummy.token' }, '{}');
  assert.equal(bearerWithSession.status, 403, bearerWithSession.text); assert.equal(bearerWithSession.body.code, 'API_TOKEN_NOT_ALLOWED');
});
