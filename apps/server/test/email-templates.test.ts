import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_email_templates';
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
  await db.close();
});

async function api(user: string, method: string, path: string, body?: unknown) {
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-rock-user': user,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('email templates enforce shared/private RBAC, scoped duplicate names, render visibility, literal $ substitution, and audits', async () => {
  // Rep cannot create shared template.
  assert.equal((await api(USER.aoki, 'POST', '/email-templates', {
    name: '共有テスト',
    category: 'proposal',
    subjectTemplate: 'Hello',
    bodyTemplate: 'World',
    shared: true,
  })).status, 403);

  // Two reps can create private templates with the same name (scoped unique index).
  const privAoki = await api(USER.aoki, 'POST', '/email-templates', {
    name: '挨拶テンプレ',
    category: 'follow_up',
    subjectTemplate: '【{{account.name}}】{{deal.name}}',
    bodyTemplate: '{{contact.name}} 様\nご提案金額: {{deal.amount}}\n担当: {{sender.name}}',
    shared: false,
  });
  assert.equal(privAoki.status, 201);
  const privB = await api(USER.hayase, 'POST', '/email-templates', {
    name: '挨拶テンプレ',
    category: 'general',
    subjectTemplate: 'Hayase Private',
    bodyTemplate: 'Private body',
    shared: false,
  });
  assert.equal(privB.status, 201);

  // Duplicate private name for same user returns 409 (case-insensitive).
  assert.equal((await api(USER.aoki, 'POST', '/email-templates', {
    name: '挨拶テンプレ',
    category: 'general',
    subjectTemplate: 'Dup',
    bodyTemplate: 'Dup',
    shared: false,
  })).status, 409);

  // Aoki cannot see Baba's private template, edit or delete it.
  const aokiList = await api(USER.aoki, 'GET', '/email-templates');
  assert.equal(aokiList.status, 200);
  assert.ok(aokiList.body.items.some((t: any) => t.id === privAoki.body.id));
  assert.ok(!aokiList.body.items.some((t: any) => t.id === privB.body.id));
  assert.equal((await api(USER.aoki, 'PATCH', `/email-templates/${privB.body.id}`, { name: 'Hacked' })).status, 403);
  assert.equal((await api(USER.aoki, 'DELETE', `/email-templates/${privB.body.id}`)).status, 403);

  // Rep cannot promote own private template to shared.
  assert.equal((await api(USER.aoki, 'PATCH', `/email-templates/${privAoki.body.id}`, { shared: true })).status, 403);

  // Manager can create shared template; everyone can see it.
  const sharedTpl = await api(USER.east, 'POST', '/email-templates', {
    name: '全社標準見積送付',
    category: 'quote',
    subjectTemplate: 'お見積書: {{deal.name}}',
    bodyTemplate: '{{account.name}} {{contact.name}} 様\n見積額: {{deal.amount}}\n送信者: {{sender.name}}',
    shared: true,
  });
  assert.equal(sharedTpl.status, 201);
  const otherDealRow = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select id from rock.deal where tenant_id = $1 and owner_id = $2 and archived_at is null limit 1',
    [TENANT, USER.saegusa],
  )))).rows[0];
  assert.ok(otherDealRow);
  assert.equal((await api(USER.aoki, 'POST', `/email-templates/${sharedTpl.body.id}/render`, { dealId: otherDealRow.id })).status, 404);

  // Pick a deal owned by Aoki and check dollar-sign literal safety on render.
  const aokiDealRow = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select id, account_id, name, amount from rock.deal where tenant_id = $1 and owner_id = $2 and archived_at is null limit 1',
    [TENANT, USER.aoki],
  )))).rows[0];
  assert.ok(aokiDealRow);

  const specialName = "Special $& $1 $' Test";
  await runWithTenant(TENANT, () => db.write((q) => q(
    'update rock.deal set name = $2 where id = $1 and tenant_id = $3',
    [aokiDealRow.id, specialName, TENANT],
  )));

  const contact = (await runWithTenant(TENANT, () => db.read((q) => q(
    'select id, name from rock.contact where tenant_id = $1 and owner_id = $2 and account_id = $3 and archived_at is null limit 1',
    [TENANT, USER.aoki, aokiDealRow.account_id],
  )))).rows[0];

  const rendered = await api(USER.aoki, 'POST', `/email-templates/${sharedTpl.body.id}/render`, {
    dealId: aokiDealRow.id,
    ...(contact ? { contactId: contact.id } : {}),
  });
  assert.equal(rendered.status, 200);
  assert.equal(rendered.body.subject, `お見積書: ${specialName}`);
  assert.ok(rendered.body.body.includes(`¥${Number(aokiDealRow.amount).toLocaleString('ja-JP')}`));
  if (contact) assert.ok(rendered.body.body.includes(String(contact.name)));

  // Audit records exist for create (3 success + 1 denied).
  const auditSuccessCnt = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'email_template.create' and outcome = 'success'",
    [TENANT],
  )))).rows[0]?.n ?? 0;
  assert.equal(auditSuccessCnt, 3);
  const auditDeniedCnt = (await runWithTenant(TENANT, () => db.read((q) => q(
    "select count(*)::int as n from rock.audit_event where tenant_id = $1 and action = 'email_template.create' and outcome = 'denied'",
    [TENANT],
  )))).rows[0]?.n ?? 0;
  assert.equal(auditDeniedCnt, 1);

  // Admin can delete shared template; creator can delete own private template.
  assert.equal((await api(USER.aoki, 'DELETE', `/email-templates/${sharedTpl.body.id}`)).status, 403);
  assert.equal((await api(USER.director, 'DELETE', `/email-templates/${sharedTpl.body.id}`)).status, 200);
  assert.equal((await api(USER.aoki, 'DELETE', `/email-templates/${privAoki.body.id}`)).status, 200);
});
