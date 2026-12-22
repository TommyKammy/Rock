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
  MOCK_IDP_URL, createMockTenant, createSamlApp, deleteMockTenant, getEndpoints, getSimulations, hiddenInput,
  mockApi, mockIdpReady, resetSimulations, setSimulations, type MockTenant,
} from './helpers/mock-idp.ts';

const DB_NAME = 'rock_mvp_test_auth_saml';
process.env.ROCK_DB = DB_NAME;
process.env.ROCK_AUTH_MODE = 'sso';
process.env.ROCK_TENANT_ID = TENANT;
process.env.ROCK_SESSION_TTL_SECONDS = '3600';
process.env.ROCK_LOGIN_SUCCESS_REDIRECT = '/';
process.env.ROCK_SAML_ACCEPTED_CLOCK_SKEW_MS = '0';

let db: ReturnType<typeof openDb>;
let rock: RunningServer;
const tenants: MockTenant[] = [];
let spEntityId: string;
let acsUrl: string;

type SamlSetup = { tenant: MockTenant; app: any; endpoints: any; ep: any; alice: any; aliceId: string; wantSigned: boolean };
let oktaSuccess: SamlSetup;
let entraSuccess: SamlSetup;
let oktaFaults: SamlSetup;

function useSaml(s: SamlSetup): void {
  process.env.ROCK_PUBLIC_URL = rock.url;
  process.env.ROCK_SAML_ISSUER = spEntityId;
  process.env.ROCK_SAML_ACS_URL = acsUrl;
  process.env.ROCK_SAML_ENTRY_POINT = s.ep.ssoUrl;
  process.env.ROCK_SAML_IDP_CERT = s.endpoints.certificatePem;
  process.env.ROCK_SAML_IDP_ISSUER = s.ep.idpEntityId;
  process.env.ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED = s.wantSigned ? 'true' : 'false';
}

async function startSamlLogin(s: SamlSetup, user: string, sims: Record<string, unknown> = {}): Promise<{ samlResponse: string; relayState?: string }> {
  useSaml(s);
  await resetSimulations(s.tenant.id);
  await setSimulations(s.tenant.id, { autoLogin: user, once: true, ...sims });
  const login = await fetch(rock.url + '/api/auth/saml/login', { redirect: 'manual' });
  assert.equal(login.status, 302, 'SAML login should redirect to mock-idp SSO');
  const ssoUrl = login.headers.get('location');
  assert.ok(ssoUrl && ssoUrl.startsWith(s.ep.ssoUrl));
  const sso = await fetch(ssoUrl, { redirect: 'manual' });
  assert.equal(sso.status, 200, 'mock-idp autoLogin should return an auto-submit form');
  const html = await sso.text();
  const samlResponse = hiddenInput(html, 'SAMLResponse');
  assert.ok(samlResponse, 'auto-submit form must contain SAMLResponse');
  return { samlResponse, relayState: hiddenInput(html, 'RelayState') };
}

async function postAcs(samlResponse: string, relayState?: string): Promise<{ res: Response; cookie?: string; body: any }> {
  const form = new URLSearchParams({ SAMLResponse: samlResponse });
  if (relayState) form.set('RelayState', relayState);
  const res = await fetch(rock.url + '/api/auth/saml/acs', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), redirect: 'manual',
  });
  return { res, cookie: sessionCookieFrom(res), body: await readJsonSafe(res.clone()) };
}

async function samlLogin(s: SamlSetup, user: string, sims: Record<string, unknown> = {}) {
  const started = await startSamlLogin(s, user, sims);
  return postAcs(started.samlResponse, started.relayState);
}

async function setupSaml(provider: 'okta' | 'entra', prefix: string, wantSigned: boolean, roleName = '東日本担当'): Promise<SamlSetup> {
  const tenant = await createMockTenant(provider, prefix); tenants.push(tenant);
  const app = await createSamlApp(tenant.id, spEntityId, acsUrl);
  const endpoints = await getEndpoints(tenant.id);
  const ep = endpoints.apps.find((a: any) => a.id === app.id);
  assert.ok(ep?.idpEntityId && ep?.ssoUrl);
  const alice = tenant.users.find((u) => u.userName === 'alice@' + tenant.domain);
  assert.ok(alice);
  const aliceId = await insertAppUser(db, { email: alice.email, name: 'Alice SAML', roleName });
  return { tenant, app, endpoints, ep, alice, aliceId, wantSigned };
}

before(async () => {
  await mockIdpReady();
  await setup(DB_NAME, true);
  db = openDb(DB_NAME);
  rock = await startServer(createApp(db));
  process.env.ROCK_PUBLIC_URL = rock.url;
  spEntityId = rock.url + '/api/auth/saml/metadata';
  acsUrl = rock.url + '/api/auth/saml/acs';
  oktaSuccess = await setupSaml('okta', 'rock-saml-okta', true);
  entraSuccess = await setupSaml('entra', 'rock-saml-entra', false);
  oktaFaults = await setupSaml('okta', 'rock-saml-faults', true);
});

after(async () => {
  for (const s of [oktaSuccess, entraSuccess, oktaFaults]) {
    if (s?.tenant) await resetSimulations(s.tenant.id).catch(() => {});
  }
  for (const t of tenants) await deleteMockTenant(t.id).catch(() => {});
  await rock?.close();
  await db?.close();
});

test('SAML Okta: SP-initiated login validates signature/issuer/audience/Destination/Recipient/InResponseTo, links identity, and re-login uses issuer+subject', async () => {
  const s = oktaSuccess;
  const issuer = s.ep.idpEntityId;
  const flow = await samlLogin(s, s.alice.userName, { once: true });
  assert.equal(flow.res.status, 302, JSON.stringify(flow.body));
  assert.equal(flow.res.headers.get('location'), '/');
  assert.ok(flow.cookie);
  const setCookie = flow.res.headers.getSetCookie().join('\n');
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Max-Age=3600/i);

  const identity = (await db.read((q) => q("select * from rock.user_identity where provider = 'saml' and issuer = $1 and subject = $2", [issuer, s.alice.userName]))).rows[0];
  assert.ok(identity);
  assert.equal(identity.user_id, s.aliceId);
  assert.equal(identity.email, s.alice.email);
  const session = (await db.read((q) => q('select * from rock.user_session where user_id = $1 order by created_at desc limit 1', [s.aliceId]))).rows[0];
  assert.ok(session);
  assert.equal(session.auth_method, 'saml');
  assert.equal(session.provider, issuer);
  assert.equal(session.token_hash, createHash('sha256').update(flow.cookie).digest('hex'));
  assert.notEqual(session.token_hash, flow.cookie);
  assert.equal(session.revoked_at, null);

  const tx = (await db.read((q) => q("select * from rock.auth_transaction where provider = 'saml' and tenant_id = $1 order by created_at desc limit 1", [TENANT]))).rows[0];
  assert.ok(tx.consumed_at);
  assert.ok(tx.payload.requestId);
  const replay = (await db.read((q) => q('select * from rock.saml_replay where issuer = $1 order by id desc limit 1', [issuer]))).rows[0];
  assert.ok(replay);
  assert.ok(replay.assertion_id.startsWith('_'));
  assert.ok(new Date(replay.expires_at).getTime() > Date.now());

  const me = await fetch(rock.url + '/api/me', { headers: { cookie: cookieHeader(flow.cookie) } });
  assert.equal(me.status, 200);
  assert.equal((await me.json() as any).user.id, s.aliceId);
  assert.equal(await countRows(db, 'audit_event', "action = 'auth.login' and outcome = 'success' and actor_id = $1", [s.aliceId]), 1);
  assert.equal(await countRows(db, 'outbox_event', "event_type = 'auth.login_succeeded' and aggregate_id = $1", [s.aliceId]), 1);

  // Re-login: email changed and no attributes at all; issuer+subject still matches.
  await db.write((q) => q('update rock.app_user set email = $1 where id = $2', ['changed-' + s.alice.email, s.aliceId]));
  const again = await samlLogin(s, s.alice.userName, { once: true, samlNoAttributes: true });
  assert.equal(again.res.status, 302, JSON.stringify(again.body));
  assert.ok(again.cookie);
  assert.equal(await countRows(db, 'user_identity', "provider = 'saml' and issuer = $1 and subject = $2", [issuer, s.alice.userName]), 1);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [s.aliceId]), 2);
});

test('SAML Entra: assertion-only signed response works with wantAuthnResponseSigned=false; strict default rejects it', async () => {
  const s = entraSuccess;
  const issuer = s.ep.idpEntityId;
  const flow = await samlLogin(s, s.alice.userName, { once: true });
  assert.equal(flow.res.status, 302, JSON.stringify(flow.body));
  assert.ok(flow.cookie);
  const identity = (await db.read((q) => q("select * from rock.user_identity where provider = 'saml' and issuer = $1 and subject = $2", [issuer, s.alice.userName]))).rows[0];
  assert.ok(identity);
  assert.equal(identity.user_id, s.aliceId);
  assert.equal(identity.email, s.alice.email);
  assert.equal((await fetch(rock.url + '/api/me', { headers: { cookie: cookieHeader(flow.cookie) } })).status, 200);

  // Same Entra tenant with the default wantAuthnResponseSigned=true must fail closed.
  const strict = { ...s, wantSigned: true };
  const rejected = await samlLogin(strict, s.alice.userName, { once: true });
  assert.equal(rejected.res.status, 401, JSON.stringify(rejected.body));
  assert.equal(rejected.cookie, undefined);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [s.aliceId]), 1);
});

test('SAML fault matrix: all injected faults are rejected with no identity or session', async () => {
  const s = oktaFaults;
  const issuer = s.ep.idpEntityId;
  const faults = [
    'samlUnsigned', 'samlBadSignature', 'samlWrongCert', 'samlSignatureWrapping', 'samlWrongIssuer',
    'samlWrongAudience', 'samlWrongDestination', 'samlWrongRecipient', 'samlWrongInResponseTo',
    'samlExpired', 'samlNotYetValid', 'samlMissingNameId',
  ];
  for (const fault of faults) {
    const flow = await samlLogin(s, s.alice.userName, { once: true, [fault]: true });
    assert.equal(flow.res.status, 401, fault + ': ' + JSON.stringify(flow.body));
    assert.equal(flow.cookie, undefined, fault + ' must not set a cookie');
    assert.equal(await countRows(db, 'user_identity', "provider = 'saml' and issuer = $1 and subject = $2", [issuer, s.alice.userName]), 0, fault + ' must not link');
    assert.equal(await countRows(db, 'user_session', 'user_id = $1', [s.aliceId]), 0, fault + ' must not create a session');
    const sims = await getSimulations(s.tenant.id);
    assert.equal(sims.once, false, fault + ' once should be consumed');
    assert.equal(sims.autoLogin, s.alice.userName);
  }
  // Extra hardening beyond the required list: SHA-1 is rejected by our host check.
  const sha1 = await samlLogin(s, s.alice.userName, { once: true, samlSha1: true });
  assert.equal(sha1.res.status, 401, JSON.stringify(sha1.body));
  assert.equal(sha1.cookie, undefined);
  // Comment injection: node-saml returns the full NameID with the injected suffix; the host check rejects it.
  const comment = await samlLogin(s, s.alice.userName, { once: true, samlCommentInjection: true });
  assert.equal(comment.res.status, 401, JSON.stringify(comment.body));
  assert.equal(comment.cookie, undefined);
  assert.equal(await countRows(db, 'user_identity', "provider = 'saml' and issuer = $1", [issuer]), 0);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [s.aliceId]), 0);
  const failures = await countRows(db, 'audit_event', "action = 'auth.saml.login_failed' and outcome = 'failure'");
  assert.ok(failures >= faults.length + 2);
});

test('SAML rejects IdP-initiated responses, DOCTYPE/ENTITY, and expired transactions', async () => {
  const s = oktaFaults;
  const issuer = s.ep.idpEntityId;
  // IdP-initiated: a validly signed response with no InResponseTo and no pending transaction.
  const idpInitiated = await mockApi('POST', '/api/tenants/' + s.tenant.id + '/apps/' + s.app.id + '/saml-response', {
    user: s.alice.userName, inResponseTo: '', relayState: '',
  });
  assert.equal(idpInitiated.status, 200);
  const idpFlow = await postAcs(idpInitiated.body.samlResponse);
  assert.equal(idpFlow.res.status, 401, JSON.stringify(idpFlow.body));
  assert.equal(idpFlow.cookie, undefined);

  // DOCTYPE/ENTITY in the raw XML is rejected before node-saml parses it.
  const headless = await mockApi('POST', '/api/tenants/' + s.tenant.id + '/apps/' + s.app.id + '/saml-response', {
    user: s.alice.userName, inResponseTo: '_doctype-test', relayState: '',
  });
  assert.equal(headless.status, 200);
  const withDoctype = headless.body.xml.replace('?>', '?><!DOCTYPE foo [<!ENTITY xxe "bar">]>');
  const doctypeFlow = await postAcs(Buffer.from(withDoctype, 'utf8').toString('base64'));
  assert.equal(doctypeFlow.res.status, 401, JSON.stringify(doctypeFlow.body));
  assert.equal(doctypeFlow.cookie, undefined);

  // Expired auth_transaction: node-saml's DB-backed cache no longer finds the request ID.
  const started = await startSamlLogin(s, s.alice.userName, { once: true });
  const pending = (await db.read((q) => q("select id from rock.auth_transaction where provider = 'saml' and consumed_at is null order by created_at desc limit 1"))).rows[0];
  assert.ok(pending);
  await db.write((q) => q("update rock.auth_transaction set expires_at = now() - interval '1 minute' where id = $1", [pending.id]));
  const expired = await postAcs(started.samlResponse, started.relayState);
  assert.equal(expired.res.status, 401, JSON.stringify(expired.body));
  assert.equal(expired.cookie, undefined);

  assert.equal(await countRows(db, 'user_identity', "provider = 'saml' and issuer = $1", [issuer]), 0);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [s.aliceId]), 0);
});

test('SAML replay: the same signed assertion cannot create a second session', async () => {
  const s = oktaFaults;
  const issuer = s.ep.idpEntityId;
  const started = await startSamlLogin(s, s.alice.userName, { once: true });
  const first = await postAcs(started.samlResponse, started.relayState);
  assert.equal(first.res.status, 302, JSON.stringify(first.body));
  assert.ok(first.cookie);
  assert.equal(await countRows(db, 'user_identity', "provider = 'saml' and issuer = $1 and subject = $2", [issuer, s.alice.userName]), 1);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [s.aliceId]), 1);
  assert.equal(await countRows(db, 'saml_replay', 'issuer = $1', [issuer]), 1);

  const second = await postAcs(started.samlResponse, started.relayState);
  assert.equal(second.res.status, 401, JSON.stringify(second.body));
  assert.equal(second.cookie, undefined);
  assert.equal(await countRows(db, 'user_session', 'user_id = $1', [s.aliceId]), 1);
  assert.equal(await countRows(db, 'saml_replay', 'issuer = $1', [issuer]), 1);
  assert.ok(await countRows(db, 'audit_event', "action = 'auth.saml.login_failed' and outcome in ('failure','denied')") >= 1);
});
