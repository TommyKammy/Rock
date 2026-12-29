import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_web_to_lead';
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
  delete process.env.ROCK_PUBLIC_API_ENABLED;
  await db.close();
});

async function api(user: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-rock-user': user } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('Web-to-Lead enforces admin CRUD, hashed tokens, Origin check, honeypot, token rotation, deactivated owner guard, and Step 0 public API gate', async () => {
  // Non-admin denied.
  assert.equal((await api(USER.aoki, 'GET', '/web-to-lead/forms')).status, 403);
  assert.equal((await api(USER.aoki, 'POST', '/web-to-lead/forms', {
    name: 'Denied', slug: 'denied-form', defaultOwnerId: USER.aoki,
  })).status, 403);

  // Honeypot field colliding with standard lead fields must be rejected.
  assert.equal((await api(USER.director, 'POST', '/web-to-lead/forms', {
    name: 'Bad Honeypot', slug: 'bad-hp', defaultOwnerId: USER.aoki, honeypotField: 'companyName',
  })).status, 422);

  // Admin creates disabled form first; response includes one-time raw token, DB stores only SHA-256 hash.
  const created = await api(USER.director, 'POST', '/web-to-lead/forms', {
    name: '資料請求',
    slug: 'doc-request',
    defaultOwnerId: USER.aoki,
    defaultSource: 'web',
    allowedOrigins: ['https://www.example.jp'],
    honeypotField: '_hp',
    enabled: false,
  });
  assert.equal(created.status, 201);
  assert.ok(created.body.token.startsWith(`rock_w2l_${TENANT}.`));
  assert.equal(created.body.enabled, false);
  const rawToken = String(created.body.token);

  // List response never exposes raw token or token_hash.
  const list = await api(USER.director, 'GET', '/web-to-lead/forms');
  assert.equal(list.status, 200);
  assert.ok(!JSON.stringify(list.body).includes(rawToken));
  assert.ok(!('token_hash' in list.body.items[0]));

  // Disabled form rejects submission.
  assert.equal((await api(null, 'POST', '/v1/web-to-lead/doc-request', { companyName: 'Disabled Co' }, {
    'x-rock-form-token': rawToken,
    origin: 'https://www.example.jp',
  })).status, 401);

  // Enable form.
  assert.equal((await api(USER.director, 'PATCH', `/web-to-lead/forms/${created.body.id}`, { enabled: true })).status, 200);

  // CORS preflight allows only configured origins.
  const preflightOk = await app.request('/api/v1/web-to-lead/doc-request', {
    method: 'OPTIONS',
    headers: { origin: 'https://www.example.jp', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflightOk.status, 204);
  assert.equal(preflightOk.headers.get('access-control-allow-origin'), 'https://www.example.jp');
  const preflightDenied = await app.request('/api/v1/web-to-lead/doc-request', {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflightDenied.status, 403);
  assert.equal(preflightDenied.headers.get('access-control-allow-origin'), null);

  // Non-POST method returns 405 with Allow header.
  const getRes = await app.request('/api/v1/web-to-lead/doc-request', { method: 'GET' });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.get('allow'), 'POST, OPTIONS');

  // Invalid token / wrong origin rejected.
  assert.equal((await api(null, 'POST', '/v1/web-to-lead/doc-request', { companyName: 'Bad Token Co' }, {
    'x-rock-form-token': 'bad',
    origin: 'https://www.example.jp',
  })).status, 401);
  assert.equal((await api(null, 'POST', '/v1/web-to-lead/doc-request', { companyName: 'Bad Origin Co' }, {
    'x-rock-form-token': rawToken,
    origin: 'https://evil.example',
  })).status, 403);

  // Honeypot quietly accepted without inserting a lead.
  const hp = await api(null, 'POST', '/v1/web-to-lead/doc-request', {
    companyName: 'Spam Bot Inc',
    _hp: 'http://spam.example',
  }, {
    'x-rock-form-token': rawToken,
    origin: 'https://www.example.jp',
  });
  assert.equal(hp.status, 201);
  assert.equal(hp.body.accepted, true);
  assert.equal(hp.body.leadId, undefined);

  // Step 0 gate: ROCK_PUBLIC_API_ENABLED=false blocks submission.
  process.env.ROCK_PUBLIC_API_ENABLED = 'false';
  assert.equal((await api(null, 'POST', '/v1/web-to-lead/doc-request', { companyName: 'Blocked By Env Co' }, {
    'x-rock-form-token': rawToken,
    origin: 'https://www.example.jp',
  })).status, 403);
  delete process.env.ROCK_PUBLIC_API_ENABLED;

  // Step 0 gate: emergency stop blocks submission.
  await db.write((q) => q('insert into rock.ai_environment_control (id, runtime_stopped) values (1, true) on conflict (id) do update set runtime_stopped = true'));
  const stoppedRes = await api(null, 'POST', '/v1/web-to-lead/doc-request', { companyName: 'Stopped Co' }, {
    'x-rock-form-token': rawToken,
    origin: 'https://www.example.jp',
  });
  assert.equal(stoppedRes.status, 403);
  assert.equal(stoppedRes.body.code, 'EMERGENCY_STOPPED');
  await db.write((q) => q('update rock.ai_environment_control set runtime_stopped = false where id = 1'));

  // Valid submission creates lead, advances submission_count, writes outbox & audit.
  const ok = await api(null, 'POST', '/v1/web-to-lead/doc-request', {
    companyName: '株式会社テスト',
    contactName: '佐藤 花子',
    email: 'hanako@test.example.jp',
    notes: '導入相談',
  }, {
    'x-rock-form-token': rawToken,
    origin: 'https://www.example.jp',
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.accepted, true);
  assert.ok(ok.body.leadId);
  const lead = await api(USER.aoki, 'GET', `/leads/${ok.body.leadId}`);
  assert.equal(lead.status, 200);
  assert.equal(lead.body.company_name, '株式会社テスト');
  assert.equal(lead.body.source, 'web');

  const outboxRow = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select payload from rock.outbox_event where tenant_id = $1 and event_type = 'lead.created' and aggregate_id = $2",
    [TENANT, ok.body.leadId],
  )))).rows[0];
  assert.ok(outboxRow);
  assert.equal(outboxRow.payload.ownerId, USER.aoki);
  assert.equal(outboxRow.payload.status, 'new');
  assert.equal(outboxRow.payload.formSlug, 'doc-request');

  const auditRow = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select actor_id, actor_label from rock.audit_event where tenant_id = $1 and action = 'web_to_lead.submit' and object_id = $2",
    [TENANT, ok.body.leadId],
  )))).rows[0];
  assert.ok(auditRow);
  assert.equal(auditRow.actor_id, null);
  assert.equal(auditRow.actor_label, 'web_to_lead');

  const formsAfter = await api(USER.director, 'GET', '/web-to-lead/forms');
  assert.equal(formsAfter.body.items[0].submissionCount, 1);

  // Deactivated default owner blocks new submissions.
  await db.write((q) => q('update rock.app_user set active = false where id = $1 and tenant_id = $2', [USER.aoki, TENANT]));
  assert.equal((await api(null, 'POST', '/v1/web-to-lead/doc-request', { companyName: 'Inactive Owner Co' }, {
    'x-rock-form-token': rawToken,
    origin: 'https://www.example.jp',
  })).status, 409);
  await db.write((q) => q('update rock.app_user set active = true where id = $1 and tenant_id = $2', [USER.aoki, TENANT]));

  // Token rotation invalidates old token immediately.
  const rot = await api(USER.director, 'POST', `/web-to-lead/forms/${created.body.id}/rotate-token`, {});
  assert.equal(rot.status, 200);
  assert.notEqual(rot.body.token, rawToken);
  assert.equal((await api(null, 'POST', '/v1/web-to-lead/doc-request', { companyName: 'Old Token Co' }, {
    'x-rock-form-token': rawToken,
    origin: 'https://www.example.jp',
  })).status, 401);
  assert.equal((await api(null, 'POST', '/v1/web-to-lead/doc-request', { companyName: 'New Token Co' }, {
    'x-rock-form-token': rot.body.token,
    origin: 'https://www.example.jp',
  })).status, 201);
});
