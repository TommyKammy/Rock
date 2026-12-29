import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setup } from '@rock/db/setup';
import { USER, TENANT } from '@rock/db/seed';
import { createApp } from '../src/app.ts';
import { openDb } from '@rock/db';
import { HttpError } from '../src/access.ts';
import { customFieldDefs, normalizeCustomValues, toCsv, type CustomFieldDef } from '../src/modules/admin.ts';

const DB_NAME = 'rock_mvp_test_admin';
process.env.ROCK_DB = DB_NAME;
let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => { await setup(DB_NAME, true); db = openDb(DB_NAME); app = createApp(db); });
after(() => db.close());

async function rawCall(user: string | null, method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (user) headers['x-rock-user'] = user;
  return app.request('/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; headers: Headers; body: any }> {
  const r = await rawCall(user, method, path, body);
  const ct = r.headers.get('content-type') ?? '';
  return { status: r.status, headers: r.headers, body: ct.includes('json') ? await r.json() : await r.text() };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body as any; };

function expect422(fn: () => unknown, msgPart?: string) {
  assert.throws(fn, (e: any) => {
    assert.ok(e instanceof HttpError, 'expected HttpError, got ' + String(e));
    assert.equal(e.status, 422);
    if (msgPart) assert.ok(String(e.message).includes(msgPart), e.message);
    return true;
  });
}

/** Independent RFC4180 reader used by tests. Also rejects a leading BOM on exports. */
function parseCsv(text: string): string[][] {
  assert.notEqual(text.charCodeAt(0), 0xFEFF, 'CSV must not start with a BOM');
  const rows: string[][] = []; let row: string[] = []; let field = ''; let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  assert.equal(inQ, false, 'unterminated quote in parsed CSV');
  if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}
function csvObjects(text: string): Record<string, string>[] {
  const [head, ...rows] = parseCsv(text);
  return rows.map((r) => { assert.equal(r.length, head.length, 'row width mismatch: ' + JSON.stringify(r)); return Object.fromEntries(head.map((h, i) => [h, r[i]])); });
}
function buildCsv(headers: string[], rows: { [k: string]: string }[], opts: { eol?: string; bom?: boolean } = {}): string {
  const eol = opts.eol ?? '\r\n';
  const enc = (s: string) => (/[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
  const lower = headers.map((h) => h.toLowerCase());
  const lines = [headers.map(enc).join(',')];
  const val = (r: Record<string, string>, h: string) => { const k = Object.keys(r).find((key) => key.toLowerCase() === h); return k === undefined ? '' : r[k]; };
  for (const r of rows) lines.push(lower.map((h) => enc(val(r, h))).join(','));
  return (opts.bom ? String.fromCharCode(0xFEFF) : '') + lines.join(eol) + eol;
}

// ---------------------------------------------------------------------------
// Custom field definitions
// ---------------------------------------------------------------------------
const SEEDED_KEYS = ['account.employees', 'deal.competitor', 'deal.decision_stage'];
const OTHER_TENANT = '00000000-0000-4000-8000-0000000000f2';

test('seed custom fields: every role can read definitions, filter and shape are stable', async () => {
  for (const user of [USER.aoki, USER.east, USER.director]) {
    const list = await get(user, '/custom-fields');
    assert.equal(list.length, 3);
    assert.deepEqual(list.map((d: any) => `${d.object_type}.${d.key}`).sort(), SEEDED_KEYS);
    for (const d of list) assert.deepEqual(Object.keys(d).sort(), ['active', 'id', 'key', 'label', 'object_type', 'options', 'required', 'revision', 'sort', 'type']);
  }
  const deals = await get(USER.aoki, '/custom-fields?objectType=deal');
  assert.deepEqual(deals.map((d: any) => d.key), ['competitor', 'decision_stage']);
  assert.deepEqual(deals[0].options, []);
  assert.equal(deals[0].type, 'text');
  assert.deepEqual(deals[1].options, ['予算確保', '稟議中', '決裁済み']);
  assert.equal(deals[1].type, 'select');
  const accounts = await get(USER.aoki, '/custom-fields?objectType=account');
  assert.deepEqual(accounts.map((d: any) => `${d.object_type}.${d.key}:${d.type}`), ['account.employees:integer']);
  assert.equal((await call(USER.aoki, 'GET', '/custom-fields?objectType=quote')).status, 422);
  assert.equal((await call(null, 'GET', '/custom-fields')).status, 401);
  // Exported helper reads the same rows inside a caller-provided transaction.
  const helperDefs = await db.read((q) => customFieldDefs(q, TENANT, 'deal'));
  assert.deepEqual(helperDefs.map((d) => d.key), ['competitor', 'decision_stage']);
  assert.deepEqual(helperDefs[1].options, ['予算確保', '稟議中', '決裁済み']);
  assert.equal(helperDefs[0].active, true);
  assert.deepEqual(await db.read((q) => customFieldDefs(q, TENANT, 'lead')), []);
});

test('custom fields: only admins create; denied attempts are audited; defaults and duplicates behave', async () => {
  const body = { objectType: 'deal', key: 'risk_level', label: 'リスク度', type: 'select', options: ['低', '中', '高'], sort: 5 };
  for (const user of [USER.aoki, USER.east]) {
    const denied = await call(user, 'POST', '/custom-fields', body);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'この操作には管理者の権限が必要です。');
  }
  assert.equal((await call(null, 'POST', '/custom-fields', body)).status, 401);
  const deniedAudits = (await db.read((q) => q("select actor_id, action, object_type, outcome, detail from rock.audit_event where action = 'custom_field.create' and outcome = 'denied' order by id"))).rows;
  assert.deepEqual(deniedAudits.map((a) => a.actor_id), [USER.aoki, USER.east]);
  for (const a of deniedAudits) { assert.equal(a.object_type, 'custom_field'); assert.equal(a.detail.reason, 'NOT_ADMIN'); }
  assert.equal((await get(USER.director, '/custom-fields?objectType=deal')).some((d: any) => d.key === 'risk_level'), false);

  const created = await call(USER.director, 'POST', '/custom-fields', body);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(Object.keys(created.body).sort(), ['active', 'id', 'key', 'label', 'object_type', 'options', 'required', 'revision', 'sort', 'type']);
  assert.deepEqual([created.body.object_type, created.body.key, created.body.label, created.body.type], ['deal', 'risk_level', 'リスク度', 'select']);
  assert.deepEqual(created.body.options, ['低', '中', '高']);
  assert.deepEqual([created.body.required, created.body.active, created.body.sort, created.body.revision], [false, true, 5, 1]);
  const createAudit = (await db.read((q) => q("select actor_id, actor_label, action, object_type, object_id, outcome, detail from rock.audit_event where action = 'custom_field.create' and outcome = 'success' order by id desc limit 1"))).rows[0];
  assert.equal(createAudit.actor_id, USER.director);
  assert.equal(createAudit.object_type, 'custom_field');
  assert.equal(createAudit.object_id, created.body.id);
  assert.deepEqual(createAudit.detail, { objectType: 'deal', key: 'risk_level' });
  const ev = (await db.read((q) => q("select event_type, aggregate_type, aggregate_id, payload from rock.outbox_event where event_type = 'custom_field.created' order by id desc limit 1"))).rows[0];
  assert.deepEqual([ev.event_type, ev.aggregate_type, ev.aggregate_id], ['custom_field.created', 'custom_field', created.body.id]);
  assert.deepEqual(ev.payload, { objectType: 'deal', key: 'risk_level' });

  // Defaults: a plain text field on contacts.
  const defaults = await call(USER.director, 'POST', '/custom-fields', { objectType: 'contact', key: 'summary_text', label: '補足', type: 'text' });
  assert.equal(defaults.status, 201, JSON.stringify(defaults.body));
  assert.deepEqual([defaults.body.options, defaults.body.required, defaults.body.active, defaults.body.sort, defaults.body.revision], [[], false, true, 0, 1]);
  // Same key on a different object is allowed; same tenant/object/key is 409.
  const sameKeyOtherObject = await call(USER.director, 'POST', '/custom-fields', { objectType: 'account', key: 'risk_level', label: 'リスク', type: 'text' });
  assert.equal(sameKeyOtherObject.status, 201);
  const dup = await call(USER.director, 'POST', '/custom-fields', body);
  assert.equal(dup.status, 409);
  // Rejected duplicate must not write an audit/outbox row.
  const createdEvents = (await db.read((q) => q("select count(*)::int as n from rock.outbox_event where event_type = 'custom_field.created'"))).rows[0].n;
  assert.equal(createdEvents, 3);

  // Bad definitions.
  const valid = { objectType: 'deal', key: 'bad_field', label: '不正', type: 'text' };
  for (const bad of [
    { ...valid, tenant_id: 'x' },
    { ...valid, key: 'Bad_Key' }, { ...valid, key: '1leading' }, { ...valid, key: 'has-dash' }, { ...valid, key: 'a'.repeat(41) }, { ...valid, key: '' },
    { ...valid, objectType: 'quote' }, { ...valid, type: 'email' },
    { ...valid, label: '' }, { ...valid, label: '   ' }, { ...valid, label: 5 },
    { ...valid, required: 'yes' }, { ...valid, active: 1 }, { ...valid, sort: 1.5 }, { ...valid, sort: '1' },
    { ...valid, type: 'integer', options: ['x'] }, { ...valid, type: 'text', options: ['x'] },
  ]) {
    const r = await call(USER.director, 'POST', '/custom-fields', bad);
    assert.equal(r.status, 422, JSON.stringify(bad));
  }
  const ok40 = await call(USER.director, 'POST', '/custom-fields', { ...valid, key: 'a' + 'b'.repeat(39), label: '最大キー' });
  assert.equal(ok40.status, 201);
});

test('custom fields: select options and non-select options are validated', async () => {
  const base = { objectType: 'deal', label: '選択肢テスト', type: 'select' };
  const bads: [string, any][] = [
    ['select_no_options', undefined],
    ['select_empty', []],
    ['select_too_many', Array.from({ length: 51 }, (_, i) => `選択肢${i + 1}`)],
    ['select_duplicate', ['A', 'B', 'A']],
    ['select_duplicate_trimmed', ['A', ' A ']],
    ['select_blank', ['A', '   ']],
    ['select_non_string', ['A', 1]],
    ['select_long', ['A', 'x'.repeat(101)]],
    ['select_not_array', 'A,B'],
    ['select_null', null],
  ];
  for (const [suffix, options] of bads) {
    const body: any = { ...base, key: `opt_${suffix}`, label: suffix };
    if (options !== undefined) body.options = options;
    const r = await call(USER.director, 'POST', '/custom-fields', body);
    assert.equal(r.status, 422, suffix + ': ' + JSON.stringify(r.body));
  }
  for (const type of ['text', 'textarea', 'number', 'integer', 'date', 'boolean']) {
    const r = await call(USER.director, 'POST', '/custom-fields', { objectType: 'deal', key: `noopts_${type}`, label: '非選択', type, options: ['x'] });
    assert.equal(r.status, 422, type);
  }
  const fifty = Array.from({ length: 50 }, (_, i) => `選択肢${i + 1}`);
  const ok50 = await call(USER.director, 'POST', '/custom-fields', { ...base, key: 'opt_fifty', label: '50件', options: fifty });
  assert.equal(ok50.status, 201, JSON.stringify(ok50.body));
  assert.deepEqual(ok50.body.options, fifty);
  const okTrim = await call(USER.director, 'POST', '/custom-fields', { ...base, key: 'opt_trim', label: 'トリム', options: [' 低 ', '中', '高'] });
  assert.equal(okTrim.status, 201);
  assert.deepEqual(okTrim.body.options, ['低', '中', '高']);
  // Lead and account object types accept select definitions too.
  assert.equal((await call(USER.director, 'POST', '/custom-fields', { objectType: 'lead', key: 'priority', label: '優先度', type: 'select', options: ['高', '低'] })).status, 201);
  assert.equal((await call(USER.director, 'POST', '/custom-fields', { objectType: 'contact', key: 'tag', label: '区分', type: 'select', options: ['個人', '法人'] })).status, 201);
});

test('custom fields: PATCH enforces admin, tenant isolation, revision and immutable fields; data is preserved', async () => {
  const defs = await get(USER.director, '/custom-fields?objectType=deal');
  const decision = defs.find((d: any) => d.key === 'decision_stage'); assert.ok(decision);
  const risk = defs.find((d: any) => d.key === 'risk_level'); assert.ok(risk);
  const summary = (await get(USER.director, '/custom-fields?objectType=contact')).find((d: any) => d.key === 'summary_text'); assert.ok(summary);
  const beforeRow = (await db.read((q) => q('select revision, created_at, updated_at from rock.custom_field_def where id = $1', [decision.id]))).rows[0];
  const beforeCustom = (await db.read((q) => q("select id, custom from rock.deal where tenant_id = $1 and custom <> '{}'::jsonb order by id limit 1", [TENANT]))).rows[0];
  assert.ok(beforeCustom, 'seed should contain a deal with custom values');
  assert.equal(beforeCustom.custom.decision_stage !== undefined, true);

  // Non-admins are denied and audited, with the same 403 for every mutating route.
  for (const user of [USER.aoki, USER.east]) {
    const r = await call(user, 'PATCH', `/custom-fields/${decision.id}`, { revision: 1, label: '乗っ取り' });
    assert.equal(r.status, 403);
  }
  const deniedPatch = (await db.read((q) => q("select actor_id, detail from rock.audit_event where action = 'custom_field.update' and outcome = 'denied' order by id"))).rows;
  assert.deepEqual(deniedPatch.map((a) => a.actor_id), [USER.aoki, USER.east]);
  assert.equal(deniedPatch[0].detail.reason, 'NOT_ADMIN');

  // Missing, malformed and other-tenant definitions are indistinguishable 404s.
  const otherDefId = await db.write(async (q) => {
    await q("insert into rock.tenant (id, name) values ($1, '別テナント') on conflict (id) do nothing", [OTHER_TENANT]);
    return (await q("insert into rock.custom_field_def (tenant_id, object_type, key, label, type, options) values ($1, 'deal', 'remote_only', '別テナント項目', 'text', '[]') returning id", [OTHER_TENANT])).rows[0].id as string;
  });
  for (const id of [otherDefId, '11111111-1111-4111-8111-111111111111', 'not-a-uuid']) {
    const r = await call(USER.director, 'PATCH', `/custom-fields/${id}`, { revision: 1, label: 'x' });
    assert.equal(r.status, 404, id);
  }
  assert.equal((await get(USER.director, '/custom-fields?objectType=deal')).some((d: any) => d.key === 'remote_only'), false);
  assert.equal((await db.read((q) => q('select label from rock.custom_field_def where id = $1', [otherDefId]))).rows[0].label, '別テナント項目');

  // Immutable or unknown keys are rejected as unknown input keys.
  for (const badBody of [{ key: 'renamed' }, { type: 'text' }, { objectType: 'account' }, { tenant_id: 'x' }, { revision: 1, id: 'x' }]) {
    const r = await call(USER.director, 'PATCH', `/custom-fields/${decision.id}`, badBody);
    assert.equal(r.status, 422, JSON.stringify(badBody));
  }
  assert.equal((await call(USER.director, 'PATCH', `/custom-fields/${decision.id}`, { label: 'no revision' })).status, 422);
  // Stale revision -> 409 without changes.
  const stale = await call(USER.director, 'PATCH', `/custom-fields/${decision.id}`, { revision: 99, label: '古い版' });
  assert.equal(stale.status, 409);
  // Select option rules also apply to PATCH.
  for (const options of [[], ['A', 'A'], ['A', ' '], Array.from({ length: 51 }, (_, i) => `o${i}`), ['x'.repeat(101)]]) {
    assert.equal((await call(USER.director, 'PATCH', `/custom-fields/${decision.id}`, { revision: 1, options })).status, 422, JSON.stringify(options));
  }
  assert.equal((await call(USER.director, 'PATCH', `/custom-fields/${summary.id}`, { revision: 1, options: ['x'] })).status, 422);
  assert.equal((await call(USER.director, 'PATCH', `/custom-fields/${decision.id}`, { revision: 1, label: '   ' })).status, 422);
  assert.equal((await call(USER.director, 'PATCH', `/custom-fields/${decision.id}`, { revision: 1, active: 'yes' })).status, 422);
  assert.equal((await call(USER.director, 'PATCH', `/custom-fields/${decision.id}`, { revision: 1, sort: 0.5 })).status, 422);

  // Valid update: revision increments, updated_at advances, key/type/object stay, existing custom values survive.
  const updated = await call(USER.director, 'PATCH', `/custom-fields/${decision.id}`, { revision: 1, label: '決裁ステージ', options: ['予算確保', '稟議中', '決裁済み', '保留'], required: true, sort: 3 });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assert.equal(updated.body.revision, 2);
  assert.deepEqual([updated.body.key, updated.body.type, updated.body.object_type, updated.body.id], ['decision_stage', 'select', 'deal', decision.id]);
  assert.deepEqual([updated.body.label, updated.body.required, updated.body.sort], ['決裁ステージ', true, 3]);
  assert.deepEqual(updated.body.options, ['予算確保', '稟議中', '決裁済み', '保留']);
  const afterRow = (await db.read((q) => q('select revision, created_at, updated_at from rock.custom_field_def where id = $1', [decision.id]))).rows[0];
  assert.equal(afterRow.revision, 2);
  assert.ok(new Date(afterRow.updated_at).getTime() > new Date(beforeRow.updated_at).getTime(), 'updated_at should advance');
  const updateAudit = (await db.read((q) => q("select actor_id, object_id, detail, outcome from rock.audit_event where action = 'custom_field.update' and outcome = 'success' order by id desc limit 1"))).rows[0];
  assert.equal(updateAudit.actor_id, USER.director);
  assert.equal(updateAudit.object_id, decision.id);
  assert.deepEqual(updateAudit.detail, { objectType: 'deal', key: 'decision_stage', fields: ['label', 'options', 'required', 'sort'] });
  const updatedEv = (await db.read((q) => q("select aggregate_id, payload from rock.outbox_event where event_type = 'custom_field.updated' order by id desc limit 1"))).rows[0];
  assert.equal(updatedEv.aggregate_id, decision.id);
  assert.deepEqual(updatedEv.payload, { objectType: 'deal', key: 'decision_stage', fields: ['label', 'options', 'required', 'sort'] });
  const afterCustom = (await db.read((q) => q('select id, custom from rock.deal where id = $1', [beforeCustom.id]))).rows[0];
  assert.deepEqual(afterCustom.custom, beforeCustom.custom, 'custom values on existing deals must not be erased or rewritten');

  // Two racing updates from the same revision: exactly one wins.
  const both = await Promise.all([
    call(USER.director, 'PATCH', `/custom-fields/${risk.id}`, { revision: risk.revision, label: 'リスク度A' }),
    call(USER.director, 'PATCH', `/custom-fields/${risk.id}`, { revision: risk.revision, label: 'リスク度B' }),
  ]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  const riskAfter = (await get(USER.director, '/custom-fields?objectType=deal')).find((d: any) => d.key === 'risk_level');
  assert.equal(riskAfter.revision, 2);
  assert.ok(['リスク度A', 'リスク度B'].includes(riskAfter.label));
  assert.equal((await call(USER.director, 'PATCH', `/custom-fields/${risk.id}`, { revision: 1, label: 'さらに古い' })).status, 409);

  // Archive is admin-only, optimistic and audited; reactivation works through PATCH active.
  assert.equal((await call(USER.aoki, 'POST', `/custom-fields/${summary.id}/archive`, { revision: 1 })).status, 403);
  assert.equal((await call(USER.director, 'POST', `/custom-fields/${summary.id}/archive`, { revision: 9 })).status, 409);
  const archived = await call(USER.director, 'POST', `/custom-fields/${summary.id}/archive`, { revision: 1 });
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.deepEqual([archived.body.active, archived.body.revision], [false, 2]);
  const archivedAudit = (await db.read((q) => q("select actor_id, object_id, detail from rock.audit_event where action = 'custom_field.archive' and outcome = 'success' order by id desc limit 1"))).rows[0];
  assert.equal(archivedAudit.actor_id, USER.director); assert.equal(archivedAudit.object_id, summary.id);
  assert.deepEqual(archivedAudit.detail, { objectType: 'contact', key: 'summary_text' });
  assert.equal((await db.read((q) => q("select count(*)::int as n from rock.audit_event where action = 'custom_field.archive' and outcome = 'denied'"))).rows[0].n, 1);
  const listed = await get(USER.aoki, '/custom-fields?objectType=contact');
  assert.deepEqual([listed.find((d: any) => d.key === 'summary_text').active, listed.find((d: any) => d.key === 'summary_text').revision], [false, 2]);
  const reactivated = await call(USER.director, 'PATCH', `/custom-fields/${summary.id}`, { revision: 2, active: true });
  assert.equal(reactivated.status, 200); assert.deepEqual([reactivated.body.active, reactivated.body.revision], [true, 3]);
});

// ---------------------------------------------------------------------------
// normalizeCustomValues (unit tests)
// ---------------------------------------------------------------------------
const mk = (key: string, label: string, type: CustomFieldDef['type'], extra: Partial<CustomFieldDef> = {}): CustomFieldDef => ({
  id: `def-${key}`, object_type: 'deal', key, label, type, options: [], required: false, active: true, sort: 0, revision: 1, ...extra,
});
const DEFS: CustomFieldDef[] = [
  mk('summary', '概要', 'text'),
  mk('detail', '詳細', 'textarea'),
  mk('score', 'スコア', 'number'),
  mk('headcount', '人数', 'integer'),
  mk('start_date', '開始日', 'date'),
  mk('approved', '承認済み', 'boolean'),
  mk('rank', 'ランク', 'select', { options: ['A', 'B', 'C'] }),
  mk('must_note', '必須メモ', 'text', { required: true }),
  mk('must_flag', '必須フラグ', 'boolean', { required: true }),
  mk('must_count', '必須件数', 'integer', { required: true }),
  mk('legacy', '旧項目', 'text', { active: false }),
];
const BASE = { must_note: '必須', must_flag: false, must_count: 0 };
const norm = (input: unknown, existing: Record<string, unknown> = {}, opts: { partial?: boolean } = {}) => normalizeCustomValues(DEFS, input, existing, opts);

test('normalizeCustomValues: plain-object input, required fields, all scalar types and clearing', () => {
  for (const badInput of [null, undefined, [], 'x', 1, true, new Date(), new Map(), ['A']]) {
    expect422(() => normalizeCustomValues(DEFS, badInput, {}, {}));
  }
  expect422(() => normalizeCustomValues(DEFS, Object.create({ inherited: 1 }), {}, {}));
  expect422(() => normalizeCustomValues(DEFS, {}, { must_note: 'x' }, { partial: false }), '必須メモ');
  expect422(() => normalizeCustomValues(DEFS, {}, { partial: true }), '必須メモ');
  expect422(() => normalizeCustomValues(DEFS, { must_note: 'x', must_flag: false }), '必須件数');
  expect422(() => normalizeCustomValues(DEFS, { must_note: 'x', must_count: 1 }), '必須フラグ');
  expect422(() => normalizeCustomValues(DEFS, { ...BASE, must_note: '   ' }), '必須メモ');
  // false and 0 are valid, non-empty required values and are preserved.
  assert.deepEqual(norm(BASE), { must_note: '必須', must_flag: false, must_count: 0 });
  assert.deepEqual(norm({ ...BASE, approved: false, score: 0, headcount: -0 }), { must_note: '必須', must_flag: false, must_count: 0, approved: false, score: 0, headcount: 0 });
  assert.ok(Object.is(norm({ ...BASE, score: -0 }).score, 0));
  // A null-prototype object is still a plain object.
  const nullProto = Object.assign(Object.create(null), BASE);
  assert.deepEqual(norm(nullProto), { must_note: '必須', must_flag: false, must_count: 0 });

  // text / textarea trimming, length limits and empty -> unset.
  const okText = norm({ ...BASE, summary: '  ' + 'あ'.repeat(500) + '  ', detail: 'x'.repeat(5000) });
  assert.equal(okText.summary, 'あ'.repeat(500)); assert.equal((okText.detail as string).length, 5000);
  expect422(() => norm({ ...BASE, summary: 'x'.repeat(501) }), '概要');
  expect422(() => norm({ ...BASE, detail: 'x'.repeat(5001) }), '詳細');
  expect422(() => norm({ ...BASE, summary: 5 }), '概要');
  expect422(() => norm({ ...BASE, summary: ['x'] }), '概要');
  assert.deepEqual(norm({ ...BASE, summary: '', detail: null }), { must_note: '必須', must_flag: false, must_count: 0 });
  assert.equal(norm({ ...BASE, summary: '  x  ' }).summary, 'x');
  assert.deepEqual(norm({ ...BASE, summary: '   ', detail: '\n\t' }), { must_note: '必須', must_flag: false, must_count: 0 });

  // number: finite, +/-1e12, no numeric strings.
  for (const v of [0, 1.5, -2.25, 1e12, -1e12, 0.0001]) assert.equal(norm({ ...BASE, score: v }).score, v);
  for (const v of [1e12 + 1, -1e12 - 1, NaN, Infinity, -Infinity, '1.5', true, [1]]) expect422(() => norm({ ...BASE, score: v }), 'スコア');
  assert.equal('score' in norm({ ...BASE, score: null }), false);

  // integer: safe integers within +/-1e12 only.
  for (const v of [0, -5, 42, 1e12, -1e12]) assert.equal(norm({ ...BASE, headcount: v }).headcount, v);
  for (const v of [1.5, '5', 1e12 + 1, -1e12 - 1, Number.MAX_SAFE_INTEGER, NaN, Infinity, true]) expect422(() => norm({ ...BASE, headcount: v }), '人数');
  assert.equal('headcount' in norm({ ...BASE, headcount: null }), false);

  // date: real calendar dates only, including leap-year rules.
  for (const v of ['2024-02-29', '2000-02-29', '2025-12-31', '2025-01-01']) assert.equal(norm({ ...BASE, start_date: v }).start_date, v);
  for (const v of ['2023-02-29', '1900-02-29', '2025-04-31', '2025-13-01', '2025-00-10', '2025-01-00', '2025-1-1', '2025-01-01T00:00:00Z', '0000-01-01', '20250101', 'not-a-date', 20250101]) {
    expect422(() => norm({ ...BASE, start_date: v }), '開始日');
  }
  assert.equal('start_date' in norm({ ...BASE, start_date: '' }), false);
  assert.equal(norm({ ...BASE, start_date: ' 2025-06-01 ' }).start_date, '2025-06-01');

  // boolean: strict types, false preserved.
  assert.equal(norm({ ...BASE, approved: true }).approved, true);
  assert.equal(norm({ ...BASE, approved: false }).approved, false);
  for (const v of ['true', 1, 0, 'false']) expect422(() => norm({ ...BASE, approved: v }), '承認済み');
  assert.equal('approved' in norm({ ...BASE, approved: null }), false);
  assert.equal('approved' in norm({ ...BASE, approved: '' }), false);

  // select: must be one of the stored options.
  for (const v of ['A', 'B', 'C']) assert.equal(norm({ ...BASE, rank: v }).rank, v);
  assert.equal(norm({ ...BASE, rank: ' B ' }).rank, 'B');
  for (const v of ['D', 'a', 1, ['A']]) expect422(() => norm({ ...BASE, rank: v }), 'ランク');
  assert.equal('rank' in norm({ ...BASE, rank: '' }), false);
  assert.equal('rank' in norm({ ...BASE, rank: null }), false);

  // Unknown keys are rejected; inactive keys reject new input.
  expect422(() => norm({ ...BASE, unknown_key: 'x' }), '指定できないカスタム項目');
  expect422(() => norm({ ...BASE, legacy: 'new value' }), '旧項目');
  expect422(() => norm({ ...BASE, legacy: null }), '旧項目');
});

test('normalizeCustomValues: partial updates merge existing, keep inactive data, and drop undefined keys', () => {
  const existing = { ...BASE, summary: '既存', legacy: '旧値', ghost: '未定義キー', approved: '', headcount: null };
  const frozenExisting = structuredClone(existing);
  const input = { score: 12.5, rank: 'A' };
  const frozenInput = structuredClone(input);
  const merged = norm(input, existing, { partial: true });
  assert.deepEqual(merged, { must_note: '必須', must_flag: false, must_count: 0, summary: '既存', legacy: '旧値', score: 12.5, rank: 'A' });
  // No mutation of caller objects.
  assert.deepEqual(existing, frozenExisting);
  assert.deepEqual(input, frozenInput);

  // Required values may come from existing on a partial update, but not on create.
  assert.deepEqual(norm({ summary: 'x' }, { must_note: '既存', must_flag: true, must_count: 5 }, { partial: true }), { must_note: '既存', must_flag: true, must_count: 5, summary: 'x' });
  expect422(() => norm({}, BASE, { partial: false }), '必須メモ');
  expect422(() => norm({ must_note: 'x' }, { ...BASE, must_count: null }, { partial: true }), '必須件数');
  expect422(() => norm({ ...BASE, must_flag: null }, BASE, { partial: true }), '必須フラグ');
  expect422(() => norm({ ...BASE, must_note: '' }, BASE, { partial: true }), '必須メモ');
  expect422(() => norm({ ...BASE, must_count: null }, BASE, { partial: true }), '必須件数');
  expect422(() => norm({ score: 1 }, { must_note: '', must_flag: false, must_count: 0 }, { partial: true }), '必須メモ');

  // Overwriting and clearing active optional fields; undefined means 'not supplied' and keeps the stored value.
  const withSummary = { ...BASE, summary: '消える', legacy: '旧値' };
  assert.deepEqual(norm({ summary: '更新後' }, withSummary, { partial: true }), { ...BASE, summary: '更新後', legacy: '旧値' });
  assert.deepEqual(norm({ summary: '' }, withSummary, { partial: true }), { ...BASE, legacy: '旧値' });
  assert.deepEqual(norm({ summary: null }, withSummary, { partial: true }), { ...BASE, legacy: '旧値' });
  assert.deepEqual(norm({ summary: undefined, score: 1 }, withSummary, { partial: true }), { ...BASE, summary: '消える', legacy: '旧値', score: 1 });

  // Inactive definitions: stored values survive untouched, new input (even null) is rejected.
  assert.deepEqual(norm({ score: 1 }, { ...BASE, legacy: '古い値' }, { partial: true }), { ...BASE, legacy: '古い値', score: 1 });
  expect422(() => norm({ legacy: '更新したい' }, { ...BASE, legacy: '古い値' }, { partial: true }), '旧項目');
  expect422(() => norm({ ...BASE, legacy: '新規' }, {}, { partial: true }), '旧項目');
  expect422(() => norm({ ...BASE, legacy: '' }, { ...BASE, legacy: '古い値' }, { partial: true }), '旧項目');

  // Existing keys that are no longer defined at all are dropped from the result.
  assert.deepEqual(norm({ ...BASE, summary: 'x' }, { ...BASE, deleted_def: '値' }, { partial: true }), { ...BASE, summary: 'x' });
  // An active field whose stored value no longer matches current options is left untouched when not edited.
  assert.deepEqual(norm({ ...BASE, summary: 'x' }, { ...BASE, rank: 'OLD_OPTION' }, { partial: true }), { ...BASE, rank: 'OLD_OPTION', summary: 'x' });
  // With no required fields at all, an empty update simply returns the normalized stored state.
  const optionalOnly: CustomFieldDef[] = [mk('note', 'メモ', 'text'), mk('old', '旧', 'text', { active: false })];
  assert.deepEqual(normalizeCustomValues(optionalOnly, {}, { note: '残る', old: '旧値', ghost: '消える' }, { partial: true }), { note: '残る', old: '旧値' });
  assert.deepEqual(normalizeCustomValues(optionalOnly, { note: '' }, { note: '残る', old: '旧値' }, { partial: true }), { old: '旧値' });
});

// ---------------------------------------------------------------------------
// toCsv (unit tests)
// ---------------------------------------------------------------------------
test('toCsv: RFC4180 quoting, CRLF records, numeric cells and formula neutralization', () => {
  const cols = [{ key: 's' }, { key: 'n', numeric: true }, { key: 'b' }];
  const rows = [
    { s: '=1+1', n: -5, b: true },
    { s: '+1', n: 0, b: false },
    { s: '-1', n: 1.5, b: null },
    { s: '@cmd', n: 0, b: undefined },
    { s: '\tTAB', n: 0, b: null },
    { s: '\rCR', n: 0, b: null },
    { s: 'a,b', n: 12, b: null },
    { s: 'say "hi"\nline2', n: 0, b: null },
    { s: 'plain', n: 1000000000000, b: true },
    { s: '', n: null, b: null },
  ];
  const raw = toCsv(cols, rows);
  assert.notEqual(raw.charCodeAt(0), 0xFEFF);
  assert.ok(raw.startsWith('s,n,b\r\n'));
  assert.ok(raw.endsWith('\r\n'));
  assert.ok(raw.includes("'=1+1,-5,true\r\n"));
  assert.ok(raw.includes("'+1,0,false\r\n"));
  assert.ok(raw.includes("'-1,1.5,\r\n"));
  assert.ok(raw.includes("'@cmd,0,\r\n"));
  assert.ok(raw.includes("'\tTAB,0,\r\n"));
  assert.ok(raw.includes('"\'\rCR",0,\r\n'));
  assert.ok(raw.includes('"a,b",12,\r\n'));
  assert.ok(raw.includes('"say ""hi""\nline2",0,\r\n'));
  const parsed = parseCsv(raw);
  assert.deepEqual(parsed[0], ['s', 'n', 'b']);
  assert.deepEqual(parsed.slice(1), [
    ["'=1+1", '-5', 'true'], ["'+1", '0', 'false'], ["'-1", '1.5', ''], ["'@cmd", '0', ''],
    ["'\tTAB", '0', ''], ["'\rCR", '0', ''], ['a,b', '12', ''], ['say "hi"\nline2', '0', ''],
    ['plain', '1000000000000', 'true'], ['', '', ''],
  ]);
  assert.equal(toCsv(cols, []), 's,n,b\r\n');
});

// ---------------------------------------------------------------------------
// Audit log & admin users
// ---------------------------------------------------------------------------
test('audit API: admin only, newest first, filters, actor names, limit and no tenant_id', async () => {
  assert.equal((await call(null, 'GET', '/audit')).status, 401);
  for (const u of [USER.aoki, USER.east]) {
    const r = await call(u, 'GET', '/audit');
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'この操作には管理者の権限が必要です。');
  }
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000);
  const tieAt = new Date('2021-06-01T00:00:00.000Z');
  const specs = [
    { key: 'a1', tenant: TENANT, actor: USER.director, label: '', action: 'audit.spec.alpha', ot: 'widget', oid: 'w1', outcome: 'success', detail: { n: 1 }, when: at(5) },
    { key: 'a2', tenant: TENANT, actor: null, label: '外部システム', action: 'audit.spec.alpha', ot: 'widget', oid: 'w2', outcome: 'failure', detail: { reason: 'boom' }, when: at(2) },
    { key: 'a3', tenant: TENANT, actor: USER.east, label: '記録ラベル', action: 'audit.spec.beta', ot: 'gadget', oid: 'g1', outcome: 'denied', detail: { reason: 'NO_GRANT' }, when: at(1) },
    { key: 'tie1', tenant: TENANT, actor: USER.director, label: '', action: 'audit.spec.tie', ot: 'widget', oid: 'tw1', outcome: 'success', detail: {}, when: tieAt },
    { key: 'tie2', tenant: TENANT, actor: USER.director, label: '', action: 'audit.spec.tie', ot: 'widget', oid: 'tw2', outcome: 'success', detail: {}, when: tieAt },
    { key: 'other', tenant: OTHER_TENANT, actor: null, label: '他社', action: 'audit.spec.alpha', ot: 'widget', oid: 'wx', outcome: 'success', detail: {}, when: at(0) },
    ...Array.from({ length: 5 }, (_, i) => ({ key: `lim${i + 1}`, tenant: TENANT, actor: USER.director, label: '', action: 'audit.spec.limit', ot: 'widget', oid: `l${i + 1}`, outcome: 'success', detail: { i }, when: at(10 - i) })),
  ];
  const ids: Record<string, number> = {};
  await db.write(async (q) => {
    for (const s of specs) {
      const r = await q(`insert into rock.audit_event (tenant_id, occurred_at, actor_id, actor_label, action, object_type, object_id, outcome, detail) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) returning id`, [s.tenant, s.when, s.actor, s.label, s.action, s.ot, s.oid, s.outcome, JSON.stringify(s.detail)]);
      ids[s.key] = r.rows[0].id;
    }
  });

  const alpha = await get(USER.director, '/audit?action=audit.spec.alpha');
  assert.deepEqual(alpha.map((a: any) => a.object_id), ['w2', 'w1']);
  for (const a of alpha) assert.deepEqual(Object.keys(a).sort(), [
    'action', 'actor_id', 'actor_label', 'actor_name', 'ai_worker_id', 'ai_worker_name', 'auth_method', 'detail', 'id', 'object_id', 'object_type', 'occurred_at', 'outcome', 'run_id',
    'token_created_by_name', 'token_expires_at', 'token_id', 'token_name', 'token_owner_name', 'token_revoked_at', 'token_scopes',
  ]);
  assert.equal(alpha[0].actor_id, null);
  assert.equal(alpha[0].actor_name, '外部システム');
  assert.equal(alpha[0].actor_label, '外部システム');
  assert.equal(alpha[0].outcome, 'failure');
  assert.deepEqual(alpha[0].detail, { reason: 'boom' });
  assert.equal(alpha[0].id, ids.a2);
  assert.equal(alpha[1].id, ids.a1);
  assert.equal(alpha[1].actor_id, USER.director);
  assert.equal(alpha[1].actor_name, '森川 玲');
  assert.equal(alpha[1].actor_label, '');
  assert.deepEqual(alpha[1].detail, { n: 1 });
  assert.equal(new Date(alpha[1].occurred_at).getTime(), at(5).getTime());
  assert.equal(Object.hasOwn(alpha[0], 'tenant_id'), false);
  // Another tenant's event is never returned.
  assert.equal(alpha.some((a: any) => a.object_id === 'wx'), false);

  // Actor name: an existing app_user wins over the recorded label; a missing user falls back to actor_label.
  const beta = await get(USER.director, '/audit?action=audit.spec.beta');
  assert.equal(beta.length, 1);
  assert.deepEqual([beta[0].actor_id, beta[0].actor_name, beta[0].actor_label, beta[0].outcome], [USER.east, '白石 悠', '記録ラベル', 'denied']);

  // Filters: outcome, objectType, objectId and combinations.
  assert.deepEqual((await get(USER.director, '/audit?action=audit.spec.alpha&outcome=failure')).map((a: any) => a.object_id), ['w2']);
  const gadgets = await get(USER.director, '/audit?objectType=gadget');
  assert.deepEqual(gadgets.map((a: any) => a.object_id), ['g1']);
  assert.equal((await get(USER.director, '/audit?objectType=gadget&objectId=g1&outcome=denied&action=audit.spec.beta')).length, 1);
  assert.equal((await get(USER.director, '/audit?objectType=gadget&objectId=other')).length, 0);
  assert.equal((await get(USER.director, '/audit?action=audit.spec.nothing')).length, 0);

  // Tie-break on id desc when occurred_at is equal.
  assert.deepEqual((await get(USER.director, '/audit?action=audit.spec.tie')).map((a: any) => a.object_id), ['tw2', 'tw1']);
  // Limits: default 100, explicit limit, and clamping to 500.
  assert.deepEqual((await get(USER.director, '/audit?action=audit.spec.limit&limit=2')).map((a: any) => a.object_id), ['l5', 'l4']);
  assert.deepEqual((await get(USER.director, '/audit?action=audit.spec.limit&limit=1')).map((a: any) => a.object_id), ['l5']);
  assert.deepEqual((await get(USER.director, '/audit?action=audit.spec.alpha&limit=1')).map((a: any) => a.object_id), ['w2']);
  const clamped = await get(USER.director, '/audit?limit=1000');
  assert.ok(clamped.length <= 500);
  assert.ok(clamped.length > 0);
  const all = await get(USER.director, '/audit');
  assert.equal(all.length, clamped.length);
  const sorted = [...all].sort((a: any, b: any) => new Date(b.occurred_at).getTime() - new Date(a.occurred_at).getTime() || Number(b.id) - Number(a.id));
  assert.deepEqual(all.map((a: any) => a.id), sorted.map((a: any) => a.id));
  for (const q of ['limit=0', 'limit=-1', 'limit=abc', 'limit=1.5', 'outcome=weird']) {
    assert.equal((await call(USER.director, 'GET', '/audit?' + q)).status, 422, q);
  }

  // Earlier tests' denial audits are visible to admins with resolved actor names.
  const denied = await get(USER.director, '/audit?action=custom_field.update&outcome=denied');
  assert.equal(denied.length, 2);
  assert.deepEqual(denied.map((a: any) => a.actor_name), ['白石 悠', '青木 陽']);
  assert.ok(denied.every((a: any) => a.outcome === 'denied' && a.detail.reason === 'NOT_ADMIN'));
});

test('admin users: admin only, includes inactive users, role, email and flags', async () => {
  assert.equal((await call(null, 'GET', '/admin/users')).status, 401);
  assert.equal((await call(USER.aoki, 'GET', '/admin/users')).status, 403);
  assert.equal((await call(USER.east, 'GET', '/admin/users')).status, 403);
  const list = await get(USER.director, '/admin/users');
  assert.equal(list.length, 9);
  for (const u of list) assert.deepEqual(Object.keys(u).sort(), ['active', 'email', 'id', 'is_admin', 'name', 'role']);
  const dir = list.find((u: any) => u.id === USER.director);
  assert.deepEqual([dir.name, dir.role, dir.email, dir.active, dir.is_admin], ['森川 玲', '営業部長', 'morikawa@rock.example', true, true]);
  const east = list.find((u: any) => u.id === USER.east);
  assert.deepEqual([east.role, east.active, east.is_admin], ['東日本課長', true, false]);
  await db.write((q) => q('update rock.app_user set active = false where id = $1', [USER.saegusa]));
  try {
    const withInactive = await get(USER.director, '/admin/users');
    assert.equal(withInactive.length, 9);
    const sae = withInactive.find((u: any) => u.id === USER.saegusa);
    assert.deepEqual([sae.active, sae.role, sae.is_admin], [false, '西日本担当', false]);
  } finally {
    await db.write((q) => q('update rock.app_user set active = true where id = $1', [USER.saegusa]));
  }
});

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------
const EXPORT_RESOURCES = ['deals', 'accounts', 'contacts', 'leads', 'quotes'] as const;
const EXPORT_HEADERS: Record<string, string[]> = {
  deals: ['id', 'name', 'account_name', 'owner_name', 'stage', 'amount', 'close_date', 'next_step', 'primary_contact_id', 'lost_reason', 'management_note'],
  accounts: ['id', 'name', 'industry', 'website', 'phone', 'address', 'description', 'owner_name'],
  contacts: ['id', 'account_name', 'name', 'title', 'department', 'email', 'phone', 'mobile', 'is_primary', 'owner_name'],
  leads: ['id', 'company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes', 'owner_name'],
  quotes: ['id', 'quote_number', 'deal_name', 'title', 'status', 'valid_until', 'notes', 'subtotal', 'discount_total', 'total', 'requires_approval', 'content_revision'],
};
const EXPORT_ID_SQL: Record<string, string> = {
  deals: "select id::text as id from rock.deal where tenant_id = $1 and archived_at is null and owner_id in (select user_id from rock.visible_users($1, $2)) order by close_date, id",
  accounts: "select id::text as id from rock.account where tenant_id = $1 and archived_at is null order by name, id",
  contacts: "select c.id::text as id from rock.contact c where c.tenant_id = $1 and c.archived_at is null and c.owner_id in (select user_id from rock.visible_users($1, $2)) order by c.created_at, c.id",
  leads: "select l.id::text as id from rock.lead l where l.tenant_id = $1 and l.archived_at is null and l.owner_id in (select user_id from rock.visible_users($1, $2)) order by l.created_at, l.id",
  quotes: "select q.id::text as id from rock.quote q join rock.deal d on d.id = q.deal_id where q.tenant_id = $1 and d.archived_at is null and d.owner_id in (select user_id from rock.visible_users($1, $2)) order by q.created_at, q.id",
};

test('exports: reps get 403 on every resource and denials are audited; unauthenticated is 401', async () => {
  for (const resource of EXPORT_RESOURCES) {
    const r = await rawCall(USER.aoki, 'GET', `/exports/${resource}`);
    assert.equal(r.status, 403, resource);
    assert.equal(((await r.json()) as { error: string }).error, 'この操作を行う権限がありません。');
  }
  assert.equal((await rawCall(null, 'GET', '/exports/deals')).status, 401);
  assert.equal((await rawCall(USER.aoki, 'GET', '/exports/unknown')).status, 404);
  const denied = (await db.read((q) => q("select actor_id, object_type, outcome, detail from rock.audit_event where action = 'export.create' and outcome = 'denied' order by id"))).rows;
  assert.equal(denied.length, 5);
  assert.ok(denied.every((a) => a.actor_id === USER.aoki && a.object_type === 'export' && a.detail.reason === 'NO_GRANT'));
  assert.deepEqual(denied.map((a) => a.detail.resource), [...EXPORT_RESOURCES]);
  // Refusals never write outbox events or success audits.
  assert.equal((await db.read((q) => q("select count(*)::int as n from rock.outbox_event where event_type = 'export.created'"))).rows[0].n, 0);
  assert.equal((await db.read((q) => q("select count(*)::int as n from rock.audit_event where action = 'export.create' and outcome = 'success'"))).rows[0].n, 0);
});

test('exports: manager/admin get visible rows with allowed fields, accurate values, headers and same-tx audit/outbox', async () => {
  const counts: Record<string, Record<string, number>> = {};
  const parsedByUser: Record<string, Record<string, { head: string[]; rows: string[][] }>> = {};
  for (const user of [USER.east, USER.director]) {
    parsedByUser[user] = {};
    for (const resource of EXPORT_RESOURCES) {
      const r = await rawCall(user, 'GET', `/exports/${resource}`);
      assert.equal(r.status, 200, `${resource} as ${user}`);
      assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
      const disp = r.headers.get('content-disposition') ?? '';
      assert.ok(disp.startsWith('attachment'), disp);
      assert.ok(disp.includes(`filename="${resource}.csv"`), disp);
      const text = await r.text();
      assert.ok(text.startsWith(EXPORT_HEADERS[resource].join(',') + '\r\n'), `${resource} header/CRLF`);
      assert.ok(text.endsWith('\r\n'));
      const parsed = parseCsv(text);
      const head = parsed[0]; const rows = parsed.slice(1);
      assert.deepEqual(head, EXPORT_HEADERS[resource]);
      const params = resource === 'accounts' ? [TENANT] : [TENANT, user];
      const expected = (await db.read((q) => q(EXPORT_ID_SQL[resource], params))).rows.map((x) => x.id);
      assert.equal(rows.length, expected.length, `${resource} row_count for ${user}`);
      assert.deepEqual(rows.map((row) => row[head.indexOf('id')]), expected);
      for (const row of rows) assert.equal(row.length, head.length);
      counts[user] = counts[user] ?? {}; counts[user][resource] = rows.length;
      parsedByUser[user][resource] = { head, rows };
    }
  }
  // Visibility: east (manager of the east team) sees fewer deals/contacts/leads than the admin, never more.
  for (const resource of ['deals', 'contacts', 'leads']) {
    assert.ok(counts[USER.east][resource] > 0, resource);
    assert.ok(counts[USER.east][resource] < counts[USER.director][resource], `${resource}: east ${counts[USER.east][resource]} vs director ${counts[USER.director][resource]}`);
  }
  assert.equal(counts[USER.east].accounts, counts[USER.director].accounts);
  assert.ok(counts[USER.east].quotes > 0 && counts[USER.east].quotes <= counts[USER.director].quotes);
  // Seed: 18 accounts, 36 contacts, 18 leads; all non-archived.
  assert.equal(counts[USER.director].accounts, 18);
  assert.equal(counts[USER.director].contacts, 36);
  assert.equal(counts[USER.director].leads, 18);
  // A west-team manager must not appear in east's exports.
  const westNames = ['小柳 凪', '早瀬 律', '三枝 遥'];
  const eastDealOwners = new Set(parsedByUser[USER.east].deals.rows.map((row) => row[EXPORT_HEADERS.deals.indexOf('owner_name')]));
  for (const n of westNames) assert.equal(eastDealOwners.has(n), false);
  assert.ok(eastDealOwners.size >= 2);
  const eastLeadOwners = new Set(parsedByUser[USER.east].leads.rows.map((row) => row[EXPORT_HEADERS.leads.indexOf('owner_name')]));
  for (const n of westNames) assert.equal(eastLeadOwners.has(n), false);

  // Deals: manager export has management_note (all read fields) and values match the database.
  const { head: dHead, rows: dRows } = parsedByUser[USER.east].deals;
  assert.ok(dHead.includes('management_note'));
  const d0 = Object.fromEntries(dHead.map((h, i) => [h, dRows[0][i]]));
  const dbDeal = (await db.read((q) => q("select d.id, d.name, d.stage, d.amount::text as amount, to_char(d.close_date, 'YYYY-MM-DD') as close_date, d.next_step, d.lost_reason, d.management_note, a.name as account_name, u.name as owner_name from rock.deal d join rock.account a on a.id = d.account_id join rock.app_user u on u.id = d.owner_id where d.id = $1", [d0.id]))).rows[0];
  for (const k of ['name', 'account_name', 'owner_name', 'stage', 'amount', 'close_date', 'next_step', 'lost_reason', 'management_note']) assert.equal(d0[k], dbDeal[k] ?? '', k);
  assert.match(d0.amount, /^[0-9]+$/);

  // Accounts: all tenant accounts (profile only).
  const { head: aHead, rows: aRows } = parsedByUser[USER.east].accounts;
  const a0 = Object.fromEntries(aHead.map((h, i) => [h, aRows[0][i]]));
  const dbAccount = (await db.read((q) => q("select a.id, a.name, a.industry, a.website, a.phone, a.address, a.description, u.name as owner_name from rock.account a join rock.app_user u on u.id = a.owner_id where a.id = $1", [a0.id]))).rows[0];
  for (const k of ['name', 'industry', 'website', 'phone', 'address', 'description', 'owner_name']) assert.equal(a0[k], dbAccount[k], k);

  // Contacts: visible owners only, is_primary as true/false.
  const { head: cHead, rows: cRows } = parsedByUser[USER.east].contacts;
  const c0 = Object.fromEntries(cHead.map((h, i) => [h, cRows[0][i]]));
  const dbContact = (await db.read((q) => q("select c.id, c.name, c.title, c.department, c.email, c.phone, c.mobile, c.is_primary, a.name as account_name, u.name as owner_name from rock.contact c join rock.account a on a.id = c.account_id join rock.app_user u on u.id = c.owner_id where c.id = $1", [c0.id]))).rows[0];
  for (const k of ['account_name', 'name', 'title', 'department', 'email', 'phone', 'mobile', 'owner_name']) assert.equal(c0[k], dbContact[k] ?? '', k);
  assert.equal(c0.is_primary, String(Boolean(dbContact.is_primary)));
  const cOwners = new Set(cRows.map((row) => row[cHead.indexOf('owner_name')]));
  for (const n of westNames) assert.equal(cOwners.has(n), false);

  // Leads: numeric estimated_amount stays numeric; values match the database.
  const { head: lHead, rows: lRows } = parsedByUser[USER.east].leads;
  const l0 = Object.fromEntries(lHead.map((h, i) => [h, lRows[0][i]]));
  const dbLead = (await db.read((q) => q("select l.id, l.company_name, l.contact_name, l.title, l.email, l.phone, l.source, l.status, l.estimated_amount::text as estimated_amount, l.notes, u.name as owner_name from rock.lead l join rock.app_user u on u.id = l.owner_id where l.id = $1", [l0.id]))).rows[0];
  for (const k of ['company_name', 'contact_name', 'title', 'email', 'phone', 'source', 'status', 'estimated_amount', 'notes', 'owner_name']) assert.equal(l0[k], dbLead[k] ?? '', k);
  assert.match(l0.estimated_amount, /^[0-9]+$/);
  for (const row of lRows) assert.match(row[lHead.indexOf('estimated_amount')], /^[0-9]+$/);

  // Quotes: visible deals only, numeric totals stay numeric.
  const { head: qHead, rows: qRows } = parsedByUser[USER.east].quotes;
  const q0 = Object.fromEntries(qHead.map((h, i) => [h, qRows[0][i]]));
  const dbQuote = (await db.read((q) => q("select q.id, q.quote_number, q.title, q.status, coalesce(to_char(q.valid_until, 'YYYY-MM-DD'), '') as valid_until, q.notes, q.subtotal::text as subtotal, q.discount_total::text as discount_total, q.total::text as total, q.requires_approval, q.content_revision, d.name as deal_name from rock.quote q join rock.deal d on d.id = q.deal_id where q.id = $1", [q0.id]))).rows[0];
  for (const k of ['quote_number', 'deal_name', 'title', 'status', 'valid_until', 'notes', 'subtotal', 'discount_total', 'total']) assert.equal(q0[k], dbQuote[k] ?? '', k);
  assert.equal(q0.requires_approval, String(Boolean(dbQuote.requires_approval)));
  assert.equal(q0.content_revision, String(dbQuote.content_revision));
  assert.ok(qRows.every((row) => /^[0-9]+$/.test(row[qHead.indexOf('total')])));

  // Every successful export wrote one success audit (no values) and one outbox event.
  for (const user of [USER.east, USER.director]) {
    for (const resource of EXPORT_RESOURCES) {
      const expectedCount = parsedByUser[user][resource].rows.length;
      const audit = (await db.read((q) => q("select actor_id, actor_label, action, object_type, object_id, outcome, detail from rock.audit_event where action = 'export.create' and outcome = 'success' and actor_id = $1 and detail->>'resource' = $2 order by id desc limit 1", [user, resource]))).rows[0];
      assert.ok(audit, `${resource} audit for ${user}`);
      assert.equal(audit.outcome, 'success');
      assert.equal(audit.object_type, 'export');
      assert.deepEqual(audit.detail, { resource, row_count: expectedCount });
      assert.deepEqual(Object.keys(audit.detail).sort(), ['resource', 'row_count']);
    }
  }
  const outbox = (await db.read((q) => q("select aggregate_type, aggregate_id, payload from rock.outbox_event where event_type = 'export.created' order by id"))).rows;
  assert.equal(outbox.length, 10);
  for (const resource of EXPORT_RESOURCES) {
    const forResource = outbox.filter((e) => e.aggregate_id === resource);
    assert.equal(forResource.length, 2, resource);
    assert.deepEqual(forResource.map((e) => e.payload), [{ resource, row_count: counts[USER.east][resource] }, { resource, row_count: counts[USER.director][resource] }]);
    assert.ok(forResource.every((e) => e.aggregate_type === 'export'));
  }
});

test('exports: formula injection is neutralized, quotes/newlines follow RFC4180 and numeric cells stay numeric', async () => {
  const accountId = (await db.read((q) => q('select id from rock.account where tenant_id = $1 and archived_at is null order by id limit 1', [TENANT]))).rows[0].id;
  const insertDeal = async (v: { name: string; nextStep: string; lostReason: string; mgmt: string; amount: number }) => (await db.write((q) => q(
    "insert into rock.deal (tenant_id, account_id, owner_id, name, stage, amount, close_date, next_step, lost_reason, management_note) values ($1, $2, $3, $4, 'contact', $5, '2026-12-31', $6, $7, $8) returning id",
    [TENANT, accountId, USER.aoki, v.name, v.amount, v.nextStep, v.lostReason, v.mgmt]))).rows[0].id as string;
  const aId = await insertDeal({ name: '=HYPERLINK("http://evil.example","click")', nextStep: '-1+1, "引用"\n二行目', lostReason: '@SUM(1,2)', mgmt: '\tTAB先頭', amount: 900000 });
  const bId = await insertDeal({ name: "+cmd|' /C calc'!A0", nextStep: '\rCR先頭', lostReason: '通常,カンマ "引用"\n改行', mgmt: "'=既にクォート済み", amount: 123456 });
  const leadId = (await db.write((q) => q(
    "insert into rock.lead (tenant_id, company_name, contact_name, title, email, phone, source, status, estimated_amount, notes, owner_id) values ($1, '=CMD()', '+担当', '-役職', '', '+03-0000', 'web', 'new', 777, '@SUM(A1:A2)', $2) returning id",
    [TENANT, USER.aoki]))).rows[0].id as string;

  const outboxBefore = (await db.read((q) => q("select count(*)::int as n from rock.outbox_event where event_type = 'export.created'"))).rows[0].n;
  const r = await rawCall(USER.east, 'GET', '/exports/deals');
  assert.equal(r.status, 200);
  const text = await r.text();
  // Raw RFC4180 quoting: formula prefix is added first, then the cell is quoted and inner double quotes are doubled.
  assert.ok(text.includes('"\'=HYPERLINK(""http://evil.example"",""click"")"'), 'quoted formula cell');
  const parsed = parseCsv(text);
  const head = parsed[0]; const rows = parsed.slice(1).map((row) => Object.fromEntries(head.map((h, i) => [h, row[i]])));
  const ra = rows.find((row) => row.id === aId); const rb = rows.find((row) => row.id === bId);
  assert.ok(ra && rb);
  assert.equal(ra.name, "'=HYPERLINK(\"http://evil.example\",\"click\")");
  assert.equal(ra.next_step, "'-1+1, \"引用\"\n二行目");
  assert.equal(ra.lost_reason, "'@SUM(1,2)");
  assert.equal(ra.management_note, "'\tTAB先頭");
  assert.equal(ra.amount, '900000', 'numeric cell must stay numeric without a quote prefix');
  assert.equal(rb.name, "'+cmd|' /C calc'!A0");
  assert.equal(rb.next_step, "'\rCR先頭");
  assert.equal(rb.lost_reason, '通常,カンマ "引用"\n改行', 'plain cells with commas/quotes/newlines round-trip unchanged');
  assert.equal(rb.management_note, "'=既にクォート済み");
  assert.equal(rb.amount, '123456');
  for (const row of rows) assert.match(row.amount, /^[0-9]+$/);

  // Leads export applies the same neutralization to string cells; estimated_amount stays numeric.
  const lr = await rawCall(USER.director, 'GET', '/exports/leads');
  assert.equal(lr.status, 200);
  const lParsed = parseCsv(await lr.text());
  const lHead = lParsed[0];
  const lRows = lParsed.slice(1).map((row) => Object.fromEntries(lHead.map((h, i) => [h, row[i]])));
  const injected = lRows.find((row) => row.id === leadId); assert.ok(injected);
  assert.equal(injected.company_name, "'=CMD()");
  assert.equal(injected.contact_name, "'+担当");
  assert.equal(injected.title, "'-役職");
  assert.equal(injected.notes, "'@SUM(A1:A2)");
  assert.equal(injected.estimated_amount, '777');

  // Audit/outbox details carry only the summary, never cell values or amounts.
  const audit = (await db.read((q) => q("select detail from rock.audit_event where action = 'export.create' and outcome = 'success' and detail->>'resource' = 'deals' order by id desc limit 1"))).rows[0];
  assert.deepEqual(Object.keys(audit.detail).sort(), ['resource', 'row_count']);
  assert.equal(audit.detail.row_count, rows.length);
  const leadAudit = (await db.read((q) => q("select detail from rock.audit_event where action = 'export.create' and outcome = 'success' and detail->>'resource' = 'leads' order by id desc limit 1"))).rows[0];
  assert.equal(leadAudit.detail.row_count, lRows.length);
  for (const secret of ['HYPERLINK', 'evil', 'SUM', '900000', '123456', 'PRIVATE']) assert.equal(JSON.stringify(audit.detail).includes(secret), false, secret);
  const outbox = (await db.read((q) => q("select payload from rock.outbox_event where event_type = 'export.created' order by id desc limit 1"))).rows[0];
  assert.deepEqual(Object.keys(outbox.payload).sort(), ['resource', 'row_count']);
  assert.equal(outbox.payload.row_count, lRows.length);
  assert.equal((await db.read((q) => q("select count(*)::int as n from rock.outbox_event where event_type = 'export.created'"))).rows[0].n, outboxBefore + 2);
});

// ---------------------------------------------------------------------------
// Lead CSV import
// ---------------------------------------------------------------------------
const leadsCount = async () => (await db.read((q) => q('select count(*)::int as n from rock.lead'))).rows[0].n;
const scalar = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows[0].n as number;
const IMPORT_HEADERS = ['companyName', 'contactName', 'title', 'email', 'phone', 'source', 'status', 'estimatedAmount', 'notes'];
const leadRow = (o: Record<string, string> = {}) => ({ companyName: '', contactName: '', title: '', email: '', phone: '', source: '', status: '', estimatedAmount: '', notes: '', ...o });

test('lead import: reps get 403 (denied audited), bad requests are rejected, 500-row and 512KiB limits hold', async () => {
  const count0 = await leadsCount();
  const denied0 = await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.import' and outcome = 'denied'");
  for (const dryRun of [undefined, true]) {
    const body: any = { csv: 'companyName\n拒否商会\n' };
    if (dryRun !== undefined) body.dryRun = dryRun;
    const r = await call(USER.aoki, 'POST', '/imports/leads', body);
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'この操作を行う権限がありません。');
  }
  assert.equal((await call(null, 'POST', '/imports/leads', { csv: 'companyName\nA' })).status, 401);
  assert.equal(await leadsCount(), count0);
  const denied = (await db.read((q) => q("select actor_id, object_type, outcome, detail from rock.audit_event where action = 'lead.import' and outcome = 'denied' order by id"))).rows;
  assert.equal(denied.length, denied0 + 2);
  for (const a of denied.slice(-2)) { assert.equal(a.actor_id, USER.aoki); assert.equal(a.object_type, 'lead'); assert.equal(a.detail.reason, 'NO_GRANT'); }

  // Request-body validation (manager is allowed, so these fail on input, not permission).
  for (const body of [[], null, 'x', {}, { csv: 123 }, { csv: ['companyName'] }, { csv: 'companyName\nA', dryRun: 'yes' }, { csv: 'companyName\nA', dryRun: 1 }, { csv: 'companyName\nA', extra: 1 }, { csv: '' }, { csv: '  \n\t ' }]) {
    const r = await call(USER.east, 'POST', '/imports/leads', body);
    assert.equal(r.status, 422, JSON.stringify(body));
  }
  // CSV structure / header errors reject the whole file with 422.
  for (const csv of ['foo,bar\n1,2', 'email\nx@example.test', 'companyName,CompanyName\nA,B', 'companyName\n"unclosed', 'companyName\n"bad"quote', 'companyName,email\n"a,b"x,c@example.test', ',\n', '\n\n']) {
    const r = await call(USER.east, 'POST', '/imports/leads', { csv, dryRun: true });
    assert.equal(r.status, 422, JSON.stringify(csv) + ': ' + JSON.stringify(r.body));
  }
  // Size limit: 2 MiB after BOM removal -> 413.
  const huge = 'companyName,notes\r\n巨大商会,' + 'x'.repeat(2 * 1024 * 1024) + '\r\n';
  assert.equal((await call(USER.east, 'POST', '/imports/leads', { csv: huge, dryRun: true })).status, 413);
  const justOver = 'companyName\n' + 'あ'.repeat(700 * 1024); // ~2.1 MiB in UTF-8
  assert.equal((await call(USER.east, 'POST', '/imports/leads', { csv: justOver, dryRun: true })).status, 413);

  // Header-only and trimmed/case-insensitive headers are accepted.
  for (const csv of ['companyName\r\n', ' CompanyName ', 'companyName\n\n\n']) {
    const r = await call(USER.east, 'POST', '/imports/leads', { csv, dryRun: true });
    assert.equal(r.status, 200, JSON.stringify(csv));
    assert.deepEqual(r.body, { dryRun: true, total: 0, imported: 0, skipped: 0, errors: [] });
  }
  // 2,500 data rows: allowed on dryRun without writing anything; 2,501 rejected.
  const success0 = await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.import' and outcome = 'success'");
  const outbox0 = await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'leads.imported'");
  const makeRows = (n: number) => 'companyName\n' + Array.from({ length: n }, (_, i) => '一括テスト商会' + (i + 1)).join('\n') + '\n';
  const ok2500 = await call(USER.east, 'POST', '/imports/leads', { csv: makeRows(2500), dryRun: true });
  assert.equal(ok2500.status, 200, JSON.stringify(ok2500.body));
  assert.deepEqual(ok2500.body, { dryRun: true, total: 2500, imported: 2500, skipped: 0, errors: [] });
  assert.equal((await call(USER.east, 'POST', '/imports/leads', { csv: makeRows(2501), dryRun: true })).status, 422);
  // Nothing above wrote to the database or wrote an audit/outbox event.
  assert.equal(await leadsCount(), count0);
  assert.equal(await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.import' and outcome = 'success'"), success0);
  assert.equal(await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'leads.imported'"), outbox0);
  assert.equal(await scalar("select count(*)::int as n from rock.lead where company_name like '一括テスト商会%'"), 0);
});

test('lead import: BOM, shuffled headers, quoted commas/newlines and defaults; dryRun writes nothing, real import writes audit/outbox', async () => {
  const headers = ['Email', 'COMPANYNAME', 'contactName', 'title', 'phone', 'source', 'status', 'estimatedAmount', 'notes'];
  const notes = 'メモ1行目\nメモ2行目, "引用"\r\nメモ3行目';
  const rows: Record<string, string>[] = [
    { email: 'TARO@Example.Test', companyname: 'テスト, "引用" 株式会社', contactname: '山田 太郎', title: '部長', phone: '03-0000-0000', source: 'web', status: 'qualified', estimatedamount: '1500000', notes },
    { companyname: 'デフォルト商会' },
    { companyname: 'Acme Rocks', contactname: 'Alice', email: 'alice@example.test' },
  ];
  const csv = buildCsv(headers, rows, { bom: true, eol: '\n' });
  const count0 = await leadsCount();
  const success0 = await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.import' and outcome = 'success'");
  const outbox0 = await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'leads.imported'");
  const created0 = await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'lead.created'");
  const lead0 = await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.created'");

  const dry = await call(USER.east, 'POST', '/imports/leads', { csv, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.deepEqual(dry.body, { dryRun: true, total: 3, imported: 3, skipped: 0, errors: [] });
  assert.equal(await leadsCount(), count0);
  assert.equal(await scalar("select count(*)::int as n from rock.lead where company_name = 'Acme Rocks'"), 0);
  assert.equal(await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.import' and outcome = 'success'"), success0);
  assert.equal(await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'leads.imported'"), outbox0);
  assert.equal(await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'lead.created'"), created0);
  // Admin dryRun is allowed too and still writes nothing.
  const adminDry = await call(USER.director, 'POST', '/imports/leads', { csv, dryRun: true });
  assert.equal(adminDry.status, 200);
  assert.deepEqual(adminDry.body, { dryRun: true, total: 3, imported: 3, skipped: 0, errors: [] });
  assert.equal(await leadsCount(), count0);

  const real = await call(USER.east, 'POST', '/imports/leads', { csv });
  assert.equal(real.status, 200, JSON.stringify(real.body));
  assert.deepEqual(real.body, { dryRun: false, total: 3, imported: 3, skipped: 0, errors: [] });
  assert.equal(await leadsCount(), count0 + 3);
  const names = ['テスト, "引用" 株式会社', 'デフォルト商会', 'Acme Rocks'];
  const inserted = (await db.read((q) => q('select * from rock.lead where tenant_id = $1 and company_name = any($2::text[])', [TENANT, names]))).rows;
  assert.equal(inserted.length, 3);
  const t = inserted.find((r) => r.company_name === 'テスト, "引用" 株式会社'); assert.ok(t);
  assert.deepEqual([t.contact_name, t.title, t.email, t.phone, t.source, t.status, t.estimated_amount, t.notes, t.owner_id, t.archived_at, t.converted_at, t.custom], ['山田 太郎', '部長', 'taro@example.test', '03-0000-0000', 'web', 'qualified', 1500000, notes, USER.east, null, null, {}]);
  const d = inserted.find((r) => r.company_name === 'デフォルト商会'); assert.ok(d);
  assert.deepEqual([d.contact_name, d.title, d.email, d.phone, d.source, d.status, d.estimated_amount, d.notes, d.owner_id], ['', '', '', '', 'other', 'new', 0, '', USER.east]);
  const a = inserted.find((r) => r.company_name === 'Acme Rocks'); assert.ok(a);
  assert.deepEqual([a.contact_name, a.title, a.email, a.phone, a.source, a.status, a.estimated_amount, a.notes, a.owner_id], ['Alice', '', 'alice@example.test', '', 'other', 'new', 0, '', USER.east]);
  const audit = (await db.read((q) => q("select actor_id, object_type, object_id, outcome, detail from rock.audit_event where action = 'lead.import' and outcome = 'success' order by id desc limit 1"))).rows[0];
  assert.equal(audit.actor_id, USER.east); assert.equal(audit.object_type, 'lead'); assert.equal(audit.outcome, 'success');
  assert.deepEqual(audit.detail, { total: 3, imported: 3, skipped: 0 });
  assert.deepEqual(Object.keys(audit.detail).sort(), ['imported', 'skipped', 'total']);
  assert.equal(JSON.stringify(audit.detail).includes('taro'), false);
  const impEv = (await db.read((q) => q("select aggregate_type, payload from rock.outbox_event where event_type = 'leads.imported' order by id desc limit 1"))).rows[0];
  assert.equal(impEv.aggregate_type, 'lead');
  assert.deepEqual(impEv.payload, { total: 3, imported: 3, skipped: 0 });
  const createdEvents = (await db.read((q) => q("select aggregate_id, payload from rock.outbox_event where event_type = 'lead.created' order by id"))).rows;
  assert.equal(createdEvents.length, created0 + 3);
  for (const r of inserted) assert.ok(createdEvents.slice(-3).some((e) => e.aggregate_id === r.id && e.payload.source === 'import' && e.payload.ownerId === USER.east));
  assert.equal(await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.created'"), lead0);
});

test('lead import: invalid rows are reported with record row numbers while valid rows still import', async () => {
  const headers = IMPORT_HEADERS;
  const rows = [
    leadRow({ companyName: '部分成功商事', contactName: '佐藤', title: '部長', email: 'sato@example.test', phone: '03-1111-2222', source: 'web', status: 'working', estimatedAmount: '500000', notes: '1行目\n2行目' }),
    leadRow({ companyName: '', contactName: '空会社', email: 'bad', source: 'fax', status: 'converted', estimatedAmount: '-1' }),
    leadRow({ companyName: '部分成功商事2' }),
    leadRow({ companyName: 'x'.repeat(121) }),
    leadRow({ companyName: '形式エラー商事', email: 'foo@bar' }),
    leadRow({ companyName: 'ステータスエラー商事', status: 'converted' }),
    leadRow({ companyName: '金額小数商事', estimatedAmount: '1.5' }),
    leadRow({ companyName: '金額超過商事', estimatedAmount: '1000000000001' }),
    leadRow({ companyName: '金額文字商事', estimatedAmount: '1e6' }),
    leadRow({ companyName: '流入元エラー商事', source: 'fax' }),
    leadRow({ companyName: '担当長商事', contactName: 'x'.repeat(101) }),
    leadRow({ companyName: '役職長商事', title: 'x'.repeat(101) }),
    leadRow({ companyName: '電話長商事', phone: '0'.repeat(41) }),
    leadRow({ companyName: 'メモ長商事', notes: 'x'.repeat(4001) }),
  ];
  const badLine = '列数超過商事,担当,部長,badcols@example.test,03-0,web,new,100,メモ,余分';
  const finalLine = '最終成功商事,田中,課長,last@example.test,03-9999,referral,qualified,1000000,最終行';
  const csv = buildCsv(headers, rows, { eol: '\n' }) + badLine + '\n' + finalLine + '\n';
  const count0 = await leadsCount();
  const r = await call(USER.east, 'POST', '/imports/leads', { csv });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.dryRun, false);
  assert.equal(r.body.total, 16);
  assert.equal(r.body.imported, 3);
  assert.equal(r.body.skipped, 13);
  assert.equal(r.body.imported + r.body.skipped, r.body.total);
  const expectedBadRows = rows.map((_, i) => i + 2).filter((row) => row !== 2 && row !== 4);
  expectedBadRows.push(rows.length + 2);
  assert.deepEqual(r.body.errors.map((e: any) => e.row), expectedBadRows);
  for (const e of r.body.errors) assert.deepEqual(Object.keys(e).sort(), ['message', 'row']);
  const msg = (row: number) => r.body.errors.find((e: any) => e.row === row).message as string;
  for (const part of ['会社名を入力してください。', 'メールアドレスの形式が正しくありません。', '流入元が正しくありません。', 'ステータスが正しくありません。', '見積金額は 0〜1,000,000,000,000 の整数で入力してください。']) assert.ok(msg(3).includes(part), part + ' / ' + msg(3));
  assert.ok(msg(5).includes('会社名は120文字までです。'));
  assert.ok(msg(6).includes('メールアドレスの形式が正しくありません。'));
  assert.ok(msg(7).includes('ステータスが正しくありません。'));
  for (const badRow of [8, 9, 10]) assert.ok(msg(badRow).includes('見積金額は 0〜1,000,000,000,000 の整数で入力してください。'), String(badRow));
  assert.ok(msg(11).includes('流入元が正しくありません。'));
  assert.ok(msg(12).includes('担当者名は100文字までです。'));
  assert.ok(msg(13).includes('役職は100文字までです。'));
  assert.ok(msg(14).includes('電話番号は40文字までです。'));
  assert.ok(msg(15).includes('メモは4000文字までです。'));
  assert.ok(msg(16).includes('列数がヘッダーと一致しません'));
  assert.equal(await leadsCount(), count0 + 3);
  const ok = (await db.read((q) => q('select * from rock.lead where tenant_id = $1 and owner_id = $2 and company_name = any($3::text[]) order by company_name', [TENANT, USER.east, ['部分成功商事', '部分成功商事2', '最終成功商事']]))).rows;
  assert.equal(ok.length, 3);
  const first = ok.find((x) => x.company_name === '部分成功商事'); assert.ok(first);
  assert.deepEqual([first.contact_name, first.title, first.email, first.phone, first.source, first.status, first.estimated_amount, first.notes], ['佐藤', '部長', 'sato@example.test', '03-1111-2222', 'web', 'working', 500000, '1行目\n2行目']);
  const second = ok.find((x) => x.company_name === '部分成功商事2'); assert.ok(second);
  assert.deepEqual([second.source, second.status, second.estimated_amount, second.email], ['other', 'new', 0, '']);
  const last = ok.find((x) => x.company_name === '最終成功商事'); assert.ok(last);
  assert.deepEqual([last.contact_name, last.title, last.email, last.phone, last.source, last.status, last.estimated_amount, last.notes, last.owner_id], ['田中', '課長', 'last@example.test', '03-9999', 'referral', 'qualified', 1000000, '最終行', USER.east]);
  for (const badName of ['形式エラー商事', 'ステータスエラー商事', '金額小数商事', '金額超過商事', '金額文字商事', '流入元エラー商事', '担当長商事', '役職長商事', '電話長商事', 'メモ長商事', '列数超過商事']) {
    assert.equal(await scalar('select count(*)::int as n from rock.lead where company_name = $1', [badName]), 0, badName);
  }
  const audit = (await db.read((q) => q("select actor_id, detail from rock.audit_event where action = 'lead.import' and outcome = 'success' order by id desc limit 1"))).rows[0];
  assert.equal(audit.actor_id, USER.east);
  assert.deepEqual(audit.detail, { total: 16, imported: 3, skipped: 13 });
  const impEv = (await db.read((q) => q("select payload from rock.outbox_event where event_type = 'leads.imported' order by id desc limit 1"))).rows[0];
  assert.deepEqual(impEv.payload, { total: 16, imported: 3, skipped: 13 });
});

test('lead import: existing and in-file duplicates are skipped; dryRun previews the same result without writing', async () => {
  const seedLead = (await db.read((q) => q("select company_name, contact_name, email, owner_id from rock.lead where tenant_id = $1 and company_name = '見込み商会1' and archived_at is null", [TENANT]))).rows;
  assert.equal(seedLead.length, 1);
  assert.deepEqual([seedLead[0].contact_name, seedLead[0].email], ['担当者1', 'lead1@example.test']);
  // Archived leads are outside the duplicate scope: re-importing them creates a new active lead.
  await db.write((q) => q("insert into rock.lead (tenant_id, company_name, contact_name, email, owner_id, archived_at) values ($1, 'アーカイブ済み商会', '旧担当', 'archived@example.test', $2, now())", [TENANT, USER.aoki]));
  const headers = IMPORT_HEADERS;
  const rows = [
    leadRow({ companyName: '別会社A', email: 'LEAD1@EXAMPLE.TEST' }),
    // 0 -> row 2: duplicate by existing email (case-insensitive)
    leadRow({ companyName: '見込み商会1', contactName: '担当者1' }),
    // 1 -> row 3: duplicate by existing company+contact
    leadRow({ companyName: '見込み商会3' }),
    // 2 -> row 4: incoming contact empty -> company-only duplicate
    leadRow({ companyName: '見込み商会1', contactName: '別人' }),
    // 3 -> row 5: same company, different contact -> accepted
    leadRow({ companyName: 'acme rocks', contactName: 'ALICE' }),
    // 4 -> row 6: duplicate by pair (case-insensitive)
    leadRow({ companyName: 'アーカイブ済み商会', contactName: '旧担当', email: 'archived@example.test' }),
    // 5 -> row 7: archived lead is not a duplicate -> accepted
    leadRow({ companyName: '重複テスト株式会社', contactName: '第一担当', email: 'dupfile@example.test' }),
    // 6 -> row 8: accepted
    leadRow({ companyName: '重複テスト株式会社', contactName: '第一担当', email: 'dupfile@example.test' }),
    // 7 -> row 9: same email + pair in file -> skipped
    leadRow({ companyName: '重複テスト株式会社', contactName: '第二担当', email: 'dupfile2@example.test' }),
    // 8 -> row 10: accepted
    leadRow({ companyName: '重複テスト株式会社', contactName: '第二担当', email: 'other-email@example.test' }),
    // 9 -> row 11: same pair in file -> skipped
    leadRow({ companyName: '別法人インライン', email: 'same@example.test' }),
    // 10 -> row 12: accepted
    leadRow({ companyName: '別法人インライン2', email: 'SAME@example.test' }),
    // 11 -> row 13: same email in file -> skipped
    leadRow({ companyName: '会社のみ重複', contactName: '担当X', email: 'x@example.test' }),
    // 12 -> row 14: accepted
    leadRow({ companyName: '会社のみ重複' }),
    // 13 -> row 15: incoming contact empty, company seen in file -> skipped
    leadRow({ companyName: '重複テスト株式会社', contactName: '第三担当', email: 'invalid-email' }),
    // 14 -> row 16: invalid -> error, not registered
    leadRow({ companyName: '重複テスト株式会社', contactName: '第三担当', email: 'third@example.test' }),
    // 15 -> row 17: accepted (invalid row did not register)
  ];
  const csv = buildCsv(headers, rows, { eol: '\r\n' });
  const count0 = await leadsCount();
  const success0 = await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.import' and outcome = 'success'");
  const outbox0 = await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'leads.imported'");
  const dry = await call(USER.director, 'POST', '/imports/leads', { csv, dryRun: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.dryRun, true);
  assert.equal(dry.body.total, 16);
  assert.equal(dry.body.imported, 7);
  assert.equal(dry.body.skipped, 9);
  assert.equal(dry.body.imported + dry.body.skipped, dry.body.total);
  assert.deepEqual(dry.body.errors.map((e: any) => e.row), [16]);
  assert.ok(dry.body.errors[0].message.includes('メールアドレスの形式が正しくありません。'));
  assert.equal(await leadsCount(), count0);
  assert.equal(await scalar("select count(*)::int as n from rock.audit_event where action = 'lead.import' and outcome = 'success'"), success0);
  assert.equal(await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'leads.imported'"), outbox0);
  assert.equal(await scalar("select count(*)::int as n from rock.lead where company_name = '別法人インライン'"), 0);

  const real = await call(USER.east, 'POST', '/imports/leads', { csv });
  assert.equal(real.status, 200, JSON.stringify(real.body));
  assert.deepEqual(real.body, { ...dry.body, dryRun: false });
  assert.equal(await leadsCount(), count0 + 7);
  const companies = ['見込み商会1', 'アーカイブ済み商会', '重複テスト株式会社', '別法人インライン', '会社のみ重複'];
  const importedRows = (await db.read((q) => q('select company_name, contact_name, email, owner_id from rock.lead where tenant_id = $1 and owner_id = $2 and company_name = any($3::text[])', [TENANT, USER.east, companies]))).rows;
  assert.equal(importedRows.length, 7);
  const byPair = (c: string, n: string) => importedRows.find((x) => x.company_name === c && x.contact_name === n);
  assert.equal(byPair('見込み商会1', '別人')?.email, '');
  assert.equal(byPair('見込み商会1', '担当者1'), undefined, 'existing lead must not be duplicated');
  assert.equal(byPair('見込み商会1', '別人')?.owner_id, USER.east);
  assert.equal(byPair('アーカイブ済み商会', '旧担当')?.email, 'archived@example.test');
  assert.equal(byPair('重複テスト株式会社', '第一担当')?.email, 'dupfile@example.test');
  assert.equal(byPair('重複テスト株式会社', '第二担当')?.email, 'dupfile2@example.test');
  assert.equal(byPair('重複テスト株式会社', '第三担当')?.email, 'third@example.test');
  assert.equal(byPair('別法人インライン', '')?.email, 'same@example.test');
  assert.equal(byPair('会社のみ重複', '担当X')?.email, 'x@example.test');
  for (const skippedCompany of ['別法人インライン2', '別会社A']) {
    assert.equal(await scalar('select count(*)::int as n from rock.lead where company_name = $1', [skippedCompany]), 0, skippedCompany);
  }
  assert.equal(await scalar("select count(*)::int as n from rock.lead where company_name = '重複テスト株式会社'"), 3);
  assert.equal(await scalar("select count(*)::int as n from rock.lead where company_name = '見込み商会1' and archived_at is null"), 2);
  assert.equal(await scalar("select count(*)::int as n from rock.lead where company_name = '見込み商会3' and archived_at is null"), 1);
  const audit = (await db.read((q) => q("select actor_id, detail from rock.audit_event where action = 'lead.import' and outcome = 'success' order by id desc limit 1"))).rows[0];
  assert.equal(audit.actor_id, USER.east);
  assert.deepEqual(audit.detail, { total: 16, imported: 7, skipped: 9 });
  assert.equal(JSON.stringify(audit.detail).includes('example.test'), false);
  const impEv = (await db.read((q) => q("select payload from rock.outbox_event where event_type = 'leads.imported' order by id desc limit 1"))).rows[0];
  assert.deepEqual(impEv.payload, { total: 16, imported: 7, skipped: 9 });
  assert.equal(await scalar("select count(*)::int as n from rock.outbox_event where event_type = 'leads.imported'"), outbox0 + 1);
});


// ---------------------------------------------------------------------------
// Optional cross-object search
// ---------------------------------------------------------------------------
test('search: every role searches within visibility and field permissions; q limits and literal ILIKE wildcards', async () => {
  assert.equal((await call(null, 'GET', '/search?q=x')).status, 401);
  assert.equal((await call(USER.aoki, 'GET', '/search')).status, 422);
  for (const q of ['', '   ', 'あ'.repeat(51)]) assert.equal((await call(USER.aoki, 'GET', '/search?q=' + encodeURIComponent(q))).status, 422, q);
  assert.equal((await call(USER.aoki, 'GET', '/search?q=' + encodeURIComponent('あ'.repeat(50)))).status, 200);
  // Leads: seeded contact names contain 担当者; rep sees own 3, east manager 9, admin 18.
  const rep = await get(USER.aoki, '/search?q=' + encodeURIComponent('担当者'));
  const mgr = await get(USER.east, '/search?q=' + encodeURIComponent('担当者'));
  const adm = await get(USER.director, '/search?q=' + encodeURIComponent('担当者'));
  assert.deepEqual([rep.leads.length, mgr.leads.length, adm.leads.length], [3, 9, 18]);
  assert.ok(rep.leads.every((h: any) => h.type === 'lead' && h.title.startsWith('見込み商会')));
  for (const h of rep.leads) assert.deepEqual(Object.keys(h).sort(), ['id', 'subtitle', 'title', 'type']);
  for (const bucket of ['deals', 'accounts', 'contacts', 'leads']) {
    assert.ok(Array.isArray(rep[bucket]) && Array.isArray(mgr[bucket]) && Array.isArray(adm[bucket]), bucket);
    for (const res of [rep, mgr, adm]) { assert.ok(res[bucket].length <= 20, bucket + ' must be capped at 20'); }
  }
  // Accounts are tenant-wide profile matches (profile fields only).
  const acc = await get(USER.aoki, '/search?q=' + encodeURIComponent('製造'));
  assert.equal(acc.accounts.length, 3);
  assert.ok(acc.accounts.every((h: any) => h.type === 'account' && h.subtitle.includes('製造')));
  // Deals: 管理 matches seeded deal names across owners; results stay inside each caller's visible team.
  const repDeals = await get(USER.aoki, '/search?q=' + encodeURIComponent('管理'));
  const mgrDeals = await get(USER.east, '/search?q=' + encodeURIComponent('管理'));
  const admDeals = await get(USER.director, '/search?q=' + encodeURIComponent('管理'));
  assert.deepEqual([repDeals.deals.length, mgrDeals.deals.length, admDeals.deals.length], [2, 5, 9]);
  const idsOf = (res: any) => new Set(res.deals.map((h: any) => h.id));
  const repIds = idsOf(repDeals); const mgrIds = idsOf(mgrDeals); const admIds = idsOf(admDeals);
  assert.ok([...repIds].every((id) => mgrIds.has(id)), 'rep deals must be a subset of the manager\'s');
  assert.ok([...mgrIds].every((id) => admIds.has(id)), 'manager deals must be a subset of the admin\'s');
  assert.ok(repDeals.deals.every((h: any) => h.type === 'deal' && h.subtitle.includes('青木 陽')));
  const westNames = ['小柳 凪', '早瀬 律', '三枝 遥'];
  for (const h of mgrDeals.deals) { for (const n of westNames) assert.equal(h.subtitle.includes(n), false); }
  assert.ok(mgrDeals.deals.every((h: any) => h.title && !('management_note' in h) && !('amount' in h) && !('owner_id' in h)));
  for (const h of repDeals.deals) assert.deepEqual(Object.keys(h).sort(), ['id', 'subtitle', 'title', 'type']);
  // Contacts: owner-scoped; admin result is capped at 20 even though 36 seeded contacts match the email domain.
  const repC = await get(USER.aoki, '/search?q=' + encodeURIComponent('@example.test'));
  const mgrC = await get(USER.east, '/search?q=' + encodeURIComponent('@example.test'));
  const admC = await get(USER.director, '/search?q=' + encodeURIComponent('@example.test'));
  assert.deepEqual([repC.contacts.length, mgrC.contacts.length, admC.contacts.length], [6, 18, 20]);
  assert.ok(repC.contacts.every((h: any) => h.type === 'contact' && h.subtitle.includes('@example.test')));
  // Wildcards are matched literally: %, _ and the escape char ! never match everything.
  for (const wildcard of ['%', '_', '%%', '%商', '_者']) {
    const w = await get(USER.director, '/search?q=' + encodeURIComponent(wildcard));
    assert.deepEqual([w.deals.length, w.accounts.length, w.contacts.length, w.leads.length], [0, 0, 0, 0], wildcard);
  }
  // '!' is the ESCAPE character and is itself escaped: only the injected deal whose name literally contains '!' matches.
  const bang = await get(USER.director, '/search?q=' + encodeURIComponent('!'));
  assert.deepEqual([bang.deals.length, bang.accounts.length, bang.contacts.length, bang.leads.length], [1, 0, 0, 0]);
  assert.equal(bang.deals[0].title, "+cmd|' /C calc'!A0");
  // A literal % inside a name is still found.
  const wildAccount = await db.write((q) => q("insert into rock.account (tenant_id, owner_id, name, industry) values ($1, $2, '割引100%取引先', '卸売') returning id", [TENANT, USER.aoki]));
  const found = await get(USER.aoki, '/search?q=' + encodeURIComponent('100%'));
  assert.ok(found.accounts.some((h: any) => h.id === wildAccount.rows[0].id && h.title === '割引100%取引先'));
});
