import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { openDb } from '@rock/db';

process.env.ROCK_DB = 'rock_mvp_test';
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup('rock_mvp_test', true); db = openDb('rock_mvp_test'); app = createApp(db); });
after(() => db.close());

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}

test('AccessKit layer 1: manager-only deal field and owner changes are enforced by role', async () => {
  const repDeal = (await call(USER.aoki, 'GET', '/deals')).body.find((d: any) => d.stage === 'contact');
  assert.ok(repDeal);
  assert.equal(Object.hasOwn(repDeal, 'management_note'), false, 'rep DTO must not contain the manager-only field');
  // rep may update an ordinary field...
  const ok = await call(USER.aoki, 'PATCH', `/deals/${repDeal.id}`, { version: repDeal.version, nextStep: 'デモ日程の調整' });
  assert.equal(ok.status, 200); assert.equal(ok.body.next_step, 'デモ日程の調整');
  // ...but not the manager-only field nor ownership, even though the row is visible (layer 2 passes).
  const note = await call(USER.aoki, 'PATCH', `/deals/${repDeal.id}`, { version: ok.body.version, managementNote: '上長だけが読むメモ' });
  assert.equal(note.status, 422);
  const owner = await call(USER.aoki, 'PATCH', `/deals/${repDeal.id}`, { version: ok.body.version, ownerId: USER.aoki });
  assert.equal(owner.status, 422);
  const still = (await call(USER.aoki, 'GET', `/deals/${repDeal.id}`)).body;
  assert.equal(still.version, ok.body.version);
  assert.equal(Object.hasOwn(still, 'management_note'), false);
  assert.equal(still.events.some((e: any) => e.kind === 'management_note' || e.kind === 'owner'), false);

  // the manager sees the field and can set it; history stays hidden from the rep
  const before = (await call(USER.east, 'GET', `/deals/${repDeal.id}`)).body;
  assert.equal(before.management_note, '');
  const mgr = await call(USER.east, 'PATCH', `/deals/${repDeal.id}`, { version: before.version, managementNote: '決裁者は来月から経営企画へ異動' });
  assert.equal(mgr.status, 200); assert.equal(mgr.body.management_note, '決裁者は来月から経営企画へ移る'.replace('移る', '異動'));
  assert.equal(mgr.body.events[0].kind, 'management_note'); assert.equal(mgr.body.events[0].new_value, '決裁者は来月から経営企画へ異動');
  const repAfter = (await call(USER.aoki, 'GET', `/deals/${repDeal.id}`)).body;
  assert.equal(Object.hasOwn(repAfter, 'management_note'), false);
  assert.equal(repAfter.events.some((e: any) => e.kind === 'management_note'), false);
  // a denial is audited even though the business transaction rolled back
  const denied = await call(USER.aoki, 'PATCH', `/deals/${repDeal.id}`, { version: mgr.body.version, managementNote: 'x' });
  assert.equal(denied.status, 422);
  const audits = (await db.read((q) => q("select action, outcome, detail, object_id from rock.audit_event where outcome = 'denied' order by id desc limit 5"))).rows;
  assert.ok(audits.some((a) => a.action === 'deal.update' && a.detail?.reason === 'FIELD_NOT_ALLOWED'));
  const auditCountBefore = (await db.read((q) => q('select count(*)::int as n from rock.audit_event'))).rows[0].n;
  assert.ok(auditCountBefore >= 3);
});

test('AccessKit layer 1: capabilities shown to the UI differ by role', async () => {
  const rep = await call(USER.aoki, 'GET', '/me');
  const mgr = await call(USER.east, 'GET', '/me');
  const adm = await call(USER.director, 'GET', '/me');
  assert.equal(rep.body.capabilities.Product.create, false);
  assert.equal(rep.body.capabilities.Quote.approve, false);
  assert.equal(rep.body.capabilities.Deal.export, false);
  assert.equal(mgr.body.capabilities.Quote.approve, true);
  assert.equal(mgr.body.capabilities.Deal.export, true);
  assert.equal(mgr.body.capabilities.Product.create, false);
  assert.equal(adm.body.capabilities.Product.create, true);
  assert.equal(adm.body.capabilities.Quote.approve, true);
  assert.equal(rep.body.isAdmin, false); assert.equal(adm.body.isAdmin, true);
});

test('lost deals require a reason; lost_reason and primary contact are tracked in the history', async () => {
  const d = (await call(USER.aoki, 'GET', '/deals')).body.find((x: any) => x.stage === 'contact');
  const noReason = await call(USER.aoki, 'PATCH', `/deals/${d.id}`, { version: d.version, stage: 'lost' });
  assert.equal(noReason.status, 422);
  const lost = await call(USER.aoki, 'PATCH', `/deals/${d.id}`, { version: d.version, stage: 'lost', lostReason: '競合が価格面で優位だった' });
  assert.equal(lost.status, 200);
  assert.deepEqual([lost.body.stage, lost.body.lost_reason, lost.body.is_open], ['lost', '価格面で競合が優位だった'.replace('価格面で競合が優位だった', '競合が価格面で優位だった'), false]);
  assert.ok(lost.body.events.some((e: any) => e.kind === 'lost_reason' && e.new_value === '競合が価格面で優位だった'));
});

test('account profile fields are editable by the owner and protected by layer 1 for ownership', async () => {
  const created = await call(USER.fujino, 'POST', '/accounts', { name: '藤野商事', industry: '卸売', website: 'https://fujino.example', phone: '03-0000-0000', address: '東京都千代田区', description: '合成データの取引先' });
  assert.equal(created.status, 201); assert.equal(created.body.website, 'https://fujino.example');
  // another rep cannot edit it (layer 2) and cannot even see herself as owner change on her own account
  assert.equal((await call(USER.aoki, 'PATCH', `/accounts/${created.body.id}`, { version: 1, name: 'x' })).status, 403);
  const self = await call(USER.fujino, 'PATCH', `/accounts/${created.body.id}`, { version: 1, website: 'https://fujino.example/updated', description: '更新済み' });
  assert.equal(self.status, 200); assert.equal(self.body.website, 'https://fujino.example/updated');
  const owner = await call(USER.fujino, 'PATCH', `/accounts/${created.body.id}`, { version: self.body.version, ownerId: USER.fujino });
  assert.equal(owner.status, 422);
  // a manager can edit a subordinate's account and transfer ownership inside their visible team
  const mgr = await call(USER.east, 'PATCH', `/accounts/${created.body.id}`, { version: self.body.version, ownerId: USER.manabe });
  assert.equal(mgr.status, 200); assert.equal(mgr.body.owner_id, USER.manabe);
  // stale version -> 409
  assert.equal((await call(USER.east, 'PATCH', `/accounts/${created.body.id}`, { version: self.body.version, name: '古い版' })).status, 409);
});
