import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { createSession } from '../src/request-auth.ts';
import { cookieHeader } from './helpers/http.ts';
import { startLocalLiteLlmServer, type StartedLocalLiteLlm } from '../src/litellm-local.ts';
import { enableSyntheticTestPolicy, clearTestPolicyEnv } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_ai_external_toggle';
const ADMIN_KEY = 'sk-toggle-test-admin-key';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>; let local: StartedLocalLiteLlm;

before(async () => {
  // Deliberately env OFF: the WebUI admin toggle must still be able to enable external AI in a valid synthetic-only environment.
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
  await setup(DB, true); db = openDb(DB); app = createApp(db);
  local = await startLocalLiteLlmServer({ port: 0, adminKey: ADMIN_KEY, seedDemoData: false });
});
after(async () => {
  clearTestPolicyEnv();
  await db.close(); await local.close();
});

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const res = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, text };
}
const ok = async (user: string, method: string, path: string, body?: unknown) => { const res = await call(user, method, path, body); assert.equal(res.status, 200, method + ' ' + path + ' -> ' + res.status + ' ' + res.text); return res.body; };
const chat = (user: string, content: string) => call(user, 'POST', '/ai-assistant/chat', { messages: [{ role: 'user', content }] });
const setEnv = (patch: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
const deferred = <T = void>() => { let resolve!: (value: T | PromiseLike<T>) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
async function waitForBlockedBy(blockerPid: number, minCount = 1, timeoutMs = 4000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const n = Number((await db.read((q) => q(
      'select count(*)::int as n from pg_stat_activity where datname = current_database() and $1 = any(pg_blocking_pids(pid))',
      [blockerPid],
    ))).rows[0].n);
    if (n >= minCount) return;
    await delay(15);
  }
  throw new Error(`timed out waiting for ${minCount} session(s) blocked by pid ${blockerPid}`);
}

test('external AI WebUI toggle: initial concurrent updates contend on empty table and record accurate previousOverride audit chain (M2/M4-R/N3)', async () => {
  assert.equal((await db.read((q) => q('select id from rock.ai_environment_control where id=1'))).rows.length, 0, 'table must be empty before M2 test');
  // Hold an uncommitted INSERT (id=1) so both concurrent PUTs genuinely block on this exact backend PID before tx0 rolls back.
  const inserted = deferred<number>(); const rollback = deferred<void>();
  const sentinel = new Error('rollback_initial_lock_holder');
  const holder = db.write(async (q) => {
    await q('insert into rock.ai_environment_control (id) values (1)');
    const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
    inserted.resolve(pid);
    await rollback.promise;
    throw sentinel;
  }).catch((e) => { if (e !== sentinel) throw e; });
  let p1: Promise<{ status: number; body: any; text: string }> | undefined;
  let p2: Promise<{ status: number; body: any; text: string }> | undefined;
  let r1: { status: number; body: any; text: string };
  let r2: { status: number; body: any; text: string };
  try {
    const blockerPid = await Promise.race([
      inserted.promise,
      holder.then(() => { throw new Error('holder exited before inserting initial row'); }),
    ]);
    p1 = call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
    p2 = call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
    await waitForBlockedBy(blockerPid, 2);
    rollback.resolve();
    [, r1, r2] = await Promise.all([holder, p1, p2]);
  } finally {
    rollback.resolve();
    await Promise.allSettled([holder, ...(p1 ? [p1] : []), ...(p2 ? [p2] : [])]);
  }
  assert.equal(r1.status, 200, r1.text); assert.equal(r2.status, 200, r2.text);
  const audits = (await db.read((q) => q("select action, detail from rock.audit_event where action in ('ai_policy.external_ai_enabled','ai_policy.external_ai_disabled') and outcome='success' order by id asc"))).rows as any[];
  assert.equal(audits.length, 2, 'two serialized toggle audits expected');
  assert.equal(audits[0].detail.previousOverride, null, 'first serialized update saw initial NULL override');
  assert.equal(audits[1].detail.previousOverride, audits[0].detail.enabled, 'second serialized update saw the first committed override');
  // Reset back to NULL override for the subsequent default-OFF test assertions.
  await db.write((q) => q('update rock.ai_environment_control set external_ai_enabled = null, updated_at = now() where id = 1'));
});

test('external AI WebUI toggle: admin-only, validated, error codes, persisted, audited, env override and fail-closed environment gates', async () => {
  await ok(USER.director, 'PUT', '/ai-gateway/settings', { baseUrl: local.url, adminKey: ADMIN_KEY });
  await ok(USER.director, 'PUT', '/ai-gateway/assistant', { model: 'rock-fast' });

  // WebUI override is unset initially: env default (OFF) applies.
  const initial = await ok(USER.director, 'GET', '/ai-gateway/policy');
  assert.deepEqual([initial.policyStoreAvailable, initial.externalAiEnvEnabled, initial.externalAiOverride, initial.externalAiEnabled, initial.externalAiSource, initial.externalAiAllowed, initial.externalAiReason], [true, false, null, false, 'env', false, 'external_ai_disabled']);
  let status = await ok(USER.aoki, 'GET', '/ai-assistant/status');
  assert.deepEqual([status.available, status.reason], [false, 'policy_blocked']); assert.match(status.message, /外部AI送信が無効/);
  let blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text); assert.match(blocked.body.error, /外部AI送信が無効/);

  // Non-admin is denied (403 NOT_ADMIN) and audited; the override remains unset.
  const forbidden = await call(USER.aoki, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.equal(forbidden.status, 403, forbidden.text); assert.equal(forbidden.body.code, 'NOT_ADMIN');
  const deniedAudit = (await db.read((q) => q("select actor_id, action, outcome from rock.audit_event where action = 'ai_policy.external_ai_update' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.ok(deniedAudit); assert.equal(deniedAudit.actor_id, USER.aoki);
  const ctrlAfterForbidden = (await db.read((q) => q('select external_ai_enabled from rock.ai_environment_control where id=1'))).rows[0] as any;
  assert.equal(ctrlAfterForbidden?.external_ai_enabled ?? null, null);

  // Request body must be exactly {enabled: boolean}; malformed input returns 422 INVALID_VALUE and changes nothing.
  for (const body of [{}, { enabled: 'true' }, { enabled: 1 }, { enabled: true, extra: true }]) {
    const bad = await call(USER.director, 'PUT', '/ai-gateway/external-ai', body);
    assert.equal(bad.status, 422, JSON.stringify(body) + ' ' + bad.text); assert.equal(bad.body.code, 'INVALID_VALUE');
    assert.ok(typeof bad.body.error === 'string' && bad.body.error.length > 0);
  }
  assert.equal((await ok(USER.director, 'GET', '/ai-gateway/policy')).externalAiOverride, null);

  // Admin enables via WebUI even though env default is OFF -> persisted true, immediately effective for chat.
  const on = await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.deepEqual([on.policyStoreAvailable, on.externalAiEnvEnabled, on.externalAiOverride, on.externalAiEnabled, on.externalAiSource, on.externalAiAllowed, on.externalAiReason], [true, false, true, true, 'webui', true, 'allowed']);
  let row = (await db.read((q) => q('select external_ai_enabled from rock.ai_environment_control where id=1'))).rows[0] as any;
  assert.equal(row.external_ai_enabled, true);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.equal(status.available, true);
  const reply = await chat(USER.aoki, '今月の商談は？'); assert.equal(reply.status, 200, reply.text);
  const onAudit = (await db.read((q) => q("select actor_id, object_type, detail from rock.audit_event where action = 'ai_policy.external_ai_enabled' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.ok(onAudit); assert.equal(onAudit.actor_id, USER.director); assert.equal(onAudit.object_type, 'ai_environment_control');
  assert.deepEqual([onAudit.detail.scope, onAudit.detail.enabled, onAudit.detail.previousOverride, onAudit.detail.source], ['environment', true, null, 'webui']);
  assert.ok(!JSON.stringify(onAudit).includes(ADMIN_KEY));

  // Explicit WebUI OFF overrides even ROCK_EXTERNAL_AI_ENABLED=true; toggling is admin-audited and blocks new calls.
  setEnv({ ROCK_EXTERNAL_AI_ENABLED: 'true' });
  const off = await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  assert.deepEqual([off.externalAiEnvEnabled, off.externalAiOverride, off.externalAiEnabled, off.externalAiSource, off.externalAiAllowed, off.externalAiReason], [true, false, false, 'webui', false, 'external_ai_disabled']);
  row = (await db.read((q) => q('select external_ai_enabled from rock.ai_environment_control where id=1'))).rows[0] as any; assert.equal(row.external_ai_enabled, false);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.deepEqual([status.available, status.reason], [false, 'policy_blocked']);
  blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text);
  const offAudit = (await db.read((q) => q("select actor_id, detail from rock.audit_event where action = 'ai_policy.external_ai_disabled' and outcome = 'success' order by id desc limit 1"))).rows[0] as any;
  assert.ok(offAudit); assert.equal(offAudit.actor_id, USER.director); assert.deepEqual([offAudit.detail.enabled, offAudit.detail.previousOverride, offAudit.detail.source], [false, true, 'webui']);

  // H2: Emergency stop blocks NEW enable PUT (409 EMERGENCY_STOPPED + denied audit); OFF remains allowed; existing ON is preserved across stop/resume.
  setEnv({ ROCK_EXTERNAL_AI_ENABLED: 'false' });
  await ok(USER.director, 'POST', '/ai-gateway/emergency-stop');
  const stopOnDenied = await call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.equal(stopOnDenied.status, 409, stopOnDenied.text); assert.equal(stopOnDenied.body.code, 'EMERGENCY_STOPPED');
  const stopOnAudit = (await db.read((q) => q("select actor_id, outcome, detail from rock.audit_event where action = 'ai_policy.external_ai_update' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.equal(stopOnAudit.actor_id, USER.director); assert.equal(stopOnAudit.detail.reason, 'EMERGENCY_STOPPED');
  const resumedOff = await ok(USER.director, 'POST', '/ai-gateway/emergency-resume');
  assert.deepEqual([resumedOff.runtimeStopped, resumedOff.externalAiOverride, resumedOff.externalAiAllowed, resumedOff.externalAiReason], [false, false, false, 'external_ai_disabled']);

  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  const stopped = await ok(USER.director, 'POST', '/ai-gateway/emergency-stop');
  assert.deepEqual([stopped.runtimeStopped, stopped.externalAiOverride, stopped.externalAiAllowed, stopped.externalAiReason], [true, true, false, 'emergency_stopped']);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.match(status.message, /緊急停止/);
  const stopOffAllowed = await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  assert.deepEqual([stopOffAllowed.runtimeStopped, stopOffAllowed.externalAiOverride, stopOffAllowed.externalAiAllowed, stopOffAllowed.externalAiReason], [true, false, false, 'emergency_stopped']);
  await ok(USER.director, 'POST', '/ai-gateway/emergency-resume');
  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  await ok(USER.director, 'POST', '/ai-gateway/emergency-stop');
  const resumed = await ok(USER.director, 'POST', '/ai-gateway/emergency-resume');
  assert.deepEqual([resumed.runtimeStopped, resumed.externalAiOverride, resumed.externalAiAllowed, resumed.externalAiReason], [false, true, true, 'allowed']);
  assert.equal((await chat(USER.aoki, '今月の商談は？')).status, 200);

  // H2 concurrency: emergency-stop vs PUT enabled=true stay serialized and always end with gate denied.
  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  const [raceStop, raceOn] = await Promise.all([
    call(USER.director, 'POST', '/ai-gateway/emergency-stop'),
    call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true }),
  ]);
  assert.equal(raceStop.status, 200, raceStop.text);
  assert.ok([200, 409].includes(raceOn.status), raceOn.text);
  if (raceOn.status === 409) {
    assert.equal(raceOn.body.code, 'EMERGENCY_STOPPED');
    assert.equal((await db.read((q) => q('select external_ai_enabled from rock.ai_environment_control where id=1'))).rows[0].external_ai_enabled, false);
  }
  const afterRace = await ok(USER.director, 'GET', '/ai-gateway/policy');
  assert.deepEqual([afterRace.runtimeStopped, afterRace.externalAiAllowed, afterRace.externalAiReason], [true, false, 'emergency_stopped']);
  await ok(USER.director, 'POST', '/ai-gateway/emergency-resume');

  // Real-data, undeclared, and expired environments cannot enable via WebUI (409 EXTERNAL_AI_NOT_ALLOWED, audited denial, override unchanged); disabling remains possible.
  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  setEnv({ ROCK_DATA_MODE: 'real', ROCK_EXTERNAL_AI_ENABLED: 'true' });
  const realDenied = await call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.equal(realDenied.status, 409, realDenied.text); assert.equal(realDenied.body.code, 'EXTERNAL_AI_NOT_ALLOWED'); assert.match(realDenied.body.error, /合成データ専用宣言が有効な環境でのみ/);
  let policy = await ok(USER.director, 'GET', '/ai-gateway/policy');
  assert.deepEqual([policy.externalAiOverride, policy.externalAiEnabled, policy.externalAiAllowed, policy.externalAiReason], [false, false, false, 'real_data_policy_not_ready']);
  const realAudit = (await db.read((q) => q("select actor_id, outcome, detail from rock.audit_event where action = 'ai_policy.external_ai_update' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.equal(realAudit.actor_id, USER.director); assert.equal(realAudit.detail.reason, 'REAL_DATA_ENV');
  const realOff = await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  assert.deepEqual([realOff.externalAiOverride, realOff.externalAiAllowed, realOff.externalAiReason], [false, false, 'real_data_policy_not_ready']);

  // L3: undeclared mode and expired declaration directly reject new enable PUT with 409 EXTERNAL_AI_NOT_ALLOWED.
  setEnv({ ROCK_DATA_MODE: undefined, ROCK_EXTERNAL_AI_ENABLED: 'false' });
  const undeclaredDenied = await call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.equal(undeclaredDenied.status, 409, undeclaredDenied.text); assert.equal(undeclaredDenied.body.code, 'EXTERNAL_AI_NOT_ALLOWED');
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
  setEnv({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z' });
  const expiredDenied = await call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  assert.equal(expiredDenied.status, 409, expiredDenied.text); assert.equal(expiredDenied.body.code, 'EXTERNAL_AI_NOT_ALLOWED');

  // Even an existing DB override true cannot bypass a later real-data/expired declaration.
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
  setEnv({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: '2020-01-01T00:00:00Z' });
  policy = await ok(USER.director, 'GET', '/ai-gateway/policy');
  assert.deepEqual([policy.externalAiOverride, policy.externalAiAllowed, policy.externalAiReason], [true, false, 'real_data_policy_not_ready']);
  status = await ok(USER.aoki, 'GET', '/ai-assistant/status'); assert.equal(status.reason, 'policy_blocked'); assert.match(status.message, /実データ環境/);
  blocked = await chat(USER.aoki, '今月の商談は？'); assert.equal(blocked.status, 503, blocked.text);
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
});

test('external AI WebUI toggle: declaration expiring while waiting on row lock refuses enable with 409 and denied audit (N1/N3/N4)', async () => {
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
  await ok(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: false });
  const deniedBefore = Number((await db.read((q) => q("select count(*)::int as n from rock.audit_event where action = 'ai_policy.external_ai_update' and outcome = 'denied'"))).rows[0].n);
  const expiresMs = Date.now() + 800;
  setEnv({ ROCK_SYNTHETIC_ONLY_EXPIRES_AT: new Date(expiresMs).toISOString() });
  const locked = deferred<number>(); const release = deferred<void>();
  const holder = db.write(async (q) => {
    await q('insert into rock.ai_environment_control (id) values (1) on conflict (id) do nothing');
    await q('select runtime_stopped, external_ai_enabled from rock.ai_environment_control where id = 1 for update');
    const pid = Number((await q('select pg_backend_pid() as pid')).rows[0].pid);
    locked.resolve(pid);
    await release.promise;
  });
  let putPromise: Promise<{ status: number; body: any; text: string }> | undefined;
  let putRes: { status: number; body: any; text: string };
  try {
    const blockerPid = await Promise.race([
      locked.promise,
      holder.then(() => { throw new Error('holder exited before acquiring row lock'); }),
    ]);
    putPromise = call(USER.director, 'PUT', '/ai-gateway/external-ai', { enabled: true });
    await waitForBlockedBy(blockerPid, 1);
    // Wait until the synthetic-only declaration has genuinely expired while the PUT is still blocked on blockerPid.
    const waitMs = Math.max(0, expiresMs - Date.now() + 80);
    await delay(waitMs);
    release.resolve();
    [, putRes] = await Promise.all([holder, putPromise]);
  } finally {
    release.resolve();
    await Promise.allSettled([holder, ...(putPromise ? [putPromise] : [])]);
  }
  assert.equal(putRes.status, 409, putRes.text);
  assert.equal(putRes.body.code, 'EXTERNAL_AI_NOT_ALLOWED');
  assert.equal((await db.read((q) => q('select external_ai_enabled from rock.ai_environment_control where id=1'))).rows[0]?.external_ai_enabled, false);
  const deniedAfter = Number((await db.read((q) => q("select count(*)::int as n from rock.audit_event where action = 'ai_policy.external_ai_update' and outcome = 'denied'"))).rows[0].n);
  assert.equal(deniedAfter, deniedBefore + 1, 'exactly one new denial audit must be recorded');
  const denial = (await db.read((q) => q("select actor_id, outcome, detail from rock.audit_event where action = 'ai_policy.external_ai_update' and outcome = 'denied' order by id desc limit 1"))).rows[0] as any;
  assert.equal(denial.actor_id, USER.director);
  assert.equal(denial.detail.reason, 'REAL_DATA_ENV');
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
});

test('external AI WebUI toggle: SSO rejects unauthenticated, API token alone, mismatched Origin and missing CSRF header', async () => {
  const prevAuth = process.env.ROCK_AUTH_MODE; const prevPublic = process.env.ROCK_PUBLIC_URL;
  const ORIGIN = 'http://127.0.0.1:8790';
  process.env.ROCK_AUTH_MODE = 'sso'; process.env.ROCK_PUBLIC_URL = ORIGIN;
  enableSyntheticTestPolicy({ externalAi: false, mcp: false });
  try {
    const sess = await db.write((q) => createSession(q, { tenantId: TENANT, userId: USER.director, authMethod: 'oidc', provider: 'toggle-sso-test' }));
    const unauth = await app.request('/api/ai-gateway/external-ai', { method: 'PUT', headers: { 'content-type': 'application/json', origin: ORIGIN }, body: JSON.stringify({ enabled: false }) });
    assert.equal(unauth.status, 401);
    const apiTokenOnly = await app.request('/api/ai-gateway/external-ai', { method: 'PUT', headers: { 'content-type': 'application/json', authorization: 'Bearer rock_pat_' + TENANT + '.' + 'a'.repeat(40), origin: ORIGIN }, body: JSON.stringify({ enabled: false }) });
    assert.equal(apiTokenOnly.status, 401);
    const badOrigin = await app.request('/api/ai-gateway/external-ai', { method: 'PUT', headers: { 'content-type': 'application/json', cookie: cookieHeader(sess.token), origin: 'https://evil.example' }, body: JSON.stringify({ enabled: false }) });
    assert.equal(badOrigin.status, 403);
    const missingCsrf = await app.request('/api/ai-gateway/external-ai', { method: 'PUT', headers: { 'content-type': 'application/json', cookie: cookieHeader(sess.token) }, body: JSON.stringify({ enabled: false }) });
    assert.equal(missingCsrf.status, 403);
    const okSso = await app.request('/api/ai-gateway/external-ai', { method: 'PUT', headers: { 'content-type': 'application/json', cookie: cookieHeader(sess.token), origin: ORIGIN }, body: JSON.stringify({ enabled: false }) });
    assert.equal(okSso.status, 200);
    const body = await okSso.json() as any;
    assert.equal(body.externalAiOverride, false);
  } finally {
    if (prevAuth === undefined) delete process.env.ROCK_AUTH_MODE; else process.env.ROCK_AUTH_MODE = prevAuth;
    if (prevPublic === undefined) delete process.env.ROCK_PUBLIC_URL; else process.env.ROCK_PUBLIC_URL = prevPublic;
  }
});
