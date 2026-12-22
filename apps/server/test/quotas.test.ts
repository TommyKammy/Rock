import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';

const DB = 'rock_mvp_test_quotas';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const today = async (offset = 0) => (await rows('select (current_date + $1::int)::text as d', [offset]))[0].d;

test('quota API enforces visibility, manager/admin permissions, and validation', async () => {
  const q = await get(USER.aoki, '/quotas');
  assert.match(q.month, /^\d{4}-\d{2}$/);
  assert.deepEqual(q.rows.map((r: any) => r.owner_id), [USER.aoki], 'rep sees only own target row');
  assert.ok(q.rows.every((r: any) => r.quota_amount === null && r.gap_amount === null));
  const east = await get(USER.east, '/quotas');
  assert.ok(east.rows.some((r: any) => r.owner_id === USER.aoki)); assert.ok(east.rows.some((r: any) => r.owner_id === USER.fujino));
  assert.equal(east.rows.some((r: any) => r.owner_id === USER.koyanagi), false, 'east cannot see west reps');
  const director = await get(USER.director, '/quotas');
  assert.ok(director.rows.length > east.rows.length);

  assert.equal((await call(USER.aoki, 'PUT', '/quotas', { month: q.month, ownerId: USER.aoki, amount: 5_000_000 })).status, 403);
  const denied = (await rows("select count(*)::int as n from rock.audit_event where action = 'quota.set' and outcome = 'denied'"))[0].n;
  assert.ok(denied >= 1);
  assert.equal((await call(USER.east, 'PUT', '/quotas', { month: q.month, ownerId: USER.koyanagi, amount: 1 })).status, 422, 'manager cannot set quotas outside visible team');
  for (const bad of [
    { month: q.month, ownerId: USER.aoki, amount: -1 }, { month: q.month, ownerId: USER.aoki, amount: 1.5 }, { month: q.month, ownerId: USER.aoki, amount: '100' },
    { month: '2026-13', ownerId: USER.aoki, amount: 1 }, { month: '2026-1', ownerId: USER.aoki, amount: 1 }, { month: q.month, ownerId: 'bad', amount: 1 },
    { month: q.month, ownerId: USER.aoki, amount: 1, extra: true },
  ]) assert.equal((await call(USER.east, 'PUT', '/quotas', bad)).status, 422, JSON.stringify(bad));
  assert.equal((await call(USER.east, 'GET', '/quotas?month=bad')).status, 422);
  assert.equal((await call(null, 'GET', '/quotas')).status, 401);
});

test('manager sets, updates and clears monthly targets; landing = won + weighted open pipeline; totals reconcile', async () => {
  const current = await get(USER.east, '/quotas');
  const month = current.month;
  assert.equal((await call(USER.east, 'PUT', '/quotas', { month, ownerId: USER.aoki, amount: 12_345_000 })).status, 200);
  assert.equal((await call(USER.east, 'PUT', '/quotas', { month, ownerId: USER.east, amount: 20_000_000 })).status, 200);
  const data = await get(USER.east, '/quotas?month=' + month);
  const aoki = data.rows.find((r: any) => r.owner_id === USER.aoki);
  assert.equal(aoki.quota_amount, 12_345_000);
  assert.equal(aoki.landing_amount, aoki.won_amount + aoki.weighted_open);
  assert.equal(aoki.gap_amount, aoki.landing_amount - aoki.quota_amount);
  // Independent SQL check of weighted open pipeline for aoki in the selected month.
  const monthDate = month + '-01';
  const expected = (await rows(
    `select coalesce(sum(case when stage in ('contact','discovery','proposal','negotiation') and to_char(close_date,'YYYY-MM') = $2 then ((amount * (case stage when 'contact' then 10 when 'discovery' then 25 when 'proposal' then 50 when 'negotiation' then 75 else 0 end) + 50) / 100) else 0 end),0)::bigint as w,
       coalesce(sum(case when stage = 'won' and to_char(close_date,'YYYY-MM') = $2 then amount else 0 end),0)::bigint as won
       from rock.deal where tenant_id = $1 and owner_id = $3 and archived_at is null`, [TENANT, month, USER.aoki]))[0];
  assert.equal(aoki.weighted_open, Number(expected.w));
  assert.equal(aoki.won_amount, Number(expected.won));
  assert.equal(data.totals.quota_amount, 32_345_000);
  assert.equal(data.totals.quota_owners, 2);
  assert.equal(data.rows.filter((r: any) => r.quota_amount === null).length, data.rows.length - 2);
  const targeted = data.rows.filter((r: any) => r.quota_amount !== null);
  assert.equal(data.totals.landing_amount, targeted.reduce((n: number, r: any) => n + r.landing_amount, 0));
  assert.equal(data.totals.gap_amount, data.totals.landing_amount - data.totals.quota_amount);
  // Rep sees only their own target and gap.
  const rep = await get(USER.aoki, '/quotas?month=' + month);
  assert.equal(rep.rows.length, 1); assert.equal(rep.rows[0].quota_amount, 12_345_000);
  // Update, audit and outbox; clearing removes the target.
  assert.equal((await call(USER.east, 'PUT', '/quotas', { month, ownerId: USER.aoki, amount: 15_000_000 })).status, 200);
  assert.equal((await get(USER.aoki, '/quotas?month=' + month)).rows[0].quota_amount, 15_000_000);
  assert.equal((await call(USER.east, 'PUT', '/quotas', { month, ownerId: USER.aoki, amount: null })).status, 200);
  const cleared = (await get(USER.aoki, '/quotas?month=' + month)).rows[0];
  assert.equal(cleared.quota_amount, null); assert.equal(cleared.gap_amount, null);
  assert.equal((await rows('select count(*)::int as n from rock.quota where tenant_id=$1 and user_id=$2 and month=$3::date', [TENANT, USER.aoki, monthDate]))[0].n, 0);
  assert.ok((await rows("select count(*)::int as n from rock.audit_event where action='quota.set' and outcome='success' and object_id=$1", [USER.aoki]))[0].n >= 3);
  assert.ok((await rows("select count(*)::int as n from rock.outbox_event where event_type='quota.updated' and aggregate_id=$1", [USER.aoki]))[0].n >= 3);
  // A different month is isolated.
  const otherMonth = '2031-02';
  assert.equal((await call(USER.east, 'PUT', '/quotas', { month: otherMonth, ownerId: USER.aoki, amount: 7_000_000 })).status, 200);
  assert.equal((await get(USER.aoki, '/quotas?month=' + month)).rows[0].quota_amount, null);
  assert.equal((await get(USER.aoki, '/quotas?month=' + otherMonth)).rows[0].quota_amount, 7_000_000);
});

test('structured next step due date: validation, overdue attention, event history and no effect on customer-contact stall clock', async () => {
  const accounts = await get(USER.aoki, '/accounts');
  const yesterday = await today(-1); const tomorrow = await today(1);
  const created = await call(USER.aoki, 'POST', '/deals', { name: '次期一手の期限検証', accountId: accounts[0].id, amount: 1_000_000, closeDate: tomorrow, stage: 'discovery', nextStep: '見積を送る', nextStepDueDate: yesterday });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const deal = created.body;
  assert.deepEqual([deal.next_step, deal.next_step_due_date, deal.is_next_step_overdue, deal.is_stalled], ['見積を送る', yesterday, true, false]);
  const overview = await get(USER.aoki, '/overview');
  assert.ok(overview.attention.some((d: any) => d.id === deal.id && d.is_next_step_overdue === true), 'overdue next step appears in attention');

  // Invalid dates and unknown keys are rejected without creating a deal.
  for (const bad of [{ nextStepDueDate: 'not-a-date' }, { nextStepDueDate: '2027-02-30' }, { nextStepDueDate: 20270101 }, { nextStepDueDate: yesterday, unknownField: 1 }]) {
    const r = await call(USER.aoki, 'POST', '/deals', { name: 'bad', accountId: accounts[0].id, amount: 1, closeDate: tomorrow, ...bad });
    assert.equal(r.status, 422, JSON.stringify(bad) + ' ' + JSON.stringify(r.body));
  }

  // Push the due date into the future: leaves attention, writes a next_step history entry, keeps the contact clock untouched.
  const patched = await call(USER.aoki, 'PATCH', '/deals/' + deal.id, { version: deal.version, nextStepDueDate: tomorrow });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.deepEqual([patched.body.next_step_due_date, patched.body.is_next_step_overdue, patched.body.last_contact_at], [tomorrow, false, null]);
  assert.ok(patched.body.events.some((e: any) => e.kind === 'next_step' && e.body === '次の一手の期限' && e.old_value === yesterday && e.new_value === tomorrow));
  assert.equal((await get(USER.aoki, '/overview')).attention.some((d: any) => d.id === deal.id), false);
  const audit = (await rows("select detail from rock.audit_event where action='deal.update' and object_id=$1 order by id desc limit 1", [deal.id]))[0];
  assert.ok(audit.detail.fields.includes('next_step_due_date'));
  // Editing only the due date still requires a current version and is a customer-contact-neutral edit.
  assert.equal((await call(USER.aoki, 'PATCH', '/deals/' + deal.id, { version: deal.version, nextStepDueDate: yesterday })).status, 409);
  const cleared = await call(USER.aoki, 'PATCH', '/deals/' + deal.id, { version: patched.body.version, nextStepDueDate: null });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.deepEqual([cleared.body.next_step_due_date, cleared.body.is_next_step_overdue], [null, false]);
  assert.equal(cleared.body.last_contact_at, null);
  // An old customer-contact stall is not cleared by a next-step due date edit.
  await db.write((q) => q("update rock.deal set last_contact_at = now() - interval '20 days', created_at = now() - interval '20 days' where id = $1", [deal.id]));
  const stale = (await get(USER.aoki, '/deals/' + deal.id));
  assert.equal(stale.is_stalled, true);
  const dueSet = await call(USER.aoki, 'PATCH', '/deals/' + deal.id, { version: cleared.body.version, nextStepDueDate: tomorrow });
  assert.equal(dueSet.status, 200);
  assert.equal(dueSet.body.is_stalled, true, 'structured next-step edit is not a customer contact');
});
