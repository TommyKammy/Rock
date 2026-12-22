import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { openDb } from '@rock/db';

const DB = 'rock_mvp_test_customfields';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });

async function call(user: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', 'x-rock-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let bodyParsed: any; try { bodyParsed = JSON.parse(text); } catch { bodyParsed = text; }
  return { status: r.status, body: bodyParsed };
}

test('deal custom fields: validated against definitions, partial merge, event and audit', async () => {
  const accounts = (await call(USER.aoki, 'GET', '/accounts')).body;
  const base = { accountId: accounts[0].id, amount: 1000000, closeDate: '2027-03-31' };
  const badKey = await call(USER.aoki, 'POST', '/deals', { ...base, name: '未知キー', custom: { nope: 'x' } });
  assert.equal(badKey.status, 422);
  const badSelect = await call(USER.aoki, 'POST', '/deals', { ...base, name: '不正選択', custom: { decision_stage: 'ありえない値' } });
  assert.equal(badSelect.status, 422);
  const created = await call(USER.aoki, 'POST', '/deals', { ...base, name: 'カスタム商談', custom: { competitor: '競合X', decision_stage: '稟議中' } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.custom, { competitor: '競合X', decision_stage: '稟議中' });
  // partial: changing competitor keeps the other stored custom value
  const updated = await call(USER.aoki, 'PATCH', `/deals/${created.body.id}`, { version: created.body.version, custom: { competitor: '競合Y' } });
  assert.equal(updated.status, 200);
  assert.deepEqual(updated.body.custom, { competitor: '競合Y', decision_stage: '稟議中' });
  assert.equal(updated.body.version, created.body.version + 1);
  assert.ok(updated.body.events.some((e: any) => e.kind === 'custom'));
  const audit = (await db.read((q) => q("select detail from rock.audit_event where action = 'deal.update' and object_id = $1 order by id desc limit 1", [created.body.id]))).rows[0];
  assert.deepEqual(audit.detail.fields, ['custom']);
  // a normal field edit that does not mention custom keeps custom values intact
  const next = await call(USER.aoki, 'PATCH', `/deals/${created.body.id}`, { version: updated.body.version, nextStep: '次回の打合せ' });
  assert.equal(next.status, 200);
  assert.deepEqual(next.body.custom, { competitor: '競合Y', decision_stage: '稟議中' });
  // raw-only custom input clears when set to empty string
  const cleared = await call(USER.aoki, 'PATCH', `/deals/${created.body.id}`, { version: next.body.version, custom: { competitor: '' } });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.body.custom, { decision_stage: '稟議中' });
  // viewer DTOs carry custom
  const got = await call(USER.east, 'GET', `/deals/${created.body.id}`);
  assert.deepEqual(got.body.custom, { decision_stage: '稟議中' });
});

test('account custom fields: integer type and partial merge', async () => {
  const created = await call(USER.fujino, 'POST', '/accounts', { name: 'カスタム取引先', custom: { employees: 120 } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.custom, { employees: 120 });
  const bad = await call(USER.fujino, 'PATCH', `/accounts/${created.body.id}`, { version: 1, custom: { employees: 1.5 } });
  assert.equal(bad.status, 422);
  const ok = await call(USER.fujino, 'PATCH', `/accounts/${created.body.id}`, { version: 1, custom: { employees: 240 } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.custom, { employees: 240 });
  const detail = await call(USER.fujino, 'GET', `/accounts/${created.body.id}`);
  assert.deepEqual(detail.body.custom, { employees: 240 });
});

test('a new required custom field applies to creates and partial updates', async () => {
  const denied = await call(USER.aoki, 'POST', '/custom-fields', { objectType: 'deal', key: 'cost_center', label: '原価センター', type: 'text', required: true });
  assert.equal(denied.status, 403);
  const def = await call(USER.director, 'POST', '/custom-fields', { objectType: 'deal', key: 'cost_center', label: '原価センター', type: 'text', required: true });
  assert.equal(def.status, 201);
  const accounts = (await call(USER.aoki, 'GET', '/accounts')).body;
  const base = { accountId: accounts[0].id, amount: 500000, closeDate: '2027-03-31' };
  assert.equal((await call(USER.aoki, 'POST', '/deals', { ...base, name: '必須なし' })).status, 422);
  const created = await call(USER.aoki, 'POST', '/deals', { ...base, name: '必須あり', custom: { cost_center: 'CC-100', competitor: '競合Z' } });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.custom, { competitor: '競合Z', cost_center: 'CC-100' });
  // clearing a required field is refused and leaves the deal untouched
  const clear = await call(USER.aoki, 'PATCH', `/deals/${created.body.id}`, { version: created.body.version, custom: { cost_center: '' } });
  assert.equal(clear.status, 422);
  const unchanged = await call(USER.aoki, 'GET', `/deals/${created.body.id}`);
  assert.equal(unchanged.body.version, created.body.version);
  assert.deepEqual(unchanged.body.custom, { competitor: '競合Z', cost_center: 'CC-100' });
  // editing an unrelated field works without resending custom
  assert.equal((await call(USER.aoki, 'PATCH', `/deals/${created.body.id}`, { version: created.body.version, nextStep: '見積送付' })).status, 200);
});

test('contacts and leads accept custom values validated against their own definitions', async () => {
  const tagDef = await call(USER.director, 'POST', '/custom-fields', { objectType: 'contact', key: 'contact_tag', label: '担当者タグ', type: 'text' });
  assert.equal(tagDef.status, 201);
  const gradeDef = await call(USER.director, 'POST', '/custom-fields', { objectType: 'lead', key: 'lead_grade', label: 'リード評価', type: 'select', options: ['A', 'B'], required: true });
  assert.equal(gradeDef.status, 201);
  const accounts = (await call(USER.aoki, 'GET', '/accounts')).body;
  const badContact = await call(USER.aoki, 'POST', '/contacts', { accountId: accounts[0].id, name: '未知タグ担当者', custom: { nope: 'x' } });
  assert.equal(badContact.status, 422);
  const contact = await call(USER.aoki, 'POST', '/contacts', { accountId: accounts[0].id, name: 'カスタム担当者', custom: { contact_tag: '決裁関与' } });
  assert.equal(contact.status, 201);
  assert.deepEqual(contact.body.custom, { contact_tag: '決裁関与' });
  const contactUpd = await call(USER.aoki, 'PATCH', '/contacts/' + contact.body.id, { version: 1, custom: { contact_tag: '技術窓口' } });
  assert.equal(contactUpd.status, 200);
  assert.deepEqual(contactUpd.body.custom, { contact_tag: '技術窓口' });
  // required custom field on leads: create without it is refused, valid value is stored, clearing it is refused
  assert.equal((await call(USER.aoki, 'POST', '/leads', { companyName: 'カスタムリード必須なし' })).status, 422);
  assert.equal((await call(USER.aoki, 'POST', '/leads', { companyName: 'カスタムリード不正値', custom: { lead_grade: 'C' } })).status, 422);
  const lead = await call(USER.aoki, 'POST', '/leads', { companyName: 'カスタムリード', custom: { lead_grade: 'A' } });
  assert.equal(lead.status, 201);
  assert.deepEqual(lead.body.custom, { lead_grade: 'A' });
  const cleared = await call(USER.aoki, 'PATCH', '/leads/' + lead.body.id, { version: 1, custom: { lead_grade: '' } });
  assert.equal(cleared.status, 422);
  const changed = await call(USER.aoki, 'PATCH', '/leads/' + lead.body.id, { version: 1, custom: { lead_grade: 'B' } });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body.custom, { lead_grade: 'B' });
});
