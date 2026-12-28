import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { TENANT } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { countRows, insertAppUser } from './helpers/db.ts';
import { cookieHeader, readJsonSafe, sessionCookieFrom, startServer, type RunningServer } from './helpers/http.ts';
import {
  MOCK_IDP_URL, createMockTenant, createOidcApp, deleteMockTenant, getSimulations, mockIdpReady,
  resetSimulations, setSimulations, type MockTenant,
} from './helpers/mock-idp.ts';

const DB_NAME = 'rock_mvp_test_auth_oidc';
process.env.ROCK_DB = DB_NAME;
process.env.ROCK_AUTH_MODE = 'sso';
process.env.ROCK_TENANT_ID = TENANT;
process.env.ROCK_SESSION_TTL_SECONDS = '3600';
process.env.ROCK_LOGIN_SUCCESS_REDIRECT = '/';
process.env.ROCK_OIDC_SCOPES = 'openid profile email groups offline_access';

let db: ReturnType<typeof openDb>;
let rock: RunningServer;
const tenants: MockTenant[] = [];
let oktaSuccess: { tenant: MockTenant; app: any; alice: any; aliceId: string };
let entraSuccess: { tenant: MockTenant; app: any; alice: any; aliceId: string; dave: any; daveId: string };
let oktaFaults: { tenant: MockTenant; app: any; users: Record<string, any>; ids: Record<string, string> };
let oktaReplay: { tenant: MockTenant; app: any; alice: any; aliceId: string };

function useOidc(tenant: MockTenant, app: any): void {
  process.env.ROCK_OIDC_ISSUER = MOCK_IDP_URL + '/t/' + tenant.id;
  process.env.ROCK_OIDC_CLIENT_ID = app.clientId;
  process.env.ROCK_OIDC_CLIENT_SECRET = app.clientSecret;
}

async function startOidcLogin(tenant: MockTenant, app: any, user: string, sims: Record<string, unknown> = {}): Promise<{ callbackUrl: string; authorizeStatus: number }> {
  useOidc(tenant, app);
  await resetSimulations(tenant.id);
  await setSimulations(tenant.id, { autoLogin: user, once: true, ...sims });
  const login = await fetch(rock.url + '/api/auth/oidc/login', { redirect: 'manual' });
  assert.equal(login.status, 302, 'login route should redirect to mock-idp');
  const authorizeUrl = login.headers.get('location');
  assert.ok(authorizeUrl && authorizeUrl.startsWith(MOCK_IDP_URL + '/t/' + tenant.id + '/authorize'));
  const auth = await fetch(authorizeUrl, { redirect: 'manual' });
  assert.equal(auth.status, 302, 'mock-idp autoLogin should redirect back to Rock callback');
  const callbackUrl = auth.headers.get('location');
  assert.ok(callbackUrl && callbackUrl.startsWith(rock.url + '/api/auth/oidc/callback'));
  return { callbackUrl, authorizeStatus: auth.status };
}

async function finishOidc(callbackUrl: string): Promise<{ res: Response; cookie?: string; body: any }> {
  const res = await fetch(callbackUrl, { redirect: 'manual' });
  const cookie = sessionCookieFrom(res);
  const body = await readJsonSafe(res.clone());
  return { res, cookie, body };
}

async function loginOidc(tenant: MockTenant, app: any, user: string, sims: Record<string, unknown> = {}) {
  const { callbackUrl } = await startOidcLogin(tenant, app, user, sims);
  return finishOidc(callbackUrl);
}

before(async () => {
  await mockIdpReady();
  await setup(DB_NAME, true);
  db = openDb(DB_NAME);
  rock = await startServer(createApp(db));
  process.env.ROCK_PUBLIC_URL = rock.url;
  const redirectUri = rock.url + '/api/auth/oidc/callback';

  const oktaT = await createMockTenant('okta', 'rock-oidc-okta'); tenants.push(oktaT);
  const oktaApp = await createOidcApp(oktaT.id, redirectUri);
  const oktaAlice = oktaT.users.find((u) => u.userName === 'alice@' + oktaT.domain);
  assert.ok(oktaAlice);
  const oktaAliceId = await insertAppUser(db, { email: oktaAlice.email, name: 'Alice Okta', roleName: '東日本担当' });
  oktaSuccess = { tenant: oktaT, app: oktaApp, alice: oktaAlice, aliceId: oktaAliceId };

  const entraT = await createMockTenant('entra', 'rock-oidc-entra'); tenants.push(entraT);
  const entraApp = await createOidcApp(entraT.id, redirectUri);
  const entraAlice = entraT.users.find((u) => u.userName === 'alice@' + entraT.domain);
  const entraDave = entraT.users.find((u) => u.userName === 'dave@' + entraT.domain);
  assert.ok(entraAlice && entraDave);
  const entraAliceId = await insertAppUser(db, { email: entraAlice.email, name: 'Alice Entra', roleName: '東日本担当' });
  const entraDaveId = await insertAppUser(db, { email: entraDave.email, name: 'Dave Entra', roleName: '東日本担当' });
  entraSuccess = { tenant: entraT, app: entraApp, alice: entraAlice, aliceId: entraAliceId, dave: entraDave, daveId: entraDaveId };

  const faultT = await createMockTenant('okta', 'rock-oidc-faults'); tenants.push(faultT);
  const faultApp = await createOidcApp(faultT.id, redirectUri);
  const byLogin = (login: string) => faultT.users.find((u) => u.userName === login + '@' + faultT.domain);
  const users: Record<string, any> = { alice: byLogin('alice'), bob: byLogin('bob'), carol: byLogin('carol'), dave: byLogin('dave'), zoe: byLogin('zoe'), sam: faultT.users.find((u) => u.userName === 'sam@partner.example') };
  assert.ok(users.alice && users.bob && users.carol && users.dave && users.zoe && users.sam);
  const ids: Record<string, string> = {};
  ids.alice = await insertAppUser(db, { email: users.alice.email, name: 'Alice Faults', roleName: '東日本担当' });
  ids.dave = await insertAppUser(db, { email: users.dave.email, name: 'Dave Faults', roleName: '東日本担当' });
  ids.zoe = await insertAppUser(db, { email: users.zoe.email, name: 'Zoe Faults', roleName: '東日本担当' });
  ids.sam = await insertAppUser(db, { email: users.sam.email, name: 'Sam Inactive', roleName: '東日本担当', active: false });
  oktaFaults = { tenant: faultT, app: faultApp, users, ids };

  const replayT = await createMockTenant('okta', 'rock-oidc-replay'); tenants.push(replayT);
  const replayApp = await createOidcApp(replayT.id, redirectUri);
  const replayAlice = replayT.users.find((u) => u.userName === 'alice@' + replayT.domain);
  assert.ok(replayAlice);
  const replayAliceId = await insertAppUser(db, { email: replayAlice.email, name: 'Alice Replay', roleName: '東日本担当' });
  oktaReplay = { tenant: replayT, app: replayApp, alice: replayAlice, aliceId: replayAliceId };
});

after(async () => {
  for (const t of [oktaSuccess?.tenant, entraSuccess?.tenant, oktaFaults?.tenant, oktaReplay?.tenant]) {
    if (t) await resetSimulations(t.id).catch(() => {});
  }
  for (const t of tenants) await deleteMockTenant(t.id).catch(() => {});
  await rock?.close();
  await db?.close();
});

test('OIDC Okta: first login links verified email, issues an opaque HttpOnly session, and logout revokes it', async () => {
  const { tenant, app, alice, aliceId } = oktaSuccess;
  const issuer = MOCK_IDP_URL + '/t/' + tenant.id;
  const flow = await loginOidc(tenant, app, alice.userName, { once: true });
  assert.equal(flow.res.status, 302, JSON.stringify(flow.body));
  assert.equal(flow.res.headers.get('location'), '/');
  assert.ok(flow.cookie, 'session cookie must be set');
  assert.ok(flow.cookie.length >= 43, 'opaque token must be at least 32 random bytes');
  const setCookie = flow.res.headers.getSetCookie().join('\n');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Path=\//i);
  assert.match(setCookie, /Max-Age=3600/i);

  const identity = (await db.read((q) => q("select * from rock.user_identity where provider = 'oidc' and issuer = $1 and subject = $2", [issuer, alice.id]))).rows[0];
  assert.ok(identity);
  assert.equal(identity.user_id, aliceId);
  assert.equal(identity.email, alice.email);
  assert.equal(identity.tenant_id, TENANT);

  const session = (await db.read((q) => q('select * from rock.user_session where user_id = $1 order by created_at desc limit 1', [aliceId]))).rows[0];
  assert.ok(session);
  assert.equal(session.auth_method, 'oidc');
  assert.equal(session.provider, issuer);
  assert.equal(session.revoked_at, null);
  assert.equal(session.token_hash, createHash('sha256').update(flow.cookie).digest('hex'));
  assert.notEqual(session.token_hash, flow.cookie);
  assert.ok(new Date(session.expires_at).getTime() > Date.now() + 3000 * 1000);

  const tx = (await db.read((q) => q("select * from rock.auth_transaction where provider = 'oidc' and tenant_id = $1 order by created_at desc limit 1", [TENANT]))).rows[0];
  assert.ok(tx.consumed_at);
  assert.ok(tx.payload.nonce && tx.payload.codeVerifier && tx.payload.redirectUri);
  assert.equal(tx.state_hash.length, 64);

  const me = await fetch(rock.url + '/api/me', { headers: { cookie: cookieHeader(flow.cookie) } });
  assert.equal(me.status, 200);
  const meBody = await me.json() as any;
  assert.equal(meBody.user.id, aliceId);
  assert.equal(meBody.user.name, 'Alice Okta');

  const users = await fetch(rock.url + '/api/users', { headers: { cookie: cookieHeader(flow.cookie) } });
  assert.equal(users.status, 200);
  assert.ok(Array.isArray(await users.json()));

  // x-rock-user is ignored in sso mode, and unauthenticated /api/users is closed.
  assert.equal((await fetch(rock.url + '/api/users')).status, 401);
  assert.equal((await fetch(rock.url + '/api/users', { headers: { 'x-rock-user': aliceId } })).status, 401);
  assert.equal((await fetch(rock.url + '/api/me', { headers: { 'x-rock-user': aliceId } })).status, 401);
  const spoof = await fetch(rock.url + '/api/me', { headers: { cookie: cookieHeader(flow.cookie), 'x-rock-user': '00000000-0000-4000-8000-000300000001' } });
  assert.equal(spoof.status, 200);
  assert.equal((await spoof.json() as any).user.id, aliceId);

  const audits = (await db.read((q) => q("select action, outcome, actor_id from rock.audit_event where action = 'auth.login' and outcome = 'success' order by id desc limit 1"))).rows;
  assert.equal(audits[0].actor_id, aliceId);
  assert.equal(await countRows(db, 'outbox_event', "event_type = 'auth.login_succeeded' and aggregate_id = $1", [aliceId]), 1);

  // CSRF: unsafe cookie-authenticated requests need Origin or X-Rock-CSRF.
  const noOrigin = await fetch(rock.url + '/api/auth/logout', { method: 'POST', headers: { cookie: cookieHeader(flow.cookie) } });
  assert.equal(noOrigin.status, 403);
  assert.equal((await fetch(rock.url + '/api/me', { headers: { cookie: cookieHeader(flow.cookie) } })).status, 200);
  const wrongOrigin = await fetch(rock.url + '/api/auth/logout', { method: 'POST', headers: { cookie: cookieHeader(flow.cookie), origin: 'https://evil.example' } });
  assert.equal(wrongOrigin.status, 403);
  const badDeal = await fetch(rock.url + '/api/deals', { method: 'POST', headers: { cookie: cookieHeader(flow.cookie), 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' });
  assert.equal(badDeal.status, 403);
  assert.ok(await countRows(db, 'audit_event', "action = 'auth.csrf_rejected' and outcome = 'denied'") >= 3);

  const logout = await fetch(rock.url + '/api/auth/logout', { method: 'POST', headers: { cookie: cookieHeader(flow.cookie), origin: rock.url } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.getSetCookie().join('\n'), /rock_session=;.*Max-Age=0/i);
  assert.equal((await fetch(rock.url + '/api/me', { headers: { cookie: cookieHeader(flow.cookie) } })).status, 401);
  const revoked = (await db.read((q) => q('select revoked_at from rock.user_session where id = $1', [session.id]))).rows[0];
  assert.ok(revoked.revoked_at);
  assert.equal(await countRows(db, 'audit_event', "action = 'auth.logout' and outcome = 'success'"), 1);
});

test('OIDC Okta: re-login matches issuer+subject only, even when the email is changed or unverified', async () => {
  const { tenant, app, alice, aliceId } = oktaSuccess;
  const issuer = MOCK_IDP_URL + '/t/' + tenant.id;
  await db.write((q) => q('update rock.app_user set email = $1 where id = $2', ['changed-' + alice.email, aliceId]));
  const beforeSessions = await countRows(db, 'user_session', 'user_id = $1', [aliceId]);
  const flow = await loginOidc(tenant, app, alice.userName, { once: true, oidcEmailUnverified: true });
  assert.equal(flow.res.status, 302, JSON.stringify(flow.body));
  assert.ok(flow.cookie);
  assert.equal(await countRows(db, 'user_identity', "provider = 'oidc' and issuer = $1 and subject = $2", [issuer, alice.id]), 1);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [aliceId]), beforeSessions + 1);
  const again = await loginOidc(tenant, app, alice.userName, { once: true, oidcMissingEmail: true });
  assert.equal(again.res.status, 302, JSON.stringify(again.body));
  assert.ok(again.cookie);
  assert.equal(await countRows(db, 'user_identity', "provider = 'oidc' and issuer = $1 and subject = $2", [issuer, alice.id]), 1);
});

test('OIDC Entra: first login succeeds with stable tid+oid subject and no email_verified claim; missing email is rejected', async () => {
  const { tenant, app, alice, aliceId, dave } = entraSuccess;
  const issuer = MOCK_IDP_URL + '/t/' + tenant.id;
  const flow = await loginOidc(tenant, app, alice.userName, { once: true });
  assert.equal(flow.res.status, 302, JSON.stringify(flow.body));
  assert.ok(flow.cookie);
  const pairwiseSub = createHash('sha256').update(app.clientId + '|' + alice.id).digest('base64url').slice(0, 43);
  const identity = (await db.read((q) => q("select * from rock.user_identity where provider = 'oidc' and issuer = $1 and user_id = $2", [issuer, aliceId]))).rows[0];
  assert.ok(identity);
  assert.match(String(identity.subject), /^entra:[^:]+:[^:]+$/);
  assert.notEqual(identity.subject, pairwiseSub);
  assert.notEqual(identity.subject, alice.email);
  assert.equal((await fetch(rock.url + '/api/me', { headers: { cookie: cookieHeader(flow.cookie) } })).status, 200);

  // Entra dave has no email claim at all; even with a matching active app_user it must not link.
  const daveFlow = await loginOidc(tenant, app, dave.userName, { once: true });
  assert.equal(daveFlow.res.status, 403, JSON.stringify(daveFlow.body));
  assert.equal(daveFlow.cookie, undefined);
  assert.equal(await countRows(db, 'user_identity', "provider = 'oidc' and issuer = $1 and user_id = $2", [issuer, entraSuccess.daveId]), 0);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [entraSuccess.daveId]), 0);
});

test('OIDC first-login mapping failures return 403 and create no identity or session', async () => {
  const { tenant, app, users, ids } = oktaFaults;
  const issuer = MOCK_IDP_URL + '/t/' + tenant.id;
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ['unregistered bob', users.bob.userName, {}],
    ['email_verified=false dave', users.dave.userName, {}],
    ['inactive app_user sam', users.sam.userName, {}],
    ['missing email fault alice', users.alice.userName, { oidcMissingEmail: true }],
    ['email_verified=false fault alice', users.alice.userName, { oidcEmailUnverified: true }],
  ];
  for (const [label, userName, sims] of cases) {
    const flow = await loginOidc(tenant, app, userName, { once: true, ...sims });
    assert.equal(flow.res.status, 403, label + ': ' + JSON.stringify(flow.body));
    assert.equal(flow.cookie, undefined, label + ' must not set a cookie');
  }
  // carol is inactive at the IdP: the token endpoint refuses before mapping (401).
  const carolFlow = await loginOidc(tenant, app, users.carol.userName, { once: true });
  assert.equal(carolFlow.res.status, 401, JSON.stringify(carolFlow.body));
  assert.equal(carolFlow.cookie, undefined);
  assert.equal(await countRows(db, 'user_identity', "provider = 'oidc' and issuer = $1", [issuer]), 0);
  assert.equal(await countRows(db, 'user_session', 'user_id = any($1::uuid[])', [Object.values(ids)]), 0);
  const denied = await countRows(db, 'audit_event', "action = 'auth.oidc.login_failed' and outcome = 'denied'");
  assert.ok(denied >= 5);
});

test('OIDC fault matrix: every injected token/state fault is rejected with no identity or session', async () => {
  const { tenant, app, users, ids } = oktaFaults;
  const issuer = MOCK_IDP_URL + '/t/' + tenant.id;
  const faults = ['oidcExpired', 'oidcWrongIssuer', 'oidcWrongAudience', 'oidcBadSignature', 'oidcAlgNone', 'oidcUnknownKid', 'oidcWrongNonce', 'oidcWrongState'];
  for (const fault of faults) {
    const flow = await loginOidc(tenant, app, users.alice.userName, { once: true, [fault]: true });
    assert.equal(flow.res.status, 401, fault + ': ' + JSON.stringify(flow.body));
    assert.equal(flow.cookie, undefined, fault + ' must not set a cookie');
    assert.equal(await countRows(db, 'user_identity', "provider = 'oidc' and issuer = $1 and subject = $2", [issuer, users.alice.id]), 0, fault + ' must not link');
    assert.equal(await countRows(db, 'user_session', 'user_id = $1', [ids.alice]), 0, fault + ' must not create a session');
    const sims = await getSimulations(tenant.id);
    assert.equal(sims.once, false, fault + ' once should be consumed');
    assert.equal(sims.autoLogin, users.alice.userName);
  }
  const failures = await countRows(db, 'audit_event', "action = 'auth.oidc.login_failed' and outcome = 'failure'");
  assert.ok(failures >= faults.length);
});

test('OIDC callback replay, code reuse, and expired transaction are rejected', async () => {
  const { tenant, app, alice, aliceId } = oktaReplay;
  // Code reuse: obtain two independent codes/states, then present code A with state B.
  const first = await startOidcLogin(tenant, app, alice.userName, { once: true });
  const second = await startOidcLogin(tenant, app, alice.userName, { once: true });
  const codeA = new URL(first.callbackUrl).searchParams.get('code');
  assert.ok(codeA);
  const mixed = new URL(second.callbackUrl);
  mixed.searchParams.set('code', codeA);
  const reused = await finishOidc(mixed.href);
  assert.equal(reused.res.status, 401, JSON.stringify(reused.body));
  assert.equal(reused.cookie, undefined);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [aliceId]), 0);

  // Expired transaction: valid code but the auth_transaction is past expires_at.
  const expiring = await startOidcLogin(tenant, app, alice.userName, { once: true });
  const expState = new URL(expiring.callbackUrl).searchParams.get('state');
  assert.ok(expState);
  await db.write((q) => q("update rock.auth_transaction set expires_at = now() - interval '1 minute' where state_hash = $1", [createHash('sha256').update(expState).digest('hex')]));
  const expired = await finishOidc(expiring.callbackUrl);
  assert.equal(expired.res.status, 401, JSON.stringify(expired.body));
  assert.equal(expired.cookie, undefined);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [aliceId]), 0);

  // Successful login, then replay the exact callback URL: state is consumed and no second session is created.
  const good = await startOidcLogin(tenant, app, alice.userName, { once: true });
  const ok = await finishOidc(good.callbackUrl);
  assert.equal(ok.res.status, 302, JSON.stringify(ok.body));
  assert.ok(ok.cookie);
  const replay = await finishOidc(good.callbackUrl);
  assert.equal(replay.res.status, 401, JSON.stringify(replay.body));
  assert.equal(replay.cookie, undefined);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [aliceId]), 1);
  assert.equal(await countRows(db, 'user_identity', "provider = 'oidc' and issuer = $1 and subject = $2", [MOCK_IDP_URL + '/t/' + tenant.id, alice.id]), 1);
});

test('OIDC IdP outage at callback fails closed without creating a session', async () => {
  const { tenant, app, users, ids } = oktaFaults;
  const issuer = MOCK_IDP_URL + '/t/' + tenant.id;
  const started = await startOidcLogin(tenant, app, users.zoe.userName, { once: true });
  await setSimulations(tenant.id, { httpStatus: 503 });
  const failed = await finishOidc(started.callbackUrl);
  assert.equal(failed.res.status, 401, JSON.stringify(failed.body));
  assert.equal(failed.cookie, undefined);
  assert.equal(await countRows(db, 'user_identity', "provider = 'oidc' and issuer = $1 and subject = $2", [issuer, users.zoe.id]), 0);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [ids.zoe]), 0);
  await resetSimulations(tenant.id);
});
