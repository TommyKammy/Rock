import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { openDb } from '@rock/db';
import { USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';

process.env.ROCK_APPROVAL_ENGINE = 'host';
process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
delete process.env.ROCK_DRAFLOW_DISABLED;
const DB = 'rock_mvp_test_quote_archive';
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const ok = async (user: string, method: string, path: string, body?: unknown, status = 200) => { const r = await call(user, method, path, body); assert.equal(r.status, status, method + ' ' + path + ' -> ' + r.status + ' ' + JSON.stringify(r.body)); return r.body; };
const one = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows[0];
const countAudit = async (action: string, id: string) => Number((await one("select count(*)::int as n from rock.audit_event where action=$1 and object_id=$2 and outcome='success'", [action, id])).n);
const countOutbox = async (type: string, id: string) => Number((await one('select count(*)::int as n from rock.outbox_event where event_type=$1 and aggregate_id=$2', [type, id])).n);
async function fixture(discount?: number) {
  const deals = (await ok(USER.aoki, 'GET', '/deals')).filter((d: any) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
  const deal = deals[0];
  const catalog = await ok(USER.aoki, 'GET', '/products');
  const ins = catalog.find((p: any) => p.code === 'SRV-INS'); assert.ok(ins);
  const q = await ok(USER.aoki, 'POST', '/quotes', { dealId: deal.id, title: 'アーカイブ検証見積', lines: [{ productId: ins.id, quantity: 1, ...(discount !== undefined ? { discountPercent: discount } : {}) }] }, 201);
  return { q, deal };
}

test('cancelled quotes can be archived and restored without changing status; non-cancelled, visibility, version and approvals are guarded', async () => {
  const { q } = await fixture(15); // requires approval
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/archive', { version: 1 })).status, 409, 'draft cannot be archived');
  const submitted = await ok(USER.aoki, 'POST', '/quotes/' + q.id + '/submit', { version: 1 });
  assert.equal(submitted.status, 'pending_approval');
  const approvalId = submitted.latest_approval.id;
  assert.ok((await ok(USER.east, 'GET', '/approvals?status=all')).some((a: any) => a.id === approvalId), 'approval is visible before archive');
  const cancelled = await ok(USER.aoki, 'POST', '/quotes/' + q.id + '/cancel', { version: 2 });
  assert.deepEqual([cancelled.status, cancelled.version], ['cancelled', 3]);
  // Other reps cannot see or archive this quote; version and unknown keys are validated.
  assert.equal((await call(USER.koyanagi, 'POST', '/quotes/' + q.id + '/archive', { version: 3 })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/archive', { version: 2 })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/archive', { version: 3, force: true })).status, 422);
  assert.equal((await call(null, 'POST', '/quotes/' + q.id + '/archive', { version: 3 })).status, 401);
  const archived = await ok(USER.aoki, 'POST', '/quotes/' + q.id + '/archive', { version: 3 });
  assert.deepEqual(archived, { id: q.id, archived: true });
  const rowAfter = await one('select status, archived_at, version from rock.quote where id=$1', [q.id]);
  assert.deepEqual([rowAfter.status, rowAfter.version], ['cancelled', 4]); assert.ok(rowAfter.archived_at !== null);
  assert.equal(await countAudit('quote.archive', q.id), 1); assert.equal(await countOutbox('quote.archived', q.id), 1);
  // Archived quotes vanish from normal list/detail and from approval history; archived listing shows them to visible owners only.
  assert.equal((await ok(USER.aoki, 'GET', '/quotes')).some((x: any) => x.id === q.id), false);
  assert.equal((await call(USER.aoki, 'GET', '/quotes/' + q.id)).status, 404);
  assert.equal((await ok(USER.east, 'GET', '/approvals?status=all')).some((a: any) => a.id === approvalId), false, 'approval history hides archived quotes');
  assert.equal((await ok(USER.west, 'GET', '/quotes?archived=1')).some((x: any) => x.id === q.id), false, 'west manager cannot see another team quote');
  const listed = await ok(USER.aoki, 'GET', '/quotes?archived=1');
  const row = listed.find((x: any) => x.id === q.id);
  assert.ok(row && row.archived_at !== null && row.parent_deal_archived_at === null && row.status === 'cancelled' && row.version === 4);
  assert.equal(row.latest_approval.status, 'superseded');
  assert.equal((await ok(USER.koyanagi, 'GET', '/quotes?archived=1')).some((x: any) => x.id === q.id), false);
  // Archived quote cannot be mutated/cancelled/re-archived; restore validates visibility and version.
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/cancel', { version: 4 })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/archive', { version: 4 })).status, 404);
  assert.equal((await call(USER.koyanagi, 'POST', '/quotes/' + q.id + '/restore', { version: 4 })).status, 404);
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/restore', { version: 3 })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/restore', { version: 4, extra: 1 })).status, 422);
  const restored = await ok(USER.east, 'POST', '/quotes/' + q.id + '/restore', { version: 4 });
  assert.deepEqual(restored, { id: q.id, restored: true });
  const rowRestored = await one('select status, archived_at, version from rock.quote where id=$1', [q.id]);
  assert.deepEqual([rowRestored.status, rowRestored.archived_at, rowRestored.version], ['cancelled', null, 5], 'restore keeps the cancelled status');
  assert.equal(await countAudit('quote.restore', q.id), 1); assert.equal(await countOutbox('quote.restored', q.id), 1);
  const detail = await ok(USER.aoki, 'GET', '/quotes/' + q.id);
  assert.deepEqual([detail.status, detail.version, detail.archived_at, detail.latest_approval.status], ['cancelled', 5, null, 'superseded']);
  assert.equal((await ok(USER.aoki, 'GET', '/quotes')).some((x: any) => x.id === q.id), true);
  assert.equal((await ok(USER.aoki, 'GET', '/quotes?archived=1')).some((x: any) => x.id === q.id), false);
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/restore', { version: 5 })).status, 404);
  // Restored cancelled quote still cannot be edited or confirmed.
  assert.equal((await call(USER.aoki, 'PATCH', '/quotes/' + q.id, { version: 5, title: '変更' })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', '/quotes/' + q.id + '/confirm', { version: 5 })).status, 409);
  assert.equal(await countOutbox('quote.archived', q.id), 1);
});

test('archived quote restore is blocked while its parent deal is archived; archive listing still shows it with the parent state', async () => {
  const { q, deal } = await fixture();
  const cancelled = await ok(USER.aoki, 'POST', '/quotes/' + q.id + '/cancel', { version: 1 });
  assert.deepEqual([cancelled.status, cancelled.version], ['cancelled', 2]);
  // A manager can archive a subordinate's cancelled quote; status must remain cancelled.
  assert.equal((await call(USER.koyanagi, 'POST', '/quotes/' + q.id + '/archive', { version: 2 })).status, 404);
  await ok(USER.east, 'POST', '/quotes/' + q.id + '/archive', { version: 2 });
  const row = await one('select status, archived_at, version from rock.quote where id=$1', [q.id]);
  assert.deepEqual([row.status, row.version], ['cancelled', 3]); assert.ok(row.archived_at !== null);
  // Simulate the parent deal being archived (retention also soft-archives deals by setting archived_at).
  await db.write((q) => q('update rock.deal set archived_at = now() where id = $1', [deal.id]));
  const listed = await ok(USER.aoki, 'GET', '/quotes?archived=1');
  const archivedRow = listed.find((x: any) => x.id === q.id);
  assert.ok(archivedRow, 'archived quote stays visible in archived list while parent deal is archived');
  assert.ok(archivedRow.parent_deal_archived_at !== null);
  const blocked = await call(USER.aoki, 'POST', '/quotes/' + q.id + '/restore', { version: 3 });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.ok(blocked.body.error.includes('親商談がアーカイブ'));
  assert.ok((await one('select archived_at from rock.quote where id=$1', [q.id])).archived_at !== null, 'blocked restore leaves quote archived');
  assert.equal(await countAudit('quote.restore', q.id), 0);
  // Restore the parent deal, then the quote can be restored (still cancelled) and appears again.
  await db.write((q) => q('update rock.deal set archived_at = null where id = $1', [deal.id]));
  const restored = await ok(USER.aoki, 'POST', '/quotes/' + q.id + '/restore', { version: 3 });
  assert.deepEqual(restored, { id: q.id, restored: true });
  const detail = await ok(USER.aoki, 'GET', '/quotes/' + q.id);
  assert.deepEqual([detail.status, detail.archived_at, detail.version], ['cancelled', null, 4]);
  assert.equal((await ok(USER.aoki, 'GET', '/quotes')).some((x: any) => x.id === q.id), true);
});
