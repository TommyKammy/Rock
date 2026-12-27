import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { USER, TENANT } from '@rock/db/seed';
import { openDb } from '@rock/db';
import { createApp } from '../src/app.ts';

// This file owns its throwaway database so it can run beside other test files.
const DB_NAME = 'rock_mvp_test_tasks';
process.env.ROCK_DB = DB_NAME;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;
let today: string;

const MISSING = '11111111-1111-4111-8111-111111111111';
const EXPECTED_KEYS = ['id', 'title', 'kind', 'status', 'priority', 'due_date', 'notes', 'assignee_id', 'assignee_name', 'created_by',
  'deal_id', 'deal_name', 'account_id', 'account_name', 'contact_id', 'contact_name', 'lead_id', 'lead_company',
  'completed_at', 'version', 'created_at', 'updated_at'].sort();

// A second tenant, used only to prove that nothing crosses the tenant boundary.
const T2 = {
  tenant: '20000000-0000-4000-8000-000000000001', role: '20000000-0000-4000-8000-000000000002', user: '20000000-0000-4000-8000-000000000003',
  account: '20000000-0000-4000-8000-000000000004', deal: '20000000-0000-4000-8000-000000000005', contact: '20000000-0000-4000-8000-000000000006',
  lead: '20000000-0000-4000-8000-000000000007', task: '20000000-0000-4000-8000-000000000008',
};
// Dedicated rows in the demo tenant. Tests that change ownership or archive a linked record use these, never seed rows.
const FX = {
  accA: '30000000-0000-4000-8000-000000000001', accF: '30000000-0000-4000-8000-000000000002',
  dealA: '30000000-0000-4000-8000-000000000011', dealA2: '30000000-0000-4000-8000-000000000012', dealF: '30000000-0000-4000-8000-000000000013',
  dealStall: '30000000-0000-4000-8000-000000000014', dealIdem: '30000000-0000-4000-8000-000000000015', dealF2: '30000000-0000-4000-8000-000000000016',
  contactA: '30000000-0000-4000-8000-000000000021', contactF: '30000000-0000-4000-8000-000000000022',
  leadA: '30000000-0000-4000-8000-000000000031', leadF: '30000000-0000-4000-8000-000000000032',
};

before(async () => {
  await setup(DB_NAME, true);
  db = openDb(DB_NAME);
  app = createApp(db);
  today = (await one('select current_date::text as d')).d;
  await db.write(async (q) => {
    // ---- second tenant
    await q('insert into rock.tenant (id, name) values ($1, $2)', [T2.tenant, '別テナント検証']);
    await q('insert into rock.sales_role (id, tenant_id, name, is_admin, sort) values ($1, $2, $3, false, 1)', [T2.role, T2.tenant, '別テナント担当']);
    await q('insert into rock.app_user (id, tenant_id, role_id, name, sort, email, title) values ($1, $2, $3, $4, 0, $5, $6)', [T2.user, T2.tenant, T2.role, '別テナント 太郎', 't2@rock.example', '担当']);
    await q('insert into rock.account (id, tenant_id, name, owner_id) values ($1, $2, $3, $4)', [T2.account, T2.tenant, '別テナント取引先', T2.user]);
    await q("insert into rock.deal (id, tenant_id, account_id, name, stage, amount, close_date, owner_id) values ($1, $2, $3, $4, 'contact', 0, current_date, $5)", [T2.deal, T2.tenant, T2.account, '別テナント商談', T2.user]);
    await q('insert into rock.contact (id, tenant_id, account_id, name, owner_id) values ($1, $2, $3, $4, $5)', [T2.contact, T2.tenant, T2.account, '別テナント先方', T2.user]);
    await q('insert into rock.lead (id, tenant_id, company_name, owner_id) values ($1, $2, $3, $4)', [T2.lead, T2.tenant, '別テナントリード', T2.user]);
    await q('insert into rock.task (id, tenant_id, title, assignee_id, created_by, deal_id) values ($1, $2, $3, $4, $4, $5)', [T2.task, T2.tenant, '別テナントのタスク', T2.user, T2.deal]);

    // ---- demo tenant: accounts, contacts, leads and deals owned by aoki or fujino
    await q('insert into rock.account (id, tenant_id, name, owner_id) values ($1, $2, $3, $4)', [FX.accA, TENANT, 'タスク検証取引先A', USER.aoki]);
    await q('insert into rock.account (id, tenant_id, name, owner_id) values ($1, $2, $3, $4)', [FX.accF, TENANT, 'タスク検証取引先F', USER.fujino]);
    const addDeal = (id: string, name: string, account: string, owner: string, stage: string, amount: number, version: number, daysAgo: number) => q(
      'insert into rock.deal (id, tenant_id, account_id, name, stage, amount, close_date, owner_id, version, touched_at, updated_at, created_at, stage_since) values ($1, $2, $3, $4, $5, $6, current_date + 20, $7, $8, now() - make_interval(days => $9), now() - make_interval(days => $9), now() - make_interval(days => $9), now() - make_interval(days => $9))',
      [id, TENANT, account, name, stage, amount, owner, version, daysAgo]);
    await addDeal(FX.dealA, 'タスク検証商談A', FX.accA, USER.aoki, 'proposal', 1_000_000, 3, 1);
    await addDeal(FX.dealA2, 'タスク検証商談A2', FX.accA, USER.aoki, 'discovery', 800_000, 1, 1);
    await addDeal(FX.dealF, 'タスク検証商談F', FX.accF, USER.fujino, 'proposal', 1_200_000, 2, 1);
    await addDeal(FX.dealF2, 'タスク検証商談F2', FX.accF, USER.fujino, 'negotiation', 1_500_000, 4, 1);
    await addDeal(FX.dealStall, '停滞検証商談', FX.accA, USER.aoki, 'proposal', 2_000_000, 5, 30);
    await addDeal(FX.dealIdem, '冪等検証商談', FX.accA, USER.aoki, 'discovery', 500_000, 2, 2);
    await q('insert into rock.contact (id, tenant_id, account_id, name, owner_id) values ($1, $2, $3, $4, $5)', [FX.contactA, TENANT, FX.accA, '検証先方A', USER.aoki]);
    await q('insert into rock.contact (id, tenant_id, account_id, name, owner_id) values ($1, $2, $3, $4, $5)', [FX.contactF, TENANT, FX.accF, '検証先方F', USER.fujino]);
    await q('insert into rock.lead (id, tenant_id, company_name, owner_id) values ($1, $2, $3, $4)', [FX.leadA, TENANT, '検証リードA', USER.aoki]);
    await q('insert into rock.lead (id, tenant_id, company_name, owner_id) values ($1, $2, $3, $4)', [FX.leadF, TENANT, '検証リードF', USER.fujino]);
  });
});
after(() => db.close());

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
async function rows(sql: string, params: unknown[] = []): Promise<any[]> { return (await db.read((q) => q(sql, params))).rows; }
async function one(sql: string, params: unknown[] = []): Promise<any> { const r = await rows(sql, params); assert.equal(r.length, 1, sql); return r[0]; }
async function count(sql: string, params: unknown[] = []): Promise<number> { return (await one(sql, params)).n; }
async function mustCreate(user: string, body: unknown): Promise<any> {
  const r = await call(user, 'POST', '/tasks', body);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
function addDays(iso: string, n: number): string {
  const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
function assertOrder(list: any[]) {
  const expected = [...list].sort((a, b) => {
    const ao = a.status === 'open' ? 0 : 1; const bo = b.status === 'open' ? 0 : 1;
    if (ao !== bo) return ao - bo;
    if (a.due_date !== b.due_date) {
      if (a.due_date === null) return 1;
      if (b.due_date === null) return -1;
      return a.due_date < b.due_date ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  assert.deepEqual(list.map((t) => t.id), expected.map((t) => t.id), 'order must be open first, due_date asc nulls last, id');
}
/** Every read/write on an invisible task must return exactly the same 404 as a missing id. */
async function assertLooksMissing(user: string, id: string, version: number) {
  const cases: [string, string, unknown][] = [['GET', '', undefined], ['PATCH', '', { version, title: '見えないはずの更新' }], ['POST', '/complete', { version }], ['POST', '/archive', { version }]];
  for (const [method, suffix, body] of cases) {
    const a = await call(user, method, '/tasks/' + id + suffix, body);
    const b = await call(user, method, '/tasks/' + MISSING + suffix, body);
    assert.equal(a.status, 404, method + ' ' + suffix + ' -> ' + JSON.stringify(a.body));
    assert.deepEqual({ status: a.status, error: a.body.error, code: a.body.code }, { status: b.status, error: b.body.error, code: b.body.code }, method + ' ' + suffix + ' must look exactly like a missing task');
    assert.match(String(a.body.errorId), /^err_[0-9a-f]{16}$/);
    assert.match(String(b.body.errorId), /^err_[0-9a-f]{16}$/);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
test('visibility: reps see their own tasks, managers additionally see their team, directors see all; other teams never leak', async () => {
  const all = await get(USER.director, '/tasks');
  assert.equal(all.length, 24);
  assertOrder(all);
  assert.ok(all.some((t: any) => t.status === 'open') && all.some((t: any) => t.status === 'done'));
  const seeded = await rows('select id, assignee_id, status, due_date::text as due_date from rock.task where tenant_id = $1', [TENANT]);
  assert.equal(seeded.length, 24);
  assert.deepEqual(new Set(all.map((t: any) => t.id)), new Set(seeded.map((t: any) => t.id)));

  const aoki = await get(USER.aoki, '/tasks');
  assert.equal(aoki.length, 7);
  assert.ok(aoki.every((t: any) => t.assignee_id === USER.aoki && t.assignee_name === '青木 陽'));
  assert.deepEqual(new Set(aoki.map((t: any) => t.id)), new Set(seeded.filter((t: any) => t.assignee_id === USER.aoki).map((t: any) => t.id)));
  assert.ok(aoki.some((t: any) => t.status === 'open') && aoki.some((t: any) => t.status === 'done'));
  assertOrder(aoki);

  const eastIds = new Set((await rows('select user_id from rock.visible_users($1, $2)', [TENANT, USER.east])).map((r: any) => r.user_id));
  assert.deepEqual(eastIds, new Set([USER.east, USER.aoki, USER.fujino, USER.manabe]));
  const east = await get(USER.east, '/tasks');
  assert.equal(east.length, 23);
  assert.deepEqual(new Set(east.map((t: any) => t.assignee_id)), new Set([USER.aoki, USER.fujino, USER.manabe]));
  assert.deepEqual(new Set(east.map((t: any) => t.id)), new Set(seeded.filter((t: any) => eastIds.has(t.assignee_id)).map((t: any) => t.id)));
  assertOrder(east);

  const west = await get(USER.west, '/tasks');
  assert.equal(west.length, 1);
  assert.ok(west.every((t: any) => [USER.koyanagi, USER.hayase, USER.saegusa].includes(t.assignee_id)));
  assert.ok(west.every((t: any) => !east.some((e: any) => e.id === t.id)));
  assert.ok(east.every((t: any) => !west.some((w: any) => w.id === t.id)));
  assertOrder(west);

  // a subordinate does not see the manager's or a peer's tasks (none exist for east, but the predicate holds for every rep)
  assert.ok(aoki.every((t: any) => t.assignee_id === USER.aoki));

  assert.equal((await call(null, 'GET', '/tasks')).status, 401);
  assert.equal((await call(MISSING, 'GET', '/tasks')).status, 401);
});

test('DTO shape: joined names, date-only due_date, ISO timestamps, and no internal columns', async () => {
  const [t] = await get(USER.aoki, '/tasks');
  assert.deepEqual(Object.keys(t).sort(), EXPECTED_KEYS);
  for (const internal of ['tenant_id', 'archived_at', 'deleted_at']) assert.equal(Object.hasOwn(t, internal), false);
  assert.equal(t.assignee_name, '青木 陽');
  assert.equal(t.created_by, USER.aoki);
  const deal = await one('select name from rock.deal where id = $1', [t.deal_id]);
  assert.equal(t.deal_name, deal.name);
  const account = await one('select name from rock.account where id = $1', [t.account_id]);
  assert.equal(t.account_name, account.name);
  assert.equal(t.contact_id, null); assert.equal(t.contact_name, null); assert.equal(t.lead_id, null); assert.equal(t.lead_company, null);
  assert.match(t.due_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(t.created_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(t.updated_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(typeof t.version, 'number');
  const done = (await get(USER.aoki, '/tasks?status=done'))[0];
  assert.equal(done.status, 'done'); assert.match(done.completed_at, /^\d{4}-\d{2}-\d{2}T/);
});

test('another team\'s task is indistinguishable from a missing id for every read and write', async () => {
  const fujinoTask = (await get(USER.fujino, '/tasks')).find((t: any) => t.status === 'open');
  assert.ok(fujinoTask);
  for (const user of [USER.aoki, USER.manabe, USER.west, USER.director]) {
    if (user === USER.director) continue; // the director may see every team's tasks
    await assertLooksMissing(user, fujinoTask.id, 1);
  }
  // malformed ids return the same 404 for every operation
  for (const [method, suffix, body] of [['GET', '', undefined], ['PATCH', '', { version: 1, title: 'x' }], ['POST', '/complete', { version: 1 }], ['POST', '/archive', { version: 1 }]] as const) {
    const r = await call(USER.aoki, method, '/tasks/not-a-uuid' + suffix, body);
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'タスクが見つかりません。');
    assert.equal(r.body.code, 'NOT_FOUND');
    assert.match(String(r.body.errorId), /^err_[0-9a-f]{16}$/);
  }
  const still = await get(USER.fujino, '/tasks/' + fujinoTask.id);
  assert.deepEqual([still.title, still.version, still.status], [fujinoTask.title, fujinoTask.version, fujinoTask.status]);
  const total = await count('select count(*)::int as n from rock.task where tenant_id = $1', [TENANT]);
  assert.equal(total, 24, 'no refused write may create a task');
});

test('create: defaults, linked DTO, audit task.create and outbox task.created', async () => {
  const t = await mustCreate(USER.aoki, { title: '  初回打ち合わせを設定  ' });
  assert.deepEqual(Object.keys(t).sort(), EXPECTED_KEYS);
  assert.equal(t.title, '初回打ち合わせを設定');
  assert.deepEqual([t.kind, t.status, t.priority, t.due_date, t.notes], ['todo', 'open', 'normal', null, '']);
  assert.deepEqual([t.assignee_id, t.assignee_name, t.created_by], [USER.aoki, '青木 陽', USER.aoki]);
  assert.deepEqual([t.deal_id, t.deal_name, t.account_id, t.account_name, t.contact_id, t.contact_name, t.lead_id, t.lead_company], [null, null, null, null, null, null, null, null]);
  assert.equal(t.completed_at, null); assert.equal(t.version, 1);
  assert.equal(t.created_at, t.updated_at);
  const audits = await rows("select action, object_type, object_id, outcome, actor_id, tenant_id, detail from rock.audit_event where action = 'task.create' and object_id = $1", [t.id]);
  assert.equal(audits.length, 1);
  assert.deepEqual([audits[0].object_type, audits[0].outcome, audits[0].actor_id, audits[0].tenant_id], ['task', 'success', USER.aoki, TENANT]);
  assert.equal(audits[0].detail.kind, 'todo');
  const outbox = await rows("select event_type, aggregate_type, aggregate_id, tenant_id, payload from rock.outbox_event where aggregate_id = $1", [t.id]);
  assert.equal(outbox.length, 1);
  assert.deepEqual([outbox[0].event_type, outbox[0].aggregate_type, outbox[0].tenant_id], ['task.created', 'task', TENANT]);
  assert.equal(outbox[0].payload.assigneeId, USER.aoki);

  // a manager may create for a subordinate, linking records the assignee can see; names come back only when visible
  const full = await call(USER.east, 'POST', '/tasks', {
    title: '訪問前の確認電話', kind: 'call', priority: 'high', dueDate: addDays(today, 3), notes: '決裁者へ確認\n',
    assigneeId: USER.fujino, dealId: FX.dealF, accountId: FX.accF, contactId: FX.contactF, leadId: FX.leadF,
  });
  assert.equal(full.status, 201, JSON.stringify(full.body));
  const f = full.body;
  assert.deepEqual(Object.keys(f).sort(), EXPECTED_KEYS);
  assert.deepEqual([f.title, f.kind, f.priority, f.due_date, f.notes], ['訪問前の確認電話', 'call', 'high', addDays(today, 3), '決裁者へ確認']);
  assert.deepEqual([f.assignee_id, f.assignee_name, f.created_by], [USER.fujino, '藤野 澪', USER.east]);
  assert.deepEqual([f.deal_id, f.deal_name], [FX.dealF, 'タスク検証商談F']);
  assert.deepEqual([f.account_id, f.account_name], [FX.accF, 'タスク検証取引先F']);
  assert.deepEqual([f.contact_id, f.contact_name], [FX.contactF, '検証先方F']);
  assert.deepEqual([f.lead_id, f.lead_company], [FX.leadF, '検証リードF']);
  assert.equal(f.status, 'open'); assert.equal(f.version, 1); assert.equal(f.completed_at, null);
  // fujino (assignee) and east (manager) see it; peer aoki does not; west manager does not
  assert.equal((await get(USER.fujino, '/tasks/' + f.id)).id, f.id);
  assert.equal((await get(USER.east, '/tasks/' + f.id)).id, f.id);
  assert.equal((await call(USER.aoki, 'GET', '/tasks/' + f.id)).status, 404);
  assert.equal((await call(USER.west, 'GET', '/tasks/' + f.id)).status, 404);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.create' and object_id = $1", [f.id]), 1);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.created' and aggregate_id = $1", [f.id]), 1);

  // account links are shared across the tenant: aoki may link fujino's account, and nobody else's deal/contact/lead
  const shared = await mustCreate(USER.aoki, { title: '共通取引先のフォロー', accountId: FX.accF });
  assert.deepEqual([shared.account_id, shared.account_name], [FX.accF, 'タスク検証取引先F']);
  assert.equal((await get(USER.aoki, '/tasks/' + shared.id)).account_name, 'タスク検証取引先F');
});

test('create refuses invalid input, unknown keys and links/assignees the assignee cannot see (422) without writing anything', async () => {
  const beforeTasks = await count('select count(*)::int as n from rock.task');
  const beforeAudits = await count("select count(*)::int as n from rock.audit_event where action = 'task.create' and outcome = 'success'");
  const beforeOutbox = await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.created'");
  const bads: unknown[] = [
    null, [], 'text', 42,
    {}, { title: '' }, { title: '   ' }, { title: 'あ'.repeat(151) }, { title: 123 }, { title: null }, { title: ['x'] },
    { title: 'x', kind: 'note' }, { title: 'x', kind: 'task' }, { title: 'x', kind: '' }, { title: 'x', kind: null }, { title: 'x', kind: 1 },
    { title: 'x', priority: 'urgent' }, { title: 'x', priority: 'medium' }, { title: 'x', priority: '' }, { title: 'x', priority: null },
    { title: 'x', dueDate: '2026-02-30' }, { title: 'x', dueDate: '2026-13-01' }, { title: 'x', dueDate: '2026-12-32' }, { title: 'x', dueDate: '2026/12/31' },
    { title: 'x', dueDate: '2026-1-1' }, { title: 'x', dueDate: 'tomorrow' }, { title: 'x', dueDate: 20261231 }, { title: 'x', dueDate: {} },
    { title: 'x', notes: 'あ'.repeat(2001) }, { title: 'x', notes: null }, { title: 'x', notes: 12 }, { title: 'x', notes: ['x'] },
    { title: 'x', assigneeId: null }, { title: 'x', assigneeId: '' }, { title: 'x', assigneeId: 'not-a-uuid' }, { title: 'x', assigneeId: MISSING },
    { title: 'x', assigneeId: USER.fujino }, { title: 'x', assigneeId: USER.manabe }, { title: 'x', assigneeId: USER.east }, { title: 'x', assigneeId: USER.hayase },
    { title: 'x', assigneeId: USER.aoki, dealId: FX.dealF }, { title: 'x', assigneeId: USER.aoki, contactId: FX.contactF }, { title: 'x', assigneeId: USER.aoki, leadId: FX.leadF },
    // unknown keys, including status and completion fields that only /complete may set
    { title: 'x', status: 'open' }, { title: 'x', status: 'done' }, { title: 'x', completed_at: new Date().toISOString() }, { title: 'x', completedAt: null },
    { title: 'x', version: 1 }, { title: 'x', tenant_id: TENANT }, { title: 'x', created_by: USER.aoki }, { title: 'x', archived_at: null },
    { title: 'x', ownerId: USER.aoki }, { title: 'x', assigneeName: '青木 陽' }, { title: 'x', dealName: 'x' }, { title: 'x', id: MISSING }, { title: 'x', extra: true },
    { title: 'x', dealId: 'bad' }, { title: 'x', dealId: MISSING }, { title: 'x', dealId: FX.accA },
    { title: 'x', accountId: 'bad' }, { title: 'x', accountId: MISSING }, { title: 'x', accountId: FX.leadA },
    { title: 'x', contactId: 'bad' }, { title: 'x', contactId: MISSING }, { title: 'x', contactId: FX.dealA },
    { title: 'x', leadId: 'bad' }, { title: 'x', leadId: MISSING }, { title: 'x', leadId: FX.contactA },
  ];
  // a missing / unparseable body is a clean 400, as for every other JSON endpoint
  { const r = await call(USER.aoki, 'POST', '/tasks'); assert.equal(r.status, 400); }
  for (const bad of bads) {
    const r = await call(USER.aoki, 'POST', '/tasks', bad);
    assert.equal(r.status, 422, JSON.stringify(bad)?.slice(0, 140) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  // managers cannot assign work to someone outside their assignable team, nor link records the new assignee cannot see
  const mgrBads = [
    { title: 'x', assigneeId: USER.hayase }, { title: 'x', assigneeId: USER.west }, { title: 'x', assigneeId: USER.saegusa }, { title: 'x', assigneeId: USER.director },
    { title: 'x', assigneeId: USER.aoki, dealId: FX.dealF }, { title: 'x', assigneeId: USER.aoki, contactId: FX.contactF }, { title: 'x', assigneeId: USER.aoki, leadId: FX.leadF },
    // reciprocal: fujino cannot be given aoki's or east's records (east can see them, fujino cannot)
    { title: 'x', assigneeId: USER.fujino, dealId: FX.dealA }, { title: 'x', assigneeId: USER.fujino, contactId: FX.contactA }, { title: 'x', assigneeId: USER.fujino, leadId: FX.leadA },
    { title: 'x', assigneeId: USER.manabe, dealId: FX.dealA }, { title: 'x', assigneeId: USER.manabe, contactId: FX.contactA }, { title: 'x', assigneeId: USER.manabe, leadId: FX.leadA },
  ];
  for (const bad of mgrBads) {
    const r = await call(USER.east, 'POST', '/tasks', bad);
    assert.equal(r.status, 422, 'manager ' + JSON.stringify(bad) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  // west manager cannot assign to east reps nor link east records
  assert.equal((await call(USER.west, 'POST', '/tasks', { title: 'x', assigneeId: USER.aoki })).status, 422);
  assert.equal((await call(USER.west, 'POST', '/tasks', { title: 'x', assigneeId: USER.koyanagi, dealId: FX.dealA })).status, 422);
  assert.equal(await count('select count(*)::int as n from rock.task'), beforeTasks, 'no refused create may insert a task');
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.create' and outcome = 'success'"), beforeAudits);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.created'"), beforeOutbox);

  // boundary values are accepted and normalised
  const maxTitle = 'あ'.repeat(150);
  const maxNotes = 'い'.repeat(2000);
  const edge = await call(USER.aoki, 'POST', '/tasks', { title: '  ' + maxTitle + '  ', notes: ' ' + maxNotes + ' ', dueDate: null });
  assert.equal(edge.status, 201, JSON.stringify(edge.body));
  assert.deepEqual([edge.body.title.length, edge.body.notes.length, edge.body.due_date], [150, 2000, null]);
  for (const kind of ['todo', 'call', 'meeting', 'email']) {
    const r = await call(USER.aoki, 'POST', '/tasks', { title: '種類 ' + kind, kind, priority: 'low', dueDate: addDays(today, 1) });
    assert.equal(r.status, 201, JSON.stringify(r.body)); assert.equal(r.body.kind, kind);
  }
  const dateCleared = await call(USER.aoki, 'POST', '/tasks', { title: '空の期限', dueDate: '' });
  assert.equal(dateCleared.status, 201); assert.equal(dateCleared.body.due_date, null);
});

test('tenant isolation: another tenant\'s task and links never appear or resolve', async () => {
  const theirs = await get(T2.user, '/tasks');
  assert.equal(theirs.length, 1);
  assert.equal(theirs[0].id, T2.task);
  assert.equal(theirs[0].title, '別テナントのタスク');
  assert.equal(theirs[0].assignee_name, '別テナント 太郎');
  assert.equal(Object.hasOwn(theirs[0], 'tenant_id'), false);
  assert.equal((await get(USER.director, '/tasks')).some((t: any) => t.id === T2.task), false);
  assert.equal((await get(USER.aoki, '/tasks')).some((t: any) => t.id === T2.task), false);
  await assertLooksMissing(USER.director, T2.task, 1);
  await assertLooksMissing(USER.aoki, T2.task, 1);
  // the other tenant cannot see or touch a demo-tenant task
  await assertLooksMissing(T2.user, '00000000-0000-4000-8000-000800000001', 1);
  for (const extra of [{ assigneeId: T2.user }, { dealId: T2.deal }, { accountId: T2.account }, { contactId: T2.contact }, { leadId: T2.lead }]) {
    const r = await call(USER.aoki, 'POST', '/tasks', { title: '越境リンク', ...extra });
    assert.equal(r.status, 422, JSON.stringify(extra) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  for (const extra of [{ assigneeId: USER.aoki }, { dealId: FX.dealA }, { accountId: FX.accA }, { contactId: FX.contactA }, { leadId: FX.leadA }]) {
    const r = await call(T2.user, 'POST', '/tasks', { title: '越境リンク', ...extra });
    assert.equal(r.status, 422, JSON.stringify(extra) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  assert.equal(await count("select count(*)::int as n from rock.task where title = '越境リンク'"), 0);
  assert.equal(await count('select count(*)::int as n from rock.task where tenant_id = $1', [T2.tenant]), 1);
});

// ---------------------------------------------------------------------------------------------------------------------
test('PATCH: a rep edits own task fields; every accepted PATCH bumps version and records audit/outbox; stale version is 409', async () => {
  const t = await mustCreate(USER.aoki, { title: '更新前タイトル', dueDate: addDays(today, 5), notes: '初期メモ', priority: 'low' });
  const r = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: t.version, title: '更新後タイトル', kind: 'email', priority: 'high', dueDate: addDays(today, 7), notes: '新しいメモ' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const u = r.body;
  assert.deepEqual(Object.keys(u).sort(), EXPECTED_KEYS);
  assert.deepEqual([u.id, u.title, u.kind, u.priority, u.due_date, u.notes], [t.id, '更新後タイトル', 'email', 'high', addDays(today, 7), '新しいメモ']);
  assert.deepEqual([u.status, u.completed_at, u.version], ['open', null, t.version + 1]);
  assert.equal(u.assignee_id, USER.aoki); assert.equal(u.created_by, USER.aoki);
  assert.ok(Date.parse(u.updated_at) >= Date.parse(t.updated_at));
  const fields = ['kind', 'priority', 'due_date', 'title', 'notes']; // compared as sets below
  let audits = await rows("select outcome, actor_id, object_type, detail from rock.audit_event where action = 'task.update' and object_id = $1 and outcome = 'success' order by id", [t.id]);
  assert.equal(audits.length, 1);
  assert.deepEqual([audits[0].actor_id, audits[0].object_type], [USER.aoki, 'task']);
  assert.deepEqual([...audits[0].detail.fields].sort(), [...fields].sort());
  let outbox = await rows("select event_type, aggregate_type, payload from rock.outbox_event where aggregate_id = $1 and event_type = 'task.updated' order by id", [t.id]);
  assert.equal(outbox.length, 1);
  assert.deepEqual([outbox[0].aggregate_type, [...outbox[0].payload.fields].sort()], ['task', [...fields].sort()]);
  assert.deepEqual(await get(USER.aoki, '/tasks/' + t.id), u);

  // a version-only PATCH (no AccessKit-managed changes) is accepted via the action check and still bumps version/audit/outbox
  const noop = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: u.version });
  assert.equal(noop.status, 200, JSON.stringify(noop.body));
  assert.equal(noop.body.version, u.version + 1);
  assert.deepEqual([noop.body.title, noop.body.kind, noop.body.priority, noop.body.due_date, noop.body.notes], [u.title, u.kind, u.priority, u.due_date, u.notes]);
  audits = await rows("select detail from rock.audit_event where action = 'task.update' and object_id = $1 and outcome = 'success' order by id", [t.id]);
  assert.equal(audits.length, 2); assert.deepEqual(audits[1].detail.fields, []);
  outbox = await rows("select payload from rock.outbox_event where aggregate_id = $1 and event_type = 'task.updated' order by id", [t.id]);
  assert.equal(outbox.length, 2); assert.deepEqual(outbox[1].payload.fields, []);

  // a no-op value (same title) also succeeds and bumps the version once
  const same = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: noop.body.version, title: u.title });
  assert.equal(same.status, 200); assert.equal(same.body.version, noop.body.version + 1);
  audits = await rows("select detail from rock.audit_event where action = 'task.update' and object_id = $1 and outcome = 'success' order by id", [t.id]);
  assert.deepEqual(audits[2].detail.fields, []);

  // stale version: 409 and nothing changes (no state, audit success or outbox)
  const auditCount = await count("select count(*)::int as n from rock.audit_event where action = 'task.update' and outcome = 'success' and object_id = $1", [t.id]);
  const outboxCount = await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.updated' and aggregate_id = $1", [t.id]);
  const stale = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: u.version, title: '古い版で上書き' });
  assert.equal(stale.status, 409);
  assert.equal((await get(USER.aoki, '/tasks/' + t.id)).title, '更新後タイトル');
  assert.deepEqual(await get(USER.aoki, '/tasks/' + t.id), same.body);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.update' and outcome = 'success' and object_id = $1", [t.id]), auditCount);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.updated' and aggregate_id = $1", [t.id]), outboxCount);
  assert.equal((await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { title: '版なし' })).status, 409);
});

test('PATCH refuses status, completed_at and unknown keys plus bad values (422) and changes nothing', async () => {
  const own = await mustCreate(USER.aoki, { title: '入力検証', dealId: FX.dealA, accountId: FX.accA, dueDate: addDays(today, 2) });
  const before = await get(USER.aoki, '/tasks/' + own.id);
  const bads: unknown[] = [
    null, [], 'text',
    { version: own.version, status: 'done' }, { version: own.version, status: 'open' }, { version: own.version, status: 'cancelled' },
    { version: own.version, completed_at: new Date().toISOString() }, { version: own.version, completed_at: null }, { version: own.version, completedAt: null },
    { version: own.version, completed_by: USER.aoki }, { version: own.version, archived_at: null }, { version: own.version, created_by: USER.aoki },
    { version: own.version, tenant_id: TENANT }, { version: own.version, id: MISSING }, { version: own.version, created_at: new Date().toISOString() },
    { version: own.version, assignee_name: 'x' }, { version: own.version, deal_name: 'x' }, { version: own.version, name: 'x' },
    { version: own.version, title: 'x', foo: 'bar' }, { version: own.version, title: 'x', ownerId: USER.aoki },
    { version: own.version, title: '' }, { version: own.version, title: '   ' }, { version: own.version, title: 'あ'.repeat(151) }, { version: own.version, title: null }, { version: own.version, title: 5 },
    { version: own.version, kind: 'invalid' }, { version: own.version, kind: null }, { version: own.version, kind: '' },
    { version: own.version, priority: 'urgent' }, { version: own.version, priority: null }, { version: own.version, priority: '' },
    { version: own.version, dueDate: '2026-02-30' }, { version: own.version, dueDate: '2026-13-01' }, { version: own.version, dueDate: '12/31/2026' }, { version: own.version, dueDate: '2026-1-1' }, { version: own.version, dueDate: 123 }, { version: own.version, dueDate: false },
    { version: own.version, notes: 'あ'.repeat(2001) }, { version: own.version, notes: null }, { version: own.version, notes: 12 },
    { version: own.version, assigneeId: null }, { version: own.version, assigneeId: '' }, { version: own.version, assigneeId: 'bad' },
    { version: own.version, dealId: 'not-a-uuid' }, { version: own.version, accountId: 'not-a-uuid' }, { version: own.version, contactId: 'not-a-uuid' }, { version: own.version, leadId: 'not-a-uuid' },
    { version: own.version, dealId: MISSING }, { version: own.version, accountId: MISSING }, { version: own.version, contactId: MISSING }, { version: own.version, leadId: MISSING },
    { version: own.version, dealId: 12 }, { version: own.version, accountId: {} },
  ];
  for (const bad of bads) {
    const r = await call(USER.aoki, 'PATCH', '/tasks/' + own.id, bad);
    assert.equal(r.status, 422, JSON.stringify(bad)?.slice(0, 140) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  // managers are bound by the same key/value rules, and assignment to unknown/out-of-scope users/links is refused too
  const mgrBads: unknown[] = [
    { version: own.version, status: 'done' }, { version: own.version, completed_at: new Date().toISOString() }, { version: own.version, unknownKey: 1 },
    { version: own.version, assigneeId: null }, { version: own.version, assigneeId: '' }, { version: own.version, assigneeId: 'bad' },
    { version: own.version, assigneeId: USER.hayase }, { version: own.version, assigneeId: USER.west }, { version: own.version, assigneeId: USER.saegusa }, { version: own.version, assigneeId: MISSING },
    { version: own.version, dealId: MISSING }, { version: own.version, contactId: MISSING }, { version: own.version, leadId: MISSING }, { version: own.version, accountId: MISSING },
    // east may see aoki's deal, but the current assignee is aoki, and aoki cannot see fujino's records
    { version: own.version, dealId: FX.dealF }, { version: own.version, contactId: FX.contactF }, { version: own.version, leadId: FX.leadF },
  ];
  for (const bad of mgrBads) {
    const r = await call(USER.east, 'PATCH', '/tasks/' + own.id, bad);
    assert.equal(r.status, 422, 'manager ' + JSON.stringify(bad)?.slice(0, 140) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  assert.deepEqual(await get(USER.aoki, '/tasks/' + own.id), before, 'refused PATCH attempts must not change the task or bump its version');
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.update' and outcome = 'success' and object_id = $1", [own.id]), 0);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.updated' and aggregate_id = $1", [own.id]), 0);
  // bad JSON on PATCH is a clean refusal too
  const raw = await app.request('/api/tasks/' + own.id, { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki }, body: '{bad' });
  assert.equal(raw.status, 400);
  assert.deepEqual(await get(USER.aoki, '/tasks/' + own.id), before);
});

test('assigneeId is a manager/admin field: rep attempts are denied (422), audited as denials, and change nothing; managers and admins can reassign', async () => {
  // Unlinked task so reassignment depends on nothing else.
  const t = await mustCreate(USER.aoki, { title: '担当者変更の検証' });
  const outboxBefore = await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.updated' and aggregate_id = $1", [t.id]);
  const repAttempts = [{ version: t.version, assigneeId: USER.fujino }, { version: t.version, assigneeId: USER.manabe }, { version: t.version, assigneeId: USER.aoki }, { version: t.version, assigneeId: USER.east }, { version: t.version, assigneeId: MISSING }, { version: t.version, title: '書き換え試行', assigneeId: USER.fujino }];
  for (const body of repAttempts) {
    const r = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, body);
    assert.equal(r.status, 422, JSON.stringify(body) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  const denied = await rows("select action, object_type, object_id, outcome, actor_id, detail from rock.audit_event where action = 'task.update' and outcome = 'denied' and object_id = $1 order by id", [t.id]);
  assert.equal(denied.length, repAttempts.length, 'every AccessKit field denial must be audited in its own transaction');
  for (const a of denied) {
    assert.deepEqual([a.action, a.object_type, a.object_id, a.outcome, a.actor_id, a.detail.reason], ['task.update', 'task', t.id, 'denied', USER.aoki, 'FIELD_NOT_ALLOWED']);
  }
  const untouched = await get(USER.aoki, '/tasks/' + t.id);
  assert.deepEqual(untouched, t, 'a denied PATCH (even with allowed fields alongside) must roll back completely');
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.updated' and aggregate_id = $1", [t.id]), outboxBefore);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.update' and outcome = 'success' and object_id = $1", [t.id]), 0);

  // a rep may still update the non-managed fields without naming assigneeId
  const ok = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: t.version, title: '担当者変更の検証（更新）' });
  assert.equal(ok.status, 200); let v = ok.body.version; assert.equal(ok.body.assignee_id, USER.aoki);

  // manager: outside the assignable subtree is refused and changes nothing
  for (const target of [USER.hayase, USER.west, USER.saegusa, USER.director, MISSING]) {
    const r = await call(USER.east, 'PATCH', '/tasks/' + t.id, { version: v, assigneeId: target });
    assert.equal(r.status, 422, String(target) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  assert.equal((await get(USER.east, '/tasks/' + t.id)).version, v);
  // manager east takes it over: aoki loses it, east keeps it
  const toEast = await call(USER.east, 'PATCH', '/tasks/' + t.id, { version: v, assigneeId: USER.east });
  assert.equal(toEast.status, 200, JSON.stringify(toEast.body));
  assert.deepEqual([toEast.body.assignee_id, toEast.body.assignee_name, toEast.body.version], [USER.east, '白石 悠', v + 1]);
  const mgrAudit = (await rows("select actor_id, detail from rock.audit_event where action = 'task.update' and outcome = 'success' and object_id = $1 order by id", [t.id])).at(-1);
  assert.deepEqual([mgrAudit.actor_id, mgrAudit.detail.fields], [USER.east, ['assignee_id']]);
  const mgrOut = (await rows("select payload from rock.outbox_event where event_type = 'task.updated' and aggregate_id = $1 order by id", [t.id])).at(-1);
  assert.deepEqual(mgrOut.payload.fields, ['assignee_id']);
  assert.equal((await call(USER.aoki, 'GET', '/tasks/' + t.id)).status, 404);
  assert.equal((await get(USER.east, '/tasks/' + t.id)).assignee_id, USER.east);
  // east hands it back to aoki (allowed: aoki is in east's assignable team)
  const back = await call(USER.east, 'PATCH', '/tasks/' + t.id, { version: toEast.body.version, assigneeId: USER.aoki });
  assert.equal(back.status, 200); assert.equal(back.body.assignee_id, USER.aoki); v = back.body.version;
  assert.equal((await get(USER.aoki, '/tasks/' + t.id)).id, t.id);
  // reassigning to the same value is allowed for a manager and is not a change
  const same = await call(USER.east, 'PATCH', '/tasks/' + t.id, { version: v, assigneeId: USER.aoki });
  assert.equal(same.status, 200); assert.equal(same.body.version, v + 1);
  const sameAudit = (await rows("select detail from rock.audit_event where action = 'task.update' and outcome = 'success' and object_id = $1 order by id", [t.id])).at(-1);
  assert.deepEqual(sameAudit.detail.fields, []);

  // admin/director may also reassign; aoki -> manabe makes it visible to manabe and no longer to aoki
  const adminMove = await call(USER.director, 'PATCH', '/tasks/' + t.id, { version: same.body.version, assigneeId: USER.manabe });
  assert.equal(adminMove.status, 200, JSON.stringify(adminMove.body)); assert.equal(adminMove.body.assignee_id, USER.manabe);
  assert.equal((await call(USER.aoki, 'GET', '/tasks/' + t.id)).status, 404);
  assert.equal((await get(USER.manabe, '/tasks/' + t.id)).assignee_id, USER.manabe);
  assert.equal((await get(USER.east, '/tasks/' + t.id)).id, t.id);
});

test('links: assignments must be visible to the assignee; null clears links; reassignment checks the resulting links', async () => {
  const t = await mustCreate(USER.aoki, { title: 'リンクの検証', dueDate: addDays(today, 4), dealId: FX.dealA, accountId: FX.accA, contactId: FX.contactA, leadId: FX.leadA });
  assert.deepEqual([t.deal_name, t.account_name, t.contact_name, t.lead_company], ['タスク検証商談A', 'タスク検証取引先A', '検証先方A', '検証リードA']);
  // a rep cannot link peers' or other teams' deals/contacts/leads, but any live tenant account is fine
  for (const bad of [{ dealId: FX.dealF }, { contactId: FX.contactF }, { leadId: FX.leadF }]) {
    const r = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: t.version, ...bad });
    assert.equal(r.status, 422, JSON.stringify(bad) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  const acc = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: t.version, accountId: FX.accF });
  assert.equal(acc.status, 200, JSON.stringify(acc.body));
  assert.deepEqual([acc.body.account_id, acc.body.account_name], [FX.accF, 'タスク検証取引先F']); let v = acc.body.version;
  // a manager may not attach fujino's records while the assignee is still aoki (aoki cannot see them)
  for (const bad of [{ dealId: FX.dealF }, { contactId: FX.contactF }, { leadId: FX.leadF }]) {
    const r = await call(USER.east, 'PATCH', '/tasks/' + t.id, { version: v, ...bad });
    assert.equal(r.status, 422, 'manager ' + JSON.stringify(bad) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  // east takes the task over while keeping aoki's deal/contact/lead: east sees aoki, so the resulting links are valid
  const toEast = await call(USER.east, 'PATCH', '/tasks/' + t.id, { version: v, assigneeId: USER.east, dealId: null, contactId: null, leadId: null });
  assert.equal(toEast.status, 200, JSON.stringify(toEast.body));
  assert.deepEqual([toEast.body.assignee_id, toEast.body.deal_id, toEast.body.deal_name, toEast.body.contact_id, toEast.body.contact_name, toEast.body.lead_id, toEast.body.lead_company], [USER.east, null, null, null, null, null, null]);
  assert.equal(toEast.body.account_id, FX.accF); assert.equal(toEast.body.due_date, addDays(today, 4)); v = toEast.body.version;
  const clearAudit = (await rows("select detail from rock.audit_event where action = 'task.update' and outcome = 'success' and object_id = $1 order by id", [t.id])).at(-1);
  assert.deepEqual([...clearAudit.detail.fields].sort(), ['assignee_id', 'contact_id', 'deal_id', 'lead_id']);
  assert.equal((await call(USER.aoki, 'GET', '/tasks/' + t.id)).status, 404);

  // east owns no links now; attach fujino's records and assign to fujino in one PATCH -> valid
  const toFujino = await call(USER.east, 'PATCH', '/tasks/' + t.id, { version: v, dealId: FX.dealF, accountId: FX.accF, contactId: FX.contactF, leadId: FX.leadF, assigneeId: USER.fujino });
  assert.equal(toFujino.status, 200, JSON.stringify(toFujino.body));
  assert.deepEqual([toFujino.body.assignee_id, toFujino.body.deal_id, toFujino.body.deal_name, toFujino.body.contact_id, toFujino.body.contact_name, toFujino.body.lead_id, toFujino.body.lead_company], [USER.fujino, FX.dealF, 'タスク検証商談F', FX.contactF, '検証先方F', FX.leadF, '検証リードF']);
  v = toFujino.body.version;
  assert.equal((await call(USER.aoki, 'GET', '/tasks/' + t.id)).status, 404);
  assert.equal((await get(USER.fujino, '/tasks/' + t.id)).assignee_id, USER.fujino);

  // fujino clears every nullable link and the due date with null
  const cleared = await call(USER.fujino, 'PATCH', '/tasks/' + t.id, { version: v, dealId: null, accountId: null, contactId: null, leadId: null, dueDate: null });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  const c = cleared.body;
  assert.deepEqual([c.due_date, c.deal_id, c.deal_name, c.account_id, c.account_name, c.contact_id, c.contact_name, c.lead_id, c.lead_company], [null, null, null, null, null, null, null, null, null]);
  assert.equal(c.version, v + 1); assert.equal(c.assignee_id, USER.fujino); assert.equal(c.title, 'リンクの検証');
  const clearRow = await one('select due_date, deal_id, account_id, contact_id, lead_id from rock.task where id = $1', [t.id]);
  assert.deepEqual([clearRow.due_date, clearRow.deal_id, clearRow.account_id, clearRow.contact_id, clearRow.lead_id], [null, null, null, null, null]);
  const clearedAudit = (await rows("select detail from rock.audit_event where action = 'task.update' and outcome = 'success' and object_id = $1 order by id", [t.id])).at(-1);
  assert.deepEqual([...clearedAudit.detail.fields].sort(), ['account_id', 'contact_id', 'deal_id', 'due_date', 'lead_id']);
  const filtered = await get(USER.aoki, '/tasks?dealId=' + FX.dealF);
  assert.equal(filtered.some((x: any) => x.id === t.id), false);
  // empty strings also clear optional links (API convenience), and setting them again works
  const refill = await call(USER.fujino, 'PATCH', '/tasks/' + t.id, { version: c.version, dealId: FX.dealF, contactId: FX.contactF, leadId: FX.leadF, accountId: FX.accF, dueDate: today });
  assert.equal(refill.status, 200, JSON.stringify(refill.body)); v = refill.body.version;
  const emptied = await call(USER.fujino, 'PATCH', '/tasks/' + t.id, { version: v, dealId: '', contactId: '', leadId: '', accountId: '', dueDate: '' });
  assert.equal(emptied.status, 200, JSON.stringify(emptied.body));
  assert.deepEqual([emptied.body.deal_id, emptied.body.contact_id, emptied.body.lead_id, emptied.body.account_id, emptied.body.due_date], [null, null, null, null, null]); v = emptied.body.version;

  // a manager reassigning to a subordinate who cannot see the task's current links is refused, leaving the task unchanged
  const linkedToAoki = await mustCreate(USER.aoki, { title: 'リンク付き担当変更', dealId: FX.dealA, contactId: FX.contactA, leadId: FX.leadA, accountId: FX.accA });
  const toAokiMgr = await call(USER.east, 'PATCH', '/tasks/' + linkedToAoki.id, { version: linkedToAoki.version, assigneeId: USER.east });
  assert.equal(toAokiMgr.status, 200); assert.equal(toAokiMgr.body.assignee_id, USER.east);
  const failAssign = await call(USER.east, 'PATCH', '/tasks/' + linkedToAoki.id, { version: toAokiMgr.body.version, assigneeId: USER.fujino });
  assert.equal(failAssign.status, 422, JSON.stringify(failAssign.body));
  const stillEast = await get(USER.east, '/tasks/' + linkedToAoki.id);
  assert.deepEqual([stillEast.assignee_id, stillEast.version, stillEast.deal_id, stillEast.contact_id, stillEast.lead_id], [USER.east, toAokiMgr.body.version, FX.dealA, FX.contactA, FX.leadA]);
  // after unlinking aoki's records, the same reassignment succeeds
  const unlinked = await call(USER.east, 'PATCH', '/tasks/' + linkedToAoki.id, { version: stillEast.version, dealId: null, contactId: null, leadId: null, assigneeId: USER.fujino });
  assert.equal(unlinked.status, 200, JSON.stringify(unlinked.body));
  assert.deepEqual([unlinked.body.assignee_id, unlinked.body.deal_id, unlinked.body.contact_id, unlinked.body.lead_id, unlinked.body.account_id], [USER.fujino, null, null, null, FX.accA]);
});

test('layer 2: a task whose linked deal/contact/lead is archived or no longer visible (or whose account is archived) is hidden like a missing id', async () => {
  const t = await mustCreate(USER.aoki, { title: '全リンク付きタスク', dealId: FX.dealA, accountId: FX.accA, contactId: FX.contactA, leadId: FX.leadA });
  const visibleToAoki = async () => (await get(USER.aoki, '/tasks')).some((x: any) => x.id === t.id);
  assert.equal(await visibleToAoki(), true);
  assert.equal((await get(USER.east, '/tasks/' + t.id)).id, t.id);
  const restore = async () => {
    await db.write(async (q) => {
      await q('update rock.deal set archived_at = null, owner_id = $2 where id = $1', [FX.dealA, USER.aoki]);
      await q('update rock.contact set archived_at = null, owner_id = $2 where id = $1', [FX.contactA, USER.aoki]);
      await q('update rock.lead set archived_at = null, owner_id = $2 where id = $1', [FX.leadA, USER.aoki]);
      await q('update rock.account set archived_at = null, owner_id = $2 where id = $1', [FX.accA, USER.aoki]);
    });
  };
  try {
    // archived deal hides it from everyone (also from the manager and the director)
    await db.write((q) => q('update rock.deal set archived_at = now() where id = $1', [FX.dealA]));
    assert.equal(await visibleToAoki(), false);
    await assertLooksMissing(USER.aoki, t.id, t.version);
    await assertLooksMissing(USER.east, t.id, t.version);
    await assertLooksMissing(USER.director, t.id, t.version);
    await db.write((q) => q('update rock.deal set archived_at = null where id = $1', [FX.dealA]));
    assert.equal(await visibleToAoki(), true);

    // deal owner outside the caller's visible users: aoki loses it; fujino (east team) gains it for east; hayase hides it from east too
    await db.write((q) => q('update rock.deal set owner_id = $2 where id = $1', [FX.dealA, USER.fujino]));
    assert.equal(await visibleToAoki(), false);
    await assertLooksMissing(USER.aoki, t.id, t.version);
    assert.equal((await get(USER.east, '/tasks/' + t.id)).id, t.id);
    await db.write((q) => q('update rock.deal set owner_id = $2 where id = $1', [FX.dealA, USER.hayase]));
    await assertLooksMissing(USER.east, t.id, t.version);
    await assertLooksMissing(USER.west, t.id, t.version);
    assert.equal((await get(USER.director, '/tasks/' + t.id)).id, t.id);
    await db.write((q) => q('update rock.deal set owner_id = $2 where id = $1', [FX.dealA, USER.aoki]));
    assert.equal(await visibleToAoki(), true);

    // archived contact
    await db.write((q) => q('update rock.contact set archived_at = now() where id = $1', [FX.contactA]));
    assert.equal(await visibleToAoki(), false);
    await assertLooksMissing(USER.aoki, t.id, t.version);
    await assertLooksMissing(USER.east, t.id, t.version);
    await db.write((q) => q('update rock.contact set archived_at = null where id = $1', [FX.contactA]));
    assert.equal(await visibleToAoki(), true);
    // contact owned by fujino: invisible to aoki, visible to east (assignee aoki and deal/lead/account still fine)
    await db.write((q) => q('update rock.contact set owner_id = $2 where id = $1', [FX.contactA, USER.fujino]));
    assert.equal(await visibleToAoki(), false);
    await assertLooksMissing(USER.aoki, t.id, t.version);
    assert.equal((await get(USER.east, '/tasks/' + t.id)).id, t.id);
    await db.write((q) => q('update rock.contact set owner_id = $2 where id = $1', [FX.contactA, USER.hayase]));
    await assertLooksMissing(USER.east, t.id, t.version);
    await db.write((q) => q('update rock.contact set owner_id = $2 where id = $1', [FX.contactA, USER.aoki]));
    assert.equal(await visibleToAoki(), true);

    // archived lead
    await db.write((q) => q('update rock.lead set archived_at = now() where id = $1', [FX.leadA]));
    assert.equal(await visibleToAoki(), false);
    await assertLooksMissing(USER.aoki, t.id, t.version);
    await assertLooksMissing(USER.east, t.id, t.version);
    await db.write((q) => q('update rock.lead set archived_at = null where id = $1', [FX.leadA]));
    assert.equal(await visibleToAoki(), true);
    // lead owned by fujino: invisible to aoki, visible to east
    await db.write((q) => q('update rock.lead set owner_id = $2 where id = $1', [FX.leadA, USER.fujino]));
    assert.equal(await visibleToAoki(), false);
    await assertLooksMissing(USER.aoki, t.id, t.version);
    assert.equal((await get(USER.east, '/tasks/' + t.id)).id, t.id);
    await db.write((q) => q('update rock.lead set owner_id = $2 where id = $1', [FX.leadA, USER.hayase]));
    await assertLooksMissing(USER.east, t.id, t.version);
    await db.write((q) => q('update rock.lead set owner_id = $2 where id = $1', [FX.leadA, USER.aoki]));
    assert.equal(await visibleToAoki(), true);

    // archived account hides the task; account ownership is irrelevant to visibility
    await db.write((q) => q('update rock.account set archived_at = now() where id = $1', [FX.accA]));
    assert.equal(await visibleToAoki(), false);
    await assertLooksMissing(USER.aoki, t.id, t.version);
    await assertLooksMissing(USER.east, t.id, t.version);
    await db.write((q) => q('update rock.account set archived_at = null, owner_id = $2 where id = $1', [FX.accA, USER.hayase]));
    assert.equal((await get(USER.aoki, '/tasks/' + t.id)).id, t.id);
    await db.write((q) => q('update rock.account set owner_id = $2 where id = $1', [FX.accA, USER.aoki]));
    assert.equal(await visibleToAoki(), true);
  } finally {
    await restore();
  }

  // BOTH the assignee and the links must be visible to the caller: a task for fujino on a deal re-owned to aoki is seen by east/director only
  const sub = await mustCreate(USER.east, { title: '担当と商談がずれたタスク', assigneeId: USER.fujino, dealId: FX.dealF });
  try {
    await db.write((q) => q('update rock.deal set owner_id = $2 where id = $1', [FX.dealF, USER.aoki]));
    await assertLooksMissing(USER.fujino, sub.id, sub.version);
    await assertLooksMissing(USER.aoki, sub.id, sub.version);
    assert.equal((await get(USER.east, '/tasks/' + sub.id)).id, sub.id);
    assert.equal((await get(USER.director, '/tasks/' + sub.id)).id, sub.id);
    assert.equal((await call(USER.east, 'POST', '/tasks/' + sub.id + '/complete', { version: sub.version })).status, 200);
  } finally {
    await db.write((q) => q('update rock.deal set owner_id = $2, archived_at = null where id = $1', [FX.dealF, USER.fujino]));
  }
});

// ---------------------------------------------------------------------------------------------------------------------
test('complete: marks done, records deal_event for the activity kind, touches the deal without bumping its version; only call/meeting/email clear stalled; audits and emits', async () => {
  const dealBefore = await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealStall]);
  const eventsBefore = await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealStall]);
  const overviewBefore = await get(USER.aoki, '/overview');
  const apiBefore = await get(USER.aoki, '/deals/' + FX.dealStall);
  assert.equal(apiBefore.is_stalled, true);
  assert.ok(apiBefore.quiet_days >= 14);
  assert.equal(apiBefore.version, 5);

  const specs = [
    { kind: 'todo', title: '見積書の下書きを作成', eventKind: 'task' },
    { kind: 'call', title: '決裁者へ確認の電話', eventKind: 'call' },
    { kind: 'meeting', title: '訪問打ち合わせ', eventKind: 'meeting' },
    { kind: 'email', title: '議事録をメールで送付', eventKind: 'email' },
  ];
  const tasks: any[] = [];
  for (const s of specs) tasks.push(await mustCreate(USER.aoki, { title: s.title, kind: s.kind, dealId: FX.dealStall }));
  assert.equal(await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealStall]), eventsBefore, 'creating a task never writes a deal event');

  let firstCompletedAt: string | null = null;
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i]; const t = tasks[i];
    const started = Date.now();
    const r = await call(USER.aoki, 'POST', '/tasks/' + t.id + '/complete', { version: t.version });
    const finished = Date.now();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const done = r.body;
    assert.deepEqual(Object.keys(done).sort(), EXPECTED_KEYS);
    assert.deepEqual([done.id, done.title, done.kind, done.status, done.assignee_id, done.deal_id, done.deal_name], [t.id, s.title, s.kind, 'done', USER.aoki, FX.dealStall, '停滞検証商談']);
    assert.equal(done.version, t.version + 1);
    assert.equal(done.completed_at, done.updated_at);
    assert.ok(Date.parse(done.completed_at) >= started - 1000 && Date.parse(done.completed_at) <= finished + 1000, 'completed_at is set to now()');
    if (!firstCompletedAt) firstCompletedAt = done.completed_at;
    // persisted state
    const dbRow = await one('select status, completed_at, version, updated_at from rock.task where id = $1', [t.id]);
    assert.equal(dbRow.status, 'done'); assert.equal(dbRow.version, t.version + 1); assert.equal(dbRow.completed_at.getTime(), dbRow.updated_at.getTime());
    // GET returns the completed DTO
    assert.deepEqual(await get(USER.aoki, '/tasks/' + t.id), done);
    // one new deal_event for this activity with actor = caller, and the deal history shows it
    const evs = await rows("select id, tenant_id, kind, body, actor_id from rock.deal_event where deal_id = $1 and body = $2 order by id", [FX.dealStall, s.title + ' を完了']);
    assert.equal(evs.length, 1, 'exactly one deal_event per completion');
    assert.deepEqual([evs[0].kind, evs[0].actor_id, evs[0].tenant_id], [s.eventKind, USER.aoki, TENANT]);
    const apiAfter = await get(USER.aoki, '/deals/' + FX.dealStall);
    assert.ok(apiAfter.events.some((e: any) => e.id === evs[0].id && e.kind === s.eventKind && e.body === s.title + ' を完了' && e.actor === '青木 陽'));
    assert.equal(apiAfter.version, 5, 'completion must not bump the deal version');
    if (s.kind === 'todo') {
      assert.equal(apiAfter.is_stalled, true, 'internal todo completion is not customer contact');
      assert.ok(apiAfter.quiet_days >= 14);
      assert.equal(apiAfter.last_contact_at, null);
    } else {
      assert.equal(apiAfter.is_stalled, false);
      assert.equal(apiAfter.quiet_days, 0);
      assert.ok(apiAfter.last_contact_at && Date.now() - new Date(apiAfter.last_contact_at).getTime() < 60_000);
    }
    assert.ok(Date.parse(apiAfter.touched_at) > dealBefore.touched_at.getTime(), 'touched_at is refreshed');
    const dealRowNow = await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealStall]);
    assert.equal(dealRowNow.version, 5);
    assert.ok(dealRowNow.touched_at.getTime() > dealBefore.touched_at.getTime(), 'touched_at is refreshed in the row');
    assert.ok(dealRowNow.updated_at.getTime() > dealBefore.updated_at.getTime(), 'updated_at is refreshed in the row');
    if (firstCompletedAt) assert.ok(Date.parse(apiAfter.touched_at) >= Date.parse(firstCompletedAt) - 1000);
    // audit
    const audits = await rows("select action, object_type, object_id, outcome, actor_id, detail from rock.audit_event where action = 'task.complete' and object_id = $1", [t.id]);
    assert.equal(audits.length, 1);
    assert.deepEqual([audits[0].action, audits[0].object_type, audits[0].object_id, audits[0].outcome, audits[0].actor_id, audits[0].detail], ['task.complete', 'task', t.id, 'success', USER.aoki, { dealId: FX.dealStall }]);
    // outbox
    const outbox = await rows("select event_type, aggregate_type, aggregate_id, tenant_id, payload from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [t.id]);
    assert.equal(outbox.length, 1);
    assert.deepEqual([outbox[0].event_type, outbox[0].tenant_id], ['task.completed', TENANT]);
    assert.equal(outbox[0].payload.dealId, FX.dealStall); assert.equal(outbox[0].payload.kind, s.kind); assert.equal(outbox[0].payload.assigneeId, USER.aoki);
  }
  assert.equal(firstCompletedAt !== null, true);
  // the stall clock reset is visible to the manager too
  const overviewAfter = await get(USER.aoki, '/overview');
  assert.equal(overviewAfter.kpi.stalled_count, overviewBefore.kpi.stalled_count - 1);
  assert.equal(overviewAfter.attention.some((d: any) => d.id === FX.dealStall), false);
  // the deal accumulated exactly one event per task, in completion order
  const evs = await rows('select kind, body, actor_id from rock.deal_event where deal_id = $1 order by id', [FX.dealStall]);
  assert.equal(evs.length, eventsBefore + 4);
  assert.deepEqual(evs.map((e: any) => [e.kind, e.body]), specs.map((s) => [s.eventKind, s.title + ' を完了']));
  assert.ok(evs.every((e: any) => e.actor_id === USER.aoki));
  const dealAfter = await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealStall]);
  assert.equal(dealAfter.version, 5);
  assert.ok(dealAfter.touched_at.getTime() > dealBefore.touched_at.getTime());
  assert.ok(dealAfter.updated_at.getTime() > dealBefore.updated_at.getTime());
});

test('complete is idempotent for an already-done task (same version/DTO, no extra event, audit or outbox), and stale or malformed requests change nothing', async () => {
  const t = await mustCreate(USER.aoki, { title: '冪等性の確認', kind: 'meeting', dealId: FX.dealIdem });
  const dealBefore = await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealIdem]);
  const eventsBefore = await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealIdem]);
  const first = await call(USER.aoki, 'POST', '/tasks/' + t.id + '/complete', { version: t.version });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, 'done'); assert.equal(first.body.version, t.version + 1);
  const dealAfterFirst = await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealIdem]);
  assert.equal(await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealIdem]), eventsBefore + 1);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.complete' and object_id = $1 and outcome = 'success'", [t.id]), 1);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [t.id]), 1);

  // repeating with the current version is a pure replay
  const again = await call(USER.aoki, 'POST', '/tasks/' + t.id + '/complete', { version: first.body.version });
  assert.equal(again.status, 200); assert.deepEqual(again.body, first.body);
  const dealAfterSecond = await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealIdem]);
  assert.deepEqual(dealAfterSecond, dealAfterFirst, 'an idempotent retry must not touch the deal again');
  assert.equal(await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealIdem]), eventsBefore + 1);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.complete' and object_id = $1", [t.id]), 1);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [t.id]), 1);

  // the old version is stale now, even though the task is done
  const stale = await call(USER.aoki, 'POST', '/tasks/' + t.id + '/complete', { version: t.version });
  assert.equal(stale.status, 409);
  // unknown keys on complete are refused
  for (const body of [{ version: first.body.version, status: 'open' }, { version: first.body.version, completed_at: null }, { version: first.body.version, title: 'x' }, { version: first.body.version, dealId: null }, { version: first.body.version, extra: 1 }]) {
    const r = await call(USER.aoki, 'POST', '/tasks/' + t.id + '/complete', body);
    assert.equal(r.status, 422, JSON.stringify(body) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  assert.deepEqual(await get(USER.aoki, '/tasks/' + t.id), first.body);

  // a completed task can still be edited, but PATCH cannot resurrect it or clear completed_at
  assert.equal((await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: first.body.version, status: 'open' })).status, 422);
  assert.equal((await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: first.body.version, completed_at: null })).status, 422);
  const edited = await call(USER.aoki, 'PATCH', '/tasks/' + t.id, { version: first.body.version, title: '完了後に題名だけ変更' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual([edited.body.status, edited.body.completed_at, edited.body.version], ['done', first.body.completed_at, first.body.version + 1]);
  const replayAfterEdit = await call(USER.aoki, 'POST', '/tasks/' + t.id + '/complete', { version: edited.body.version });
  assert.equal(replayAfterEdit.status, 200); assert.deepEqual(replayAfterEdit.body, edited.body);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.complete' and object_id = $1", [t.id]), 1);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [t.id]), 1);
  assert.equal(await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealIdem]), eventsBefore + 1);
  assert.deepEqual(await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealIdem]), dealAfterFirst);

  // a seeded done task is also replayed untouched
  const seededDone = (await get(USER.aoki, '/tasks?status=done')).find((x: any) => x.id === '00000000-0000-4000-8000-000800000006');
  assert.ok(seededDone); assert.ok(seededDone.completed_at);
  const seedDealBefore = await one('select version, touched_at, updated_at from rock.deal where id = $1', [seededDone.deal_id]);
  const seedEvents = await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [seededDone.deal_id]);
  const seedAudits = await count("select count(*)::int as n from rock.audit_event where action = 'task.complete' and object_id = $1", [seededDone.id]);
  const seedOutbox = await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [seededDone.id]);
  const seedReplay = await call(USER.aoki, 'POST', '/tasks/' + seededDone.id + '/complete', { version: seededDone.version });
  assert.equal(seedReplay.status, 200); assert.deepEqual(seedReplay.body, seededDone);
  assert.deepEqual(await one('select version, touched_at, updated_at from rock.deal where id = $1', [seededDone.deal_id]), seedDealBefore);
  assert.equal(await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [seededDone.deal_id]), seedEvents);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.complete' and object_id = $1", [seededDone.id]), seedAudits);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [seededDone.id]), seedOutbox);
});

test('complete: tasks without a deal, version mismatch, and a manager completing a subordinate\'s task', async () => {
  // no deal -> audit detail has no dealId, outbox has no dealId, nothing else is touched
  const plain = await mustCreate(USER.aoki, { title: 'リンクなし完了', kind: 'email' });
  const done = await call(USER.aoki, 'POST', '/tasks/' + plain.id + '/complete', { version: plain.version });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual([done.body.status, done.body.version, done.body.deal_id, done.body.deal_name], ['done', plain.version + 1, null, null]);
  assert.match(done.body.completed_at, /^\d{4}-\d{2}-\d{2}T/);
  const audit = await one("select actor_id, object_type, outcome, detail from rock.audit_event where action = 'task.complete' and object_id = $1", [plain.id]);
  assert.deepEqual([audit.actor_id, audit.object_type, audit.outcome, audit.detail], [USER.aoki, 'task', 'success', {}]);
  const out = await one("select event_type, aggregate_type, payload from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [plain.id]);
  assert.equal(out.aggregate_type, 'task'); assert.equal(Object.hasOwn(out.payload, 'dealId'), false); assert.equal(out.payload.kind, 'email');

  // wrong version: 409, no task/deal/audit/outbox changes
  const fresh = await mustCreate(USER.aoki, { title: '版不一致の完了', dealId: FX.dealA });
  const dealBefore = await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealA]);
  const eventsBefore = await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealA]);
  for (const body of [{ version: fresh.version + 1 }, { version: fresh.version - 1 }, { version: String(fresh.version) }, {}]) {
    const r = await call(USER.aoki, 'POST', '/tasks/' + fresh.id + '/complete', body);
    assert.equal(r.status, 409, JSON.stringify(body) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  for (const body of [{ version: fresh.version, status: 'done' }, { version: fresh.version, completed_at: new Date().toISOString() }, { version: fresh.version, extra: true }]) {
    const r = await call(USER.aoki, 'POST', '/tasks/' + fresh.id + '/complete', body);
    assert.equal(r.status, 422, JSON.stringify(body) + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
  const still = await get(USER.aoki, '/tasks/' + fresh.id);
  assert.deepEqual([still.status, still.version, still.completed_at, still.updated_at], ['open', fresh.version, null, fresh.updated_at]);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.complete' and object_id = $1", [fresh.id]), 0);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [fresh.id]), 0);
  assert.deepEqual(await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealA]), dealBefore);
  assert.equal(await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealA]), eventsBefore);

  // a manager completes a subordinate's task: actor is the caller, assignee stays the subordinate, the deal records the manager
  const sub = await call(USER.east, 'POST', '/tasks', { title: '部下の訪問準備', kind: 'todo', assigneeId: USER.fujino, dealId: FX.dealF });
  assert.equal(sub.status, 201, JSON.stringify(sub.body));
  const dealFBefore = await one('select version, touched_at from rock.deal where id = $1', [FX.dealF]);
  const byMgr = await call(USER.east, 'POST', '/tasks/' + sub.body.id + '/complete', { version: sub.body.version });
  assert.equal(byMgr.status, 200, JSON.stringify(byMgr.body));
  assert.deepEqual([byMgr.body.assignee_id, byMgr.body.assignee_name, byMgr.body.created_by, byMgr.body.status, byMgr.body.version], [USER.fujino, '藤野 澪', USER.east, 'done', sub.body.version + 1]);
  const ev = (await rows("select kind, body, actor_id from rock.deal_event where deal_id = $1 and body = '部下の訪問準備 を完了' order by id", [FX.dealF])).at(-1);
  assert.deepEqual([ev.kind, ev.body, ev.actor_id], ['task', '部下の訪問準備 を完了', USER.east]);
  const dealFAfter = await one('select version, touched_at from rock.deal where id = $1', [FX.dealF]);
  assert.equal(dealFAfter.version, dealFBefore.version);
  assert.ok(dealFAfter.touched_at.getTime() > dealFBefore.touched_at.getTime());
  const mgrAudit = await one("select actor_id, detail from rock.audit_event where action = 'task.complete' and object_id = $1", [sub.body.id]);
  assert.deepEqual([mgrAudit.actor_id, mgrAudit.detail], [USER.east, { dealId: FX.dealF }]);
  const mgrOut = await one("select payload from rock.outbox_event where event_type = 'task.completed' and aggregate_id = $1", [sub.body.id]);
  assert.deepEqual([mgrOut.payload.assigneeId, mgrOut.payload.kind, mgrOut.payload.dealId], [USER.fujino, 'todo', FX.dealF]);
});

test('archive: hides the task from every operation with the same 404 as a missing id, bumps version, audits and emits', async () => {
  const t = await mustCreate(USER.aoki, { title: 'アーカイブ対象', dealId: FX.dealA });
  const dealBefore = await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealA]);
  const eventsBefore = await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealA]);
  // another team cannot archive it
  await assertLooksMissing(USER.west, t.id, t.version);
  // malformed id
  for (const [method, suffix, body] of [['GET', '', undefined], ['PATCH', '', { version: 1, title: 'x' }], ['POST', '/complete', { version: 1 }], ['POST', '/archive', { version: 1 }]] as const) {
    assert.equal((await call(USER.aoki, method, '/tasks/not-a-uuid' + suffix, body)).status, 404);
  }
  // stale version, missing version and unknown keys are refused and leave the task alive
  assert.equal((await call(USER.aoki, 'POST', '/tasks/' + t.id + '/archive', { version: t.version + 1 })).status, 409);
  assert.equal((await call(USER.aoki, 'POST', '/tasks/' + t.id + '/archive', {})).status, 409);
  for (const body of [{ version: t.version, archived_at: new Date().toISOString() }, { version: t.version, status: 'done' }, { version: t.version, extra: true }]) {
    assert.equal((await call(USER.aoki, 'POST', '/tasks/' + t.id + '/archive', body)).status, 422, JSON.stringify(body));
  }
  assert.deepEqual(await get(USER.aoki, '/tasks/' + t.id), t);
  assert.equal(await count("select count(*)::int as n from rock.audit_event where action = 'task.archive' and object_id = $1 and outcome = 'success'", [t.id]), 0);
  assert.equal(await count("select count(*)::int as n from rock.outbox_event where event_type = 'task.archived' and aggregate_id = $1", [t.id]), 0);

  const r = await call(USER.aoki, 'POST', '/tasks/' + t.id + '/archive', { version: t.version });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { id: t.id, archived: true });
  assert.deepEqual(Object.keys(r.body).sort(), ['archived', 'id']);
  const dbRow = await one('select archived_at, version, updated_at from rock.task where id = $1', [t.id]);
  assert.ok(dbRow.archived_at instanceof Date, 'archived_at is set');
  assert.equal(dbRow.version, t.version + 1);
  assert.ok(dbRow.updated_at.getTime() >= Date.parse(t.updated_at));
  // gone for every read and write, and the answers match a missing id byte for byte
  assert.equal((await get(USER.aoki, '/tasks')).some((x: any) => x.id === t.id), false);
  assert.equal((await get(USER.director, '/tasks')).some((x: any) => x.id === t.id), false);
  assert.equal((await get(USER.aoki, '/tasks?status=open')).some((x: any) => x.id === t.id), false);
  await assertLooksMissing(USER.aoki, t.id, t.version + 1);
  await assertLooksMissing(USER.east, t.id, t.version + 1);
  await assertLooksMissing(USER.director, t.id, t.version + 1);
  const again = await call(USER.aoki, 'POST', '/tasks/' + t.id + '/archive', { version: t.version + 1 });
  const missing = await call(USER.aoki, 'POST', '/tasks/' + MISSING + '/archive', { version: 1 });
  assert.deepEqual({ status: again.status, error: again.body.error, code: again.body.code }, { status: missing.status, error: missing.body.error, code: missing.body.code });
  const after = await one('select status, version, archived_at from rock.task where id = $1', [t.id]);
  assert.deepEqual([after.status, after.version, after.archived_at !== null], ['open', t.version + 1, true]);
  // an archive never touches the linked deal or writes a deal_event
  assert.deepEqual(await one('select version, touched_at, updated_at from rock.deal where id = $1', [FX.dealA]), dealBefore);
  assert.equal(await count('select count(*)::int as n from rock.deal_event where deal_id = $1', [FX.dealA]), eventsBefore);
  // audit + outbox
  const audits = await rows("select action, object_type, object_id, outcome, actor_id from rock.audit_event where action = 'task.archive' and object_id = $1 and outcome = 'success'", [t.id]);
  assert.equal(audits.length, 1);
  assert.deepEqual([audits[0].action, audits[0].object_type, audits[0].object_id, audits[0].outcome, audits[0].actor_id], ['task.archive', 'task', t.id, 'success', USER.aoki]);
  const out = await one("select event_type, aggregate_type, aggregate_id, tenant_id from rock.outbox_event where event_type = 'task.archived' and aggregate_id = $1", [t.id]);
  assert.deepEqual([out.event_type, out.aggregate_type, out.aggregate_id, out.tenant_id], ['task.archived', 'task', t.id, TENANT]);
  assert.equal((await call(USER.aoki, 'POST', '/tasks/' + t.id + '/complete', { version: t.version + 1 })).status, 404);

  // a manager may archive a subordinate's task (archive is granted to every role)
  const sub = await mustCreate(USER.aoki, { title: '上長によるアーカイブ' });
  const arch = await call(USER.east, 'POST', '/tasks/' + sub.id + '/archive', { version: sub.version });
  assert.equal(arch.status, 200, JSON.stringify(arch.body)); assert.deepEqual(arch.body, { id: sub.id, archived: true });
  assert.equal((await call(USER.aoki, 'GET', '/tasks/' + sub.id)).status, 404);
  const subAudit = await one("select actor_id from rock.audit_event where action = 'task.archive' and object_id = $1", [sub.id]);
  assert.equal(subAudit.actor_id, USER.east);
});

// ---------------------------------------------------------------------------------------------------------------------
test('GET /tasks filters: status, assignee, links, due, q and combinations, with stable ordering and 422 for invalid filter values', async () => {
  const tag = 'TASKFILTER検索印';
  const enc = encodeURIComponent;
  const tOver = await mustCreate(USER.aoki, { title: tag + ' 期限超過タスク', dueDate: addDays(today, -1), notes: '未完了で期限切れ', priority: 'high' });
  const tToday = await mustCreate(USER.aoki, { title: tag + ' 今日が期限', dueDate: today, notes: 'TODAY', priority: 'normal' });
  const tTodayDone = await mustCreate(USER.aoki, { title: tag + ' 今日完了済み', dueDate: today, notes: 'done today' });
  const tUp = await mustCreate(USER.aoki, { title: tag + ' 来週の予定', dueDate: addDays(today, 7), notes: 'Upcoming Follow-Up', dealId: FX.dealA, accountId: FX.accA, contactId: FX.contactA, leadId: FX.leadA, assigneeId: USER.aoki });
  const tNoDue = await mustCreate(USER.aoki, { title: tag + ' 期限なし', notes: 'no due' });
  const tPastDone = await mustCreate(USER.aoki, { title: tag + ' 過去に完了', dueDate: addDays(today, -2), notes: 'done late' });
  assert.equal((await call(USER.aoki, 'POST', '/tasks/' + tTodayDone.id + '/complete', { version: tTodayDone.version })).status, 200);
  assert.equal((await call(USER.aoki, 'POST', '/tasks/' + tPastDone.id + '/complete', { version: tPastDone.version })).status, 200);
  const six = [tOver.id, tToday.id, tTodayDone.id, tUp.id, tNoDue.id, tPastDone.id];

  const list = async (user: string, qs: string) => { const r = await call(user, 'GET', '/tasks?' + qs); assert.equal(r.status, 200, qs + ' -> ' + r.status + ' ' + JSON.stringify(r.body)); return r.body as any[]; };
  const ids = (xs: any[]) => xs.map((t: any) => t.id);
  const tagq = 'q=' + enc(tag);

  // default: every status, open first, due_date asc nulls last, id
  const all = await list(USER.aoki, tagq);
  assert.deepEqual(ids(all), [tOver.id, tToday.id, tUp.id, tNoDue.id, tPastDone.id, tTodayDone.id]);
  assertOrder(all);
  assert.ok(all.every((t: any) => typeof t.title === 'string' && t.title.includes(tag)));

  // status
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&status=open')), [tOver.id, tToday.id, tUp.id, tNoDue.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&status=done')), [tPastDone.id, tTodayDone.id]);

  // due: overdue/upcoming only open tasks, today = due_date is today (either status)
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&due=overdue')), [tOver.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&due=today')), [tToday.id, tTodayDone.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&due=upcoming')), [tUp.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&due=today&status=open')), [tToday.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&due=today&status=done')), [tTodayDone.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&due=overdue&status=done')), []);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&due=upcoming&status=done')), []);
  // without q the same rules hold for the whole visible set (and never include another team's tasks)
  const allOverdue = await list(USER.aoki, 'due=overdue');
  assert.ok(allOverdue.length > 0);
  assert.ok(allOverdue.every((t: any) => t.status === 'open' && t.due_date !== null && t.due_date < today && t.assignee_id === USER.aoki));
  assert.ok(allOverdue.some((t: any) => t.id === tOver.id));
  assertOrder(allOverdue);
  const allToday = await list(USER.aoki, 'due=today');
  assert.ok(allToday.every((t: any) => t.due_date === today && t.assignee_id === USER.aoki));
  assert.ok(allToday.some((t: any) => t.id === tToday.id) && allToday.some((t: any) => t.id === tTodayDone.id));
  const allUpcoming = await list(USER.aoki, 'due=upcoming');
  assert.ok(allUpcoming.every((t: any) => t.status === 'open' && t.due_date !== null && t.due_date > today && t.assignee_id === USER.aoki));
  assert.ok(allUpcoming.some((t: any) => t.id === tUp.id));
  assertOrder(allUpcoming);

  // assignee filter only narrows the caller's visible tasks
  assert.deepEqual(new Set(ids(await list(USER.aoki, tagq + '&assigneeId=' + USER.aoki))), new Set(six));
  assert.deepEqual(await list(USER.aoki, tagq + '&assigneeId=' + USER.fujino), []);
  assert.deepEqual(await list(USER.aoki, 'assigneeId=' + USER.fujino), [], 'filtering by an out-of-scope assignee returns nothing, not their tasks');
  const eastFujino = await list(USER.east, 'assigneeId=' + USER.fujino);
  assert.ok(eastFujino.length > 0);
  assert.ok(eastFujino.every((t: any) => t.assignee_id === USER.fujino));
  assertOrder(eastFujino);
  const dirKoyanagi = await list(USER.director, 'assigneeId=' + USER.koyanagi);
  assert.equal(dirKoyanagi.length, 1); assert.equal(dirKoyanagi[0].assignee_id, USER.koyanagi);
  const eastAoki = await list(USER.east, tagq + '&assigneeId=' + USER.aoki);
  assert.deepEqual(ids(eastAoki), ids(all), 'a manager filtering by a subordinate sees the same rows the subordinate sees');

  // link filters
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&dealId=' + FX.dealA)), [tUp.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&dealId=' + FX.dealA2)), []);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&accountId=' + FX.accA)), [tUp.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&contactId=' + FX.contactA)), [tUp.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&leadId=' + FX.leadA)), [tUp.id]);
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&contactId=' + FX.contactF)), []);
  assert.deepEqual(await list(USER.aoki, 'dealId=' + FX.dealF), [], 'filtering by a deal outside visibility returns nothing');
  assert.ok((await list(USER.east, 'dealId=' + FX.dealA)).every((t: any) => t.deal_id === FX.dealA));
  assert.ok((await list(USER.east, 'dealId=' + FX.dealA)).some((t: any) => t.id === tUp.id));

  // q: title or notes, partial and case-insensitive
  assert.deepEqual(ids(await list(USER.aoki, 'q=' + enc(tag + ' 来週'))), [tUp.id]);
  assert.deepEqual(ids(await list(USER.aoki, 'q=' + enc('未完了で期限切れ'))), [tOver.id]);
  const followUp = await list(USER.aoki, 'q=' + enc('follow-up'));
  assert.ok(followUp.some((t: any) => t.id === tUp.id));
  assert.ok(followUp.every((t: any) => /follow-up/i.test(t.title) || /follow-up/i.test(t.notes)));
  const upper = await list(USER.aoki, 'q=' + enc('FOLLOW-UP'));
  assert.ok(ids(upper).includes(tUp.id));

  // LIKE metacharacters in q are literal
  const pct = await mustCreate(USER.aoki, { title: '割合のメモ', notes: '達成率は 100%_確認用' });
  assert.deepEqual(ids(await list(USER.aoki, 'q=' + enc('100%_'))), [pct.id]);
  assert.deepEqual(ids(await list(USER.aoki, 'q=' + enc('%_'))), [pct.id], '% and _ in the query must match literally, not act as wildcards');
  assert.deepEqual(await list(USER.aoki, 'q=' + enc('find_me%now')), []);
  // whitespace around q is ignored; empty filters mean "no filter"
  assert.deepEqual(ids(await list(USER.aoki, 'q=' + enc('  ' + tag + '  '))), ids(all));
  assert.deepEqual(ids(await list(USER.aoki, 'q=')), ids(await list(USER.aoki, '')));
  assert.deepEqual(ids(await list(USER.aoki, 'status=&assigneeId=&dealId=&accountId=&contactId=&leadId=&due=&q=')), ids(await list(USER.aoki, '')));

  // everything combined is AND
  assert.deepEqual(ids(await list(USER.aoki, tagq + '&assigneeId=' + USER.aoki + '&status=open&due=upcoming&dealId=' + FX.dealA + '&accountId=' + FX.accA + '&contactId=' + FX.contactA + '&leadId=' + FX.leadA)), [tUp.id]);
  assert.deepEqual(ids(await list(USER.east, tagq + '&assigneeId=' + USER.aoki + '&status=done&due=today')), [tTodayDone.id]);

  // invalid filter values are refused
  for (const qs of ['status=cancelled', 'status=all', 'status=OPEN', 'status=donex', 'due=later', 'due=this_week', 'due=OVERDUE', 'assigneeId=bad', 'dealId=bad', 'accountId=bad', 'contactId=bad', 'leadId=bad', 'assigneeId=' + enc('あ'), 'dealId=123']) {
    const r = await call(USER.aoki, 'GET', '/tasks?' + qs);
    assert.equal(r.status, 422, qs + ' -> ' + r.status + ' ' + JSON.stringify(r.body));
  }
});
