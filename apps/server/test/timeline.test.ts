import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { setup } from '@rock/db/setup';
import { TENANT, USER } from '@rock/db/seed';
import { createApp } from '../src/app.ts';

// This file owns a throwaway database so parallel test files never share state.
const TEST_DB = 'rock_mvp_test_timeline';
const TEST_SECRET = 'timeline-test-secret';
process.env.ROCK_DB = TEST_DB;
process.env.ROCK_TIMELINE_CURSOR_SECRET = TEST_SECRET;

let db: ReturnType<typeof openDb>;
let app: ReturnType<typeof createApp>;

before(async () => {
  await setup(TEST_DB, true);
  db = openDb(TEST_DB);
  app = createApp(db);
});
after(async () => { await db.close(); });

const ERR_NOT_FOUND = '商談が見つかりません。';
const ERR_CURSOR = '続きの履歴を読み込めませんでした。最新の履歴を読み直してください。';
const ERR_BODY = '投稿の形式が正しくありません。';
const ERR_SCOPE = '投稿の対象が正しくありません。';
const SAME_TIME_FIXED = '2026-11-30T03:00:00.123456Z';

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; headers: Headers }> {
  const response = await app.request('/api' + path, {
    method,
    headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = text === '' ? null : JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, headers: response.headers };
}

async function getOk(user: string, path: string): Promise<any> {
  const response = await call(user, 'GET', path);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body;
}

async function createDealFor(user: string, name: string): Promise<any> {
  const accounts = await getOk(user, '/accounts') as any[];
  assert.ok(accounts.length > 0);
  const response = await call(user, 'POST', '/deals', {
    name, accountId: accounts[0].id, amount: 1_000_000, closeDate: '2027-03-31', nextStep: '初回訪問', stage: 'contact',
  });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body;
}

async function contextFor(user: string, dealId: string): Promise<any> {
  return await getOk(user, '/deals/' + dealId + '/timeline/context');
}

async function timeline(user: string, dealId: string, query = ''): Promise<{ status: number; body: any; headers: Headers }> {
  return await call(user, 'GET', '/deals/' + dealId + '/timeline' + query);
}

function submission(scope: any, submissionId: string, text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { scope, submissionId, audience: 'internal', body: { format: 'plain', text }, ...extra };
}

function decodeCursor(token: string): any {
  const parts = token.split('.');
  assert.equal(parts.length, 3);
  return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
}

function signTestCursor(payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', TEST_SECRET).update('rock-timeline-cursor.v1.' + body).digest('base64url');
  return 'v1.' + body + '.' + sig;
}

async function insertEvent(dealId: string, actor: string, kind: string, body = '', oldValue: string | null = null, newValue: string | null = null, createdAt?: string): Promise<number> {
  return await db.write(async (q) => {
    const row = createdAt === undefined
      ? (await q('insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value) values ($1, $2, $3, $4, $5, $6, $7) returning id',
        [TENANT, dealId, actor, kind, body, oldValue, newValue])).rows[0]
      : (await q('insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz) returning id',
        [TENANT, dealId, actor, kind, body, oldValue, newValue, createdAt])).rows[0];
    return Number(row.id);
  });
}

async function expectedOrder(dealId: string, kinds?: string[]): Promise<Array<{ id: number; cursorAt: string }>> {
  return await db.read(async (q) => {
    const rows = kinds === undefined
      ? (await q("select id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') as cursor_at from rock.deal_event where deal_id = $1 order by created_at desc, id desc", [dealId])).rows
      : (await q("select id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') as cursor_at from rock.deal_event where deal_id = $1 and kind = any($2::text[]) order by created_at desc, id desc", [dealId, kinds])).rows;
    return rows.map((row: any) => ({ id: Number(row.id), cursorAt: String(row.cursor_at) }));
  });
}

// ---------------------------------------------------------------------------

test('層②可視性: 青木の商談は藤野から404、不存在・不正ID・アーカイブ済みも同じ404、上長は閲覧できる', async () => {
  const deal = await createDealFor(USER.aoki, '可視性テスト商談');
  const scope = (await contextFor(USER.aoki, deal.id)).scope;
  assert.equal(scope.tenantId, TENANT);
  assert.deepEqual(scope.subject, { type: 'deal', id: deal.id });

  // Sideways (fujino) gets exactly the same 404 as a missing deal on list, context, posting and status lookup.
  const missing = '00000000-0000-4000-8000-999999999999';
  const fujinoTimeline = await timeline(USER.fujino, deal.id);
  const missingTimeline = await timeline(USER.fujino, missing);
  assert.equal(fujinoTimeline.status, 404);
  assert.equal(fujinoTimeline.body.error, ERR_NOT_FOUND);
  assert.equal(fujinoTimeline.body.code, 'NOT_FOUND');
  assert.match(String(fujinoTimeline.body.errorId), /^err_[0-9a-f]{16}$/);
  assert.deepEqual({ error: missingTimeline.body.error, code: missingTimeline.body.code }, { error: fujinoTimeline.body.error, code: fujinoTimeline.body.code });
  assert.equal((await call(USER.fujino, 'GET', '/deals/' + deal.id + '/timeline/context')).status, 404);
  assert.equal((await call(USER.fujino, 'GET', '/deals/' + deal.id + '/timeline/context')).body.error, ERR_NOT_FOUND);
  const badId = await timeline(USER.fujino, 'not-a-uuid');
  assert.equal(badId.status, 404);
  assert.equal(badId.body.error, ERR_NOT_FOUND);
  assert.equal(badId.body.code, 'NOT_FOUND');

  const fujinoPost = await call(USER.fujino, 'POST', '/deals/' + deal.id + '/timeline/comments', submission(scope, 'fujino-1', '見えてはいけない投稿'));
  assert.equal(fujinoPost.status, 404);
  assert.equal(fujinoPost.body.error, ERR_NOT_FOUND);
  assert.equal(fujinoPost.body.code, 'NOT_FOUND');
  assert.equal((await call(USER.fujino, 'GET', '/deals/' + deal.id + '/timeline/submissions/fujino-1')).status, 404);
  const leaked = await db.read(async (q) => (await q('select count(*)::int as n from rock.deal_event where deal_id = $1 and body = $2', [deal.id, '見えてはいけない投稿'])).rows[0].n);
  assert.equal(leaked, 0);

  // The manager above aoki can read the same deal.
  assert.equal((await timeline(USER.east, deal.id)).status, 200);
  assert.equal((await call(USER.east, 'GET', '/deals/' + deal.id + '/timeline/context')).status, 200);

  // Missing authentication is 401 from the app's dev-auth middleware.
  assert.equal((await call(null, 'GET', '/deals/' + deal.id + '/timeline')).status, 401);

  // Archived deals are hidden by layer 2 even from their owner and manager.
  await db.write(async (q) => { await q('update rock.deal set archived_at = now() where id = $1', [deal.id]); });
  try {
    const archived = await timeline(USER.aoki, deal.id);
    assert.equal(archived.status, 404);
    assert.equal(archived.body.error, ERR_NOT_FOUND);
    assert.equal(archived.body.code, 'NOT_FOUND');
    assert.equal((await call(USER.aoki, 'POST', '/deals/' + deal.id + '/timeline/comments', submission(scope, 'archived-1', 'アーカイブ済み'))).status, 404);
    assert.equal((await timeline(USER.east, deal.id)).status, 404);
  } finally {
    await db.write(async (q) => { await q('update rock.deal set archived_at = null where id = $1', [deal.id]); });
  }
  assert.equal((await timeline(USER.aoki, deal.id)).status, 200);
});

test('層①項目権限: management_note イベントは部下に漏れず上長には見え、limit/cursor の境界にも混ざらない', async () => {
  const deal = await createDealFor(USER.aoki, '項目権限テスト商談');
  const scope = (await contextFor(USER.aoki, deal.id)).scope;
  // Add a non-sensitive change after the creation event so the rep still has something to page.
  const before = await getOk(USER.aoki, '/deals/' + deal.id);
  const nextStepPatch = await call(USER.aoki, 'PATCH', '/deals/' + deal.id, { version: before.version, nextStep: '提案書を送付' });
  assert.equal(nextStepPatch.status, 200, JSON.stringify(nextStepPatch.body));
  // The manager writes managementNote together with nextStep: two same-transaction events, management_note has the higher id.
  const secret = '上長専用メモ: 役員承認待ち（部下へ漏らさない）';
  const updated = await call(USER.east, 'PATCH', '/deals/' + deal.id, { version: nextStepPatch.body.version, nextStep: '上長確認へ', managementNote: secret });
  assert.equal(updated.status, 200, JSON.stringify(updated.body));

  const repAll = await timeline(USER.aoki, deal.id, '?limit=100');
  assert.equal(repAll.status, 200);
  assert.equal(JSON.stringify(repAll.body).includes(secret), false, 'rep response must not contain the management_note value');
  assert.equal(JSON.stringify(repAll.body).includes('management_note'), false, 'rep response must not contain a management_note event');
  const repChanges = repAll.body.entries.filter((entry: any) => entry.family === 'change');
  assert.ok(repChanges.some((entry: any) => entry.content.changes[0].fieldId === 'next_step' && entry.content.changes[0].after.value === '上長確認へ'));
  assert.ok(repChanges.some((entry: any) => entry.content.changes[0].fieldId === 'next_step' && entry.content.changes[0].after.value === '提案書を送付'));

  const managerAll = await timeline(USER.east, deal.id, '?limit=100');
  assert.equal(managerAll.status, 200);
  const managerNoteEntry = managerAll.body.entries.find((entry: any) => entry.family === 'change' && entry.content.changes[0].fieldId === 'management_note');
  assert.ok(managerNoteEntry, 'manager must see the management_note event');
  assert.equal(managerNoteEntry.content.changes[0].label, '上長メモ');
  assert.deepEqual(managerNoteEntry.content.changes[0].before, { state: 'absent' });
  assert.deepEqual(managerNoteEntry.content.changes[0].after, { state: 'value', value: secret });
  assert.equal(managerNoteEntry.summary, '上長メモを変更しました');
  assert.equal(JSON.stringify(managerAll.body).includes('management_note'), true);

  // Filtered listing also enforces the field rule per caller.
  const repFiltered = await timeline(USER.aoki, deal.id, '?eventType=record.fieldsChanged&limit=100');
  assert.equal(JSON.stringify(repFiltered.body).includes(secret), false);
  assert.equal(repFiltered.body.entries.some((entry: any) => entry.content.changes[0].fieldId === 'management_note'), false);
  const managerFiltered = await timeline(USER.east, deal.id, '?eventType=record.fieldsChanged&limit=100');
  assert.equal(managerFiltered.body.entries.some((entry: any) => entry.content.changes[0].fieldId === 'management_note'), true);

  // The hidden event is the newest row (same timestamp, highest id). With limit=1 the rep's first page and
  // cursor boundary must be the next visible event, not the hidden row; the manager gets it first.
  const repOne = await timeline(USER.aoki, deal.id, '?limit=1');
  assert.equal(repOne.status, 200);
  assert.equal(repOne.body.entries.length, 1);
  assert.notEqual(repOne.body.entries[0].content.changes?.[0]?.fieldId, 'management_note');
  assert.equal(repOne.body.entries[0].content.changes[0].fieldId, 'next_step');
  assert.equal(repOne.body.entries[0].content.changes[0].after.value, '上長確認へ');
  const boundary = decodeCursor(repOne.body.nextCursor);
  assert.equal(boundary.lastEventId, repOne.body.entries[0].id.replace('evt_', ''));
  assert.notEqual(boundary.lastEventId, managerNoteEntry.id.replace('evt_', ''), 'cursor boundary must not point at the hidden management_note row');

  const managerOne = await timeline(USER.east, deal.id, '?limit=1');
  assert.equal(managerOne.body.entries.length, 1);
  assert.equal(managerOne.body.entries[0].content.changes[0].fieldId, 'management_note');
  assert.equal(JSON.stringify(managerOne.body).includes(secret), true);

  // Also verify the rep cannot be tricked into seeing it by asking for only record.fieldsChanged with limit=1.
  const repFilteredOne = await timeline(USER.aoki, deal.id, '?eventType=record.fieldsChanged&limit=1');
  assert.equal(repFilteredOne.body.entries[0].content.changes[0].fieldId, 'next_step');
  assert.equal(repFilteredOne.body.entries[0].content.changes[0].after.value, '上長確認へ');
});

test('イベント写像: 作成・メモ・電話/面談/メール・項目変更・タスク/見積/資料/カスタムを TimelineKit DTO に投影し、eventType で絞れる', async () => {
  const name = '写像テスト商談';
  const deal = await createDealFor(USER.aoki, name);
  const ctx = await contextFor(USER.aoki, deal.id);
  assert.deepEqual(ctx.scope, { tenantId: TENANT, subject: { type: 'deal', id: deal.id } });
  assert.equal(ctx.viewerKey, USER.aoki);
  assert.deepEqual(ctx.capabilities, { commentAudiences: ['internal'], maxCommentBytes: 6000 });

  for (const item of [
    { kind: 'call', body: '電話本文：予算を確認' },
    { kind: 'meeting', body: '面談本文：課題をヒアリング' },
    { kind: 'email', body: 'メール本文：資料送付' },
    { kind: 'note', body: 'メモ本文：次回提案' },
  ]) {
    const posted = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/notes', item);
    assert.equal(posted.status, 201, JSON.stringify(posted.body));
  }

  const patch = await call(USER.aoki, 'PATCH', '/deals/' + deal.id, {
    version: deal.version, name: '写像テスト商談（改）', stage: 'proposal', amount: 1_500_000, closeDate: '2027-04-15',
    nextStep: '提案書を送付', lostReason: '予算都合',
  });
  assert.equal(patch.status, 200, JSON.stringify(patch.body));

  await insertEvent(deal.id, USER.aoki, 'owner', '', USER.aoki, USER.fujino);
  await insertEvent(deal.id, USER.aoki, 'contact', '', '山田 太郎', '佐藤 健');
  const taskId = await insertEvent(deal.id, USER.aoki, 'task', 'タスク本文：デモ環境準備');
  const quoteId = await insertEvent(deal.id, USER.aoki, 'quote', '見積本文：Q-2026-0001 更新');
  const documentId = await insertEvent(deal.id, USER.aoki, 'document', '資料本文：提案書 v2');
  const hugeOld = JSON.stringify({ long_text: '旧'.repeat(5000), unchanged: '同じ値', removed: '消える値' });
  const hugeNew = JSON.stringify({ long_text: '新'.repeat(5000), unchanged: '同じ値', added: '追加値' });
  await insertEvent(deal.id, USER.aoki, 'custom', '', hugeOld, hugeNew);
  await insertEvent(deal.id, USER.aoki, 'custom', '', '旧カスタム値', '新カスタム値');

  const all = await timeline(USER.aoki, deal.id, '?limit=100');
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.nextCursor, null);
  assert.equal(all.body.scope.tenantId, TENANT);
  assert.equal(all.body.scope.subject.id, deal.id);
  assert.ok(typeof all.body.viewId === 'string' && all.body.viewId.length > 0);
  assert.ok(typeof all.body.accessVersion === 'string' && all.body.accessVersion.length > 0);
  assert.deepEqual(all.body.capabilities, { commentAudiences: ['internal'], maxCommentBytes: 6000 });
  for (const entry of all.body.entries) {
    assert.equal(entry.schemaVersion, 1);
    assert.deepEqual(entry.scope, all.body.scope);
    assert.equal(entry.contentState, 'visible');
    assert.equal(entry.projectionVersion, 1);
    assert.equal(entry.source.name, 'rock-deal-event');
    assert.equal(entry.actor.label, '青木 陽');
    assert.match(entry.recordedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
  const entries = all.body.entries as any[];
  const byKind = (kind: string) => entries.filter((entry) => (entry.family === 'change' ? entry.content.changes[0].fieldId : '') === kind);

  const created = entries.find((entry) => entry.eventType === 'record.created');
  assert.ok(created);
  assert.equal(created.family, 'activity');
  assert.equal(created.summary, '商談を作成しました');
  assert.deepEqual(created.content, { kind: 'activity' });
  assert.equal(created.audience, 'participants');

  const noteEntry = entries.find((entry) => entry.eventType === 'comment.created');
  assert.ok(noteEntry);
  assert.equal(noteEntry.family, 'comment');
  assert.equal(noteEntry.audience, 'internal');
  assert.equal(noteEntry.summary, 'メモを追加しました');
  assert.deepEqual(noteEntry.content, { kind: 'comment', body: { format: 'plain', text: 'メモ本文：次回提案' } });

  for (const [eventType, summary, text] of [
    ['rock.call', '電話を記録しました', '電話本文：予算を確認'],
    ['rock.meeting', '面談を記録しました', '面談本文：課題をヒアリング'],
    ['rock.email', 'メールを記録しました', 'メール本文：資料送付'],
    ['rock.task', 'タスクを完了しました', 'タスク本文：デモ環境準備'],
    ['rock.quote', '見積を更新しました', '見積本文：Q-2026-0001 更新'],
    ['rock.document', '資料を更新しました', '資料本文：提案書 v2'],
  ] as const) {
    const entry = entries.find((candidate) => candidate.eventType === eventType);
    assert.ok(entry, 'missing eventType ' + eventType);
    assert.equal(entry.family, 'activity');
    assert.equal(entry.summary, summary);
    assert.deepEqual(entry.content, { kind: 'activity', body: { format: 'plain', text } });
    assert.equal(entry.audience, 'participants');
  }

  const stage = byKind('stage')[0];
  assert.equal(stage.eventType, 'record.fieldsChanged');
  assert.equal(stage.family, 'change');
  assert.equal(stage.summary, 'ステージを「初回接触」から「提案」に変更しました');
  assert.deepEqual(stage.content.changes[0], { fieldId: 'stage', label: 'ステージ', before: { state: 'value', value: '初回接触' }, after: { state: 'value', value: '提案' } });
  assert.deepEqual(byKind('amount')[0].content.changes[0].before, { state: 'value', value: '100万円' });
  assert.deepEqual(byKind('amount')[0].content.changes[0].after, { state: 'value', value: '150万円' });
  assert.deepEqual(byKind('close_date')[0].content.changes[0].before, { state: 'value', value: '2027/03/31' });
  assert.deepEqual(byKind('close_date')[0].content.changes[0].after, { state: 'value', value: '2027/04/15' });
  assert.deepEqual(byKind('next_step')[0].content.changes[0].before, { state: 'value', value: '初回訪問' });
  assert.deepEqual(byKind('next_step')[0].content.changes[0].after, { state: 'value', value: '提案書を送付' });
  assert.deepEqual(byKind('name')[0].content.changes[0].before, { state: 'value', value: name });
  assert.deepEqual(byKind('name')[0].content.changes[0].after, { state: 'value', value: '写像テスト商談（改）' });
  assert.deepEqual(byKind('lost_reason')[0].content.changes[0].before, { state: 'absent' });
  assert.deepEqual(byKind('lost_reason')[0].content.changes[0].after, { state: 'value', value: '予算都合' });
  assert.deepEqual(byKind('owner')[0].content.changes[0].before, { state: 'value', value: '青木 陽' });
  assert.deepEqual(byKind('owner')[0].content.changes[0].after, { state: 'value', value: '藤野 澪' });
  assert.equal(byKind('contact')[0].content.changes[0].label, '主な担当者');
  assert.deepEqual(byKind('contact')[0].content.changes[0].after, { state: 'value', value: '佐藤 健' });
  assert.equal(byKind('custom')[0].content.changes[0].label, 'カスタム項目');
  assert.deepEqual(byKind('custom')[0].content.changes[0].after, { state: 'value', value: '新カスタム値' });
  // Large custom snapshots are projected to changed keys only, with capped values, so one entry cannot exceed TimelineKit's page budget.
  const hugeCustom = byKind('custom')[1];
  assert.ok(hugeCustom);
  const hugeChange = hugeCustom.content.changes[0];
  assert.equal(hugeChange.before.state, 'value'); assert.equal(hugeChange.after.state, 'value');
  assert.ok(hugeChange.before.value.includes('long_text: ' + '旧'.repeat(200) + '…'));
  assert.ok(hugeChange.after.value.includes('long_text: ' + '新'.repeat(200) + '…'));
  assert.ok(!hugeChange.before.value.includes('旧'.repeat(201)) && !hugeChange.after.value.includes('新'.repeat(201)));
  assert.ok(!hugeChange.before.value.includes('unchanged') && !hugeChange.after.value.includes('unchanged'), 'unchanged keys are omitted');
  assert.ok(hugeChange.before.value.includes('added: （なし）') && hugeChange.before.value.includes('removed: 消える値'));
  assert.ok(hugeChange.after.value.includes('added: 追加値') && hugeChange.after.value.includes('removed: （なし）'));
  assert.ok(Buffer.byteLength(JSON.stringify(hugeCustom), 'utf8') < 4096, 'large custom snapshot stays small');
  assert.ok(entries.some((entry) => entry.id === 'evt_' + taskId));
  assert.ok(entries.some((entry) => entry.id === 'evt_' + quoteId));
  assert.ok(entries.some((entry) => entry.id === 'evt_' + documentId));

  // eventType filters are mapped to the right deal_event kinds server-side.
  const onlyCall = await timeline(USER.aoki, deal.id, '?eventType=rock.call&limit=100');
  assert.deepEqual(onlyCall.body.entries.map((entry: any) => entry.content.body.text), ['電話本文：予算を確認']);
  const callAndEmail = await timeline(USER.aoki, deal.id, '?eventType=rock.call&eventType=rock.email&limit=100');
  assert.deepEqual(callAndEmail.body.entries.map((entry: any) => entry.eventType).sort(), ['rock.call', 'rock.email']);
  const onlyNotes = await timeline(USER.aoki, deal.id, '?eventType=comment.created&limit=100');
  assert.equal(onlyNotes.body.entries.length, 1);
  assert.equal(onlyNotes.body.entries[0].eventType, 'comment.created');
  const onlyCreated = await timeline(USER.aoki, deal.id, '?eventType=record.created&limit=100');
  assert.deepEqual(onlyCreated.body.entries.map((entry: any) => entry.eventType), ['record.created']);
  const onlyChanges = await timeline(USER.aoki, deal.id, '?eventType=record.fieldsChanged&limit=100');
  assert.equal(onlyChanges.body.entries.length, 10);
  assert.ok(onlyChanges.body.entries.every((entry: any) => entry.eventType === 'record.fieldsChanged'));
  const unknownFilter = await timeline(USER.aoki, deal.id, '?eventType=rock.doesNotExist&limit=100');
  assert.equal(unknownFilter.status, 200);
  assert.deepEqual(unknownFilter.body.entries, []);
  assert.equal(unknownFilter.body.nextCursor, null);

  // Page size validation and fixed safe errors.
  for (const badLimit of ['0', '101', 'abc', '-1', '1.5']) {
    const bad = await timeline(USER.aoki, deal.id, '?limit=' + badLimit);
    assert.equal(bad.status, 422, 'limit=' + badLimit);
    assert.equal(bad.body.error, '履歴の条件が正しくありません。');
    assert.equal(bad.body.code, 'VALIDATION_ERROR');
    assert.match(String(bad.body.errorId), /^err_[0-9a-f]{16}$/);
  }
  const tooMany = await timeline(USER.aoki, deal.id, '?' + Array.from({ length: 101 }, () => 'eventType=rock.call').join('&'));
  assert.equal(tooMany.status, 422);
  assert.equal((await timeline(USER.aoki, deal.id, '?limit=100')).body.entries.length, entries.length);
  assert.equal((await timeline(USER.aoki, deal.id, '?eventType=rock.call')).headers.get('cache-control'), 'no-store');
});

test('cursor: 同時刻・同一ミリ秒のイベントを複数ページで重複なく網羅し、改ざん・期限切れ・束縛不一致を拒否する', async () => {
  const deal = await createDealFor(USER.aoki, 'cursor テスト商談');
  const other = await createDealFor(USER.aoki, 'cursor 別商談');
  // Fixed old timestamps (UTC) with microsecond differences inside the same millisecond and exact ties.
  const fixtures: Array<[string, string, string]> = [
    [SAME_TIME_FIXED, 'note', '同時刻A'],
    [SAME_TIME_FIXED, 'call', '同時刻B'],
    [SAME_TIME_FIXED, 'meeting', '同時刻C'],
    ['2026-11-30T03:00:00.123457Z', 'email', '1µs 後'],
    ['2026-11-30T03:00:00.123458Z', 'note', '同じミリ秒の別時刻'],
    ['2026-11-30T03:00:01.000001Z', 'call', '別秒A'],
    ['2026-11-30T03:00:01.000001Z', 'task', '別秒B'],
    ['2026-11-30T03:00:02.000000Z', 'meeting', '別秒C'],
    ['2026-11-30T03:00:02.000000Z', 'note', '別秒D'],
  ];
  for (const [createdAt, kind, body] of fixtures) await insertEvent(deal.id, USER.aoki, kind, body, null, null, createdAt);

  const expected = await expectedOrder(deal.id);
  assert.equal(expected.length, fixtures.length + 1, 'created event plus fixtures');
  // Confirm ties really exist in the fixture: three events share SAME_TIME_FIXED.
  const expectedStamp = await db.read(async (q) => (await q("select count(*)::int as n from rock.deal_event where deal_id = $1 and created_at = $2::timestamptz", [deal.id, SAME_TIME_FIXED])).rows[0].n);
  assert.equal(expectedStamp, 3);

  // Walk the unfiltered feed with limit=2 and collect ids; all pages belong to the same view series.
  const collected: string[] = [];
  const viewIds = new Set<string>();
  const accessVersions = new Set<string>();
  let cursor: string | null = null;
  let pageCount = 0;
  let firstCursorPayload: any = null;
  let firstPage: any = null;
  let firstNextCursor: string | null = null;
  do {
    const query = '?limit=2' + (cursor === null ? '' : '&cursor=' + encodeURIComponent(cursor));
    const page = await timeline(USER.aoki, deal.id, query);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    pageCount += 1;
    assert.ok(page.body.entries.length <= 2);
    viewIds.add(page.body.viewId);
    accessVersions.add(page.body.accessVersion);
    for (const entry of page.body.entries) collected.push(entry.id);
    if (pageCount === 1) {
      firstPage = page.body;
      firstNextCursor = page.body.nextCursor;
      firstCursorPayload = decodeCursor(page.body.nextCursor);
      assert.equal(firstCursorPayload.lastEventId, page.body.entries.at(-1).id.replace('evt_', ''));
      assert.equal(firstCursorPayload.dealId, deal.id);
      assert.equal(firstCursorPayload.tenantId, TENANT);
      assert.equal(firstCursorPayload.viewerId, USER.aoki);
      assert.deepEqual(firstCursorPayload.eventTypes, []);
      assert.equal(firstCursorPayload.viewId, page.body.viewId);
      assert.equal(firstCursorPayload.accessVersion, page.body.accessVersion);
      assert.ok(firstCursorPayload.expiresAt > Math.floor(Date.now() / 1000));
      const expectedLast = expected.find((row) => row.id === Number(firstCursorPayload.lastEventId))!;
      assert.equal(firstCursorPayload.lastCreatedAt, expectedLast.cursorAt);
      assert.match(firstCursorPayload.lastCreatedAt, /\.\d{6}Z$/);
    }
    cursor = page.body.nextCursor;
    assert.ok(pageCount < 20, 'pagination loop');
  } while (cursor !== null);
  assert.ok(pageCount >= 5);
  assert.equal(viewIds.size, 1);
  assert.equal(accessVersions.size, 1);
  assert.deepEqual(collected, expected.map((row) => 'evt_' + row.id));
  assert.equal(new Set(collected).size, collected.length, 'no duplicate entries across pages');
  assert.equal(collected.length, expected.length, 'no missing entries across pages');
  // The first cursor carried the first page's last returned row (limit=2), not a pre-read row.
  assert.equal(firstCursorPayload.lastEventId, expected[1]!.id.toString());
  assert.equal(firstNextCursor, firstCursorPayload ? firstNextCursor : null);

  // A fresh refresh starts a new viewId; same filter pages keep it.
  const refreshed = await timeline(USER.aoki, deal.id, '?limit=2');
  assert.notEqual(refreshed.body.viewId, firstPage.viewId);
  assert.equal(refreshed.body.accessVersion, firstPage.accessVersion);

  // Filtered pagination (multi eventType) has its own order and cursor binding.
  const filteredExpected = await expectedOrder(deal.id, ['call', 'meeting']);
  const filteredCollected: string[] = [];
  let filteredCursor: string | null = null;
  let filteredFirstCursor: string | null = null;
  do {
    const query = '?limit=1&eventType=rock.call&eventType=rock.meeting' + (filteredCursor === null ? '' : '&cursor=' + encodeURIComponent(filteredCursor));
    const page = await timeline(USER.aoki, deal.id, query);
    assert.equal(page.status, 200, JSON.stringify(page.body));
    for (const entry of page.body.entries) {
      assert.ok(['rock.call', 'rock.meeting'].includes(entry.eventType));
      filteredCollected.push(entry.id);
    }
    filteredCursor = page.body.nextCursor;
    if (filteredFirstCursor === null && filteredCursor !== null) filteredFirstCursor = filteredCursor;
  } while (filteredCursor !== null);
  assert.deepEqual(filteredCollected, filteredExpected.map((row) => 'evt_' + row.id));
  const filteredPayload = decodeCursor(filteredFirstCursor!);
  assert.deepEqual(filteredPayload.eventTypes, ['rock.call', 'rock.meeting']);

  // The signed keyset cursor is stateless: while it is unexpired and bound to the same request it may be reused.
  const reused = await timeline(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent(firstNextCursor!));
  assert.equal(reused.status, 200, JSON.stringify(reused.body));
  assert.deepEqual(reused.body.entries.map((entry: any) => entry.id), expected.slice(2, 4).map((row) => 'evt_' + row.id));
});

test('cursor 拒否: 改ざん・期限切れ・閲覧者/商談/フィルタ不一致・不正形式を 410 固定メッセージで拒否する', async () => {
  const deal = await createDealFor(USER.aoki, 'cursor 拒否テスト商談');
  const other = await createDealFor(USER.aoki, 'cursor 拒否別商談');
  for (let i = 0; i < 4; i++) await insertEvent(deal.id, USER.aoki, i % 2 === 0 ? 'note' : 'call', '拒否テスト' + i, null, null, '2026-11-30T04:00:0' + i + '.000000Z');
  const page = await timeline(USER.aoki, deal.id, '?limit=2');
  assert.equal(page.status, 200);
  const validCursor = page.body.nextCursor as string;
  assert.ok(validCursor);
  const payload = decodeCursor(validCursor);

  // Control: the same payload re-signed with the server secret is accepted (proves the test's HMAC encoding matches).
  const resigned = await timeline(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent(signTestCursor(payload)));
  assert.equal(resigned.status, 200, JSON.stringify(resigned.body));

  const refused = async (user: string, dealId: string, query: string) => {
    const response = await timeline(user, dealId, query);
    assert.equal(response.status, 410, query + ' -> ' + JSON.stringify(response.body));
    assert.equal(response.body.error, ERR_CURSOR);
    assert.equal(response.body.code, 'CURSOR_INVALID');
    assert.match(String(response.body.errorId), /^err_[0-9a-f]{16}$/);
  };
  // Tampered payload with the original signature.
  const tamperedPayload = { ...payload, lastEventId: String(Number(payload.lastEventId) - 1) };
  const tamperedBody = Buffer.from(JSON.stringify(tamperedPayload), 'utf8').toString('base64url');
  const tampered = 'v1.' + tamperedBody + '.' + validCursor.split('.')[2];
  await refused(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent(tampered));
  // Tampered signature.
  const sig = validCursor.split('.')[2]!;
  // Flip an actual signature bit instead of only the unused trailing base64 bits (which can decode to the same bytes).
  const sigBytes = Buffer.from(sig, 'base64url'); sigBytes[0] ^= 0x01;
  const badSig = sigBytes.toString('base64url');
  await refused(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent('v1.' + validCursor.split('.')[1] + '.' + badSig));
  // Malformed / empty / long tokens.
  await refused(USER.aoki, deal.id, '?limit=2&cursor=');
  await refused(USER.aoki, deal.id, '?cursor=not-a-token');
  await refused(USER.aoki, deal.id, '?cursor=' + 'a'.repeat(9000));

  // Expired token (signed with the same secret but expiresAt in the past).
  await refused(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent(signTestCursor({ ...payload, expiresAt: Math.floor(Date.now() / 1000) - 5 })));

  // Bound to tenant, viewer, deal scope, filter and accessVersion.
  await refused(USER.east, deal.id, '?limit=2&cursor=' + encodeURIComponent(validCursor)); // viewer mismatch (east can read the deal)
  await refused(USER.aoki, other.id, '?limit=2&cursor=' + encodeURIComponent(validCursor)); // scope mismatch
  await refused(USER.aoki, deal.id, '?limit=2&eventType=rock.call&cursor=' + encodeURIComponent(validCursor)); // filter mismatch
  await refused(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent(signTestCursor({ ...payload, tenantId: '00000000-0000-4000-8000-999999999999' })));
  await refused(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent(signTestCursor({ ...payload, dealId: other.id })));
  await refused(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent(signTestCursor({ ...payload, accessVersion: 'av1_tampered' })));
  await refused(USER.aoki, deal.id, '?limit=2&cursor=' + encodeURIComponent(signTestCursor({ ...payload, extra: true })));
});

test('投稿: ctx.userId の note として保存し touched_at を更新、audit/outbox、先頭表示、冪等・競合・actor 拒否', async () => {
  const deal = await createDealFor(USER.aoki, '投稿テスト商談');
  const ctx = await contextFor(USER.aoki, deal.id);
  const scope = ctx.scope;
  // Make the deal stale enough to observe the stall reset without sleeping.
  await db.write(async (q) => { await q("update rock.deal set touched_at = now() - interval '20 days' where id = $1", [deal.id]); });
  const beforeRow = (await db.read(async (q) => (await q('select touched_at, version, (select count(*)::int from rock.deal_event e where e.deal_id = d.id) as event_count from rock.deal d where d.id = $1', [deal.id])).rows[0])) as any;

  const rawText = '  先方に提案書を送付。\r\n次回の打ち合わせは来週火曜。  ';
  const normalized = '  先方に提案書を送付。\n次回の打ち合わせは来週火曜。  ';
  const created = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/timeline/comments', submission(scope, 'sub-post-1', rawText));
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.status, 'committed');
  assert.equal(created.body.receipt.submissionId, 'sub-post-1');
  assert.deepEqual(created.body.receipt.scope, scope);
  assert.match(created.body.receipt.entryId, /^evt_\d+$/);
  assert.match(created.body.receipt.committedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(created.body.receipt.projection, 'ready');
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const entryId = created.body.receipt.entryId as string;
  const eventId = Number(entryId.replace('evt_', ''));

  const afterRow = (await db.read(async (q) => (await q(`select d.touched_at, d.version,
      (select count(*)::int from rock.deal_event e where e.deal_id = d.id) as event_count,
      (select kind from rock.deal_event e where e.id = $2) as kind,
      (select actor_id from rock.deal_event e where e.id = $2) as actor_id,
      (select body from rock.deal_event e where e.id = $2) as body
    from rock.deal d where d.id = $1`, [deal.id, eventId])).rows[0])) as any;
  assert.ok(new Date(afterRow.touched_at).getTime() > new Date(beforeRow.touched_at).getTime(), 'touched_at must advance');
  assert.equal(afterRow.version, beforeRow.version, 'a note never bumps deal.version');
  assert.equal(afterRow.event_count, beforeRow.event_count + 1);
  assert.equal(afterRow.kind, 'note');
  assert.equal(afterRow.actor_id, USER.aoki);
  assert.equal(afterRow.body, normalized, 'CRLF normalized to LF, surrounding spaces preserved (no trim)');

  // Audit and outbox are written in the same commit, without echoing the note body.
  const audit = await db.read(async (q) => (await q("select action, object_type, object_id, actor_id, outcome, detail from rock.audit_event where object_type = 'deal' and object_id = $1 and action = 'activity.logged' and outcome = 'success' and detail->>'submissionId' = $2", [deal.id, 'sub-post-1'])).rows);
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actor_id, USER.aoki);
  assert.equal(audit[0].detail.kind, 'note');
  assert.equal(audit[0].detail.entryId, entryId);
  assert.equal(audit[0].detail.submissionId, 'sub-post-1');
  assert.match(audit[0].detail.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(audit[0].detail).includes('提案書を送付'), false, 'audit detail must not contain the body');
  const outbox = await db.read(async (q) => (await q("select event_type, aggregate_type, aggregate_id, payload from rock.outbox_event where aggregate_type = 'deal' and aggregate_id = $1 and event_type = 'activity.logged' order by id desc limit 1", [deal.id])).rows);
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].payload.kind, 'note');
  assert.equal(outbox[0].payload.entryId, entryId);
  assert.equal(JSON.stringify(outbox[0].payload).includes('提案書を送付'), false, 'outbox payload must not contain the body');

  // The refreshed feed lists the new memo first with the authenticated author and normalized text.
  const listed = await timeline(USER.aoki, deal.id, '?limit=1');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.entries.length, 1);
  const first = listed.body.entries[0];
  assert.equal(first.id, entryId);
  assert.equal(first.family, 'comment');
  assert.equal(first.eventType, 'comment.created');
  assert.equal(first.actor.label, '青木 陽');
  assert.equal(first.audience, 'internal');
  assert.equal(first.content.body.text, normalized);
  assert.equal(first.recordedAt, created.body.receipt.committedAt);

  // Idempotent replay: same ID + same payload returns the exact same receipt and creates nothing new.
  const countsBeforeReplay = (await db.read(async (q) => (await q("select (select count(*)::int from rock.deal_event where deal_id = $1::uuid) as events, (select count(*)::int from rock.audit_event where object_type = 'deal' and object_id = $1::text) as audits, (select count(*)::int from rock.outbox_event where aggregate_id = $1::text) as outbox, (select touched_at from rock.deal where id = $1::uuid) as touched_at", [deal.id])).rows[0])) as any;
  const replay = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/timeline/comments', submission(scope, 'sub-post-1', rawText));
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, created.body);
  const countsAfterReplay = (await db.read(async (q) => (await q("select (select count(*)::int from rock.deal_event where deal_id = $1::uuid) as events, (select count(*)::int from rock.audit_event where object_type = 'deal' and object_id = $1::text) as audits, (select count(*)::int from rock.outbox_event where aggregate_id = $1::text) as outbox, (select touched_at from rock.deal where id = $1::uuid) as touched_at", [deal.id])).rows[0])) as any;
  assert.deepEqual(countsAfterReplay, countsBeforeReplay);

  // Same ID with different content is an idempotency conflict, not a second event.
  const conflict = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/timeline/comments', submission(scope, 'sub-post-1', '別の本文'));
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, '同じ投稿 ID で異なる内容は送信できません。');
  assert.equal(conflict.body.code, 'CONFLICT');
  assert.match(String(conflict.body.errorId), /^err_[0-9a-f]{16}$/);
  const afterConflict = (await db.read(async (q) => (await q('select count(*)::int as n from rock.deal_event where deal_id = $1', [deal.id])).rows[0].n)) as number;
  assert.equal(afterConflict, countsAfterReplay.events);

  // Status lookup returns the stored receipt for the same authenticated actor, unknown otherwise, 404 for outsiders.
  const lookup = await call(USER.aoki, 'GET', '/deals/' + deal.id + '/timeline/submissions/sub-post-1');
  assert.equal(lookup.status, 200);
  assert.deepEqual(lookup.body, created.body);
  const unknown = await call(USER.aoki, 'GET', '/deals/' + deal.id + '/timeline/submissions/never-submitted');
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body, { status: 'unknown' });
  const otherActor = await call(USER.east, 'GET', '/deals/' + deal.id + '/timeline/submissions/sub-post-1');
  assert.equal(otherActor.status, 200);
  assert.deepEqual(otherActor.body, { status: 'unknown' });
  assert.equal((await call(USER.fujino, 'GET', '/deals/' + deal.id + '/timeline/submissions/sub-post-1')).status, 404);

  // Closed DTO: actor/extra keys, missing keys, wrong shape/scope/audience are rejected with fixed 422s and no event.
  const eventCountBeforeInvalid = (await db.read(async (q) => (await q('select count(*)::int as n from rock.deal_event where deal_id = $1', [deal.id])).rows[0].n)) as number;
  const invalidBodies: Array<[string, unknown, string]> = [
    ['actor field', submission(scope, 'sub-actor', '本文', { actor: { userId: USER.east } }), ERR_BODY],
    ['actorId field', submission(scope, 'sub-actorid', '本文', { actorId: USER.east }), ERR_BODY],
    ['missing body', { scope, submissionId: 'sub-missing', audience: 'internal' }, ERR_BODY],
    ['wrong audience', { scope, submissionId: 'sub-aud', audience: 'participants', body: { format: 'plain', text: '本文' } }, ERR_BODY],
    ['structured body', { scope, submissionId: 'sub-structured', audience: 'internal', body: { format: 'structured', text: '本文' } }, ERR_BODY],
    ['wrong tenant scope', submission({ tenantId: '00000000-0000-4000-8000-999999999999', subject: { type: 'deal', id: deal.id } }, 'sub-tenant', '本文'), ERR_SCOPE],
    ['wrong deal scope', submission({ tenantId: TENANT, subject: { type: 'deal', id: '00000000-0000-4000-8000-999999999999' } }, 'sub-deal', '本文'), ERR_SCOPE],
    ['wrong subject type', submission({ tenantId: TENANT, subject: { type: 'account', id: deal.id } }, 'sub-type', '本文'), ERR_SCOPE],
    ['control char submissionId', submission(scope, 'bad\nid', '本文'), ERR_BODY],
  ];
  for (const [label, body, message] of invalidBodies) {
    const response = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/timeline/comments', body);
    assert.equal(response.status, 422, label + ' -> ' + JSON.stringify(response.body));
    assert.equal(response.body.error, message, label);
    assert.equal(response.body.code, 'VALIDATION_ERROR', label);
    assert.match(String(response.body.errorId), /^err_[0-9a-f]{16}$/, label);
  }
  const malformed = await app.request('/api/deals/' + deal.id + '/timeline/comments', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki }, body: '{not json' });
  assert.equal(malformed.status, 422);
  const malformedBody = await malformed.json() as Record<string, any>;
  assert.equal(malformedBody.error, ERR_BODY);
  assert.equal(malformedBody.code, 'VALIDATION_ERROR');
  assert.match(String(malformedBody.errorId), /^err_[0-9a-f]{16}$/);

  // Valid shape but host-domain rejected: HTTP 200 SubmissionStatus rejected, no event, no audit.
  const blank = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/timeline/comments', submission(scope, 'sub-blank', '  \r\n  '));
  assert.equal(blank.status, 200);
  assert.deepEqual(blank.body, { status: 'rejected', code: 'INVALID_BODY', message: '本文を入力してください。' });
  const tooLong = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/timeline/comments', submission(scope, 'sub-long', 'あ'.repeat(2001))); // 6003 UTF-8 bytes > 6000
  assert.equal(tooLong.status, 200);
  assert.deepEqual(tooLong.body, { status: 'rejected', code: 'INVALID_BODY', message: '本文が長すぎます。' });
  const boundary = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/timeline/comments', submission(scope, 'sub-limit', 'a'.repeat(6000)));
  assert.equal(boundary.status, 200, JSON.stringify(boundary.body));
  assert.equal(boundary.body.status, 'committed');
  const eventCountAfterInvalid = (await db.read(async (q) => (await q('select count(*)::int as n from rock.deal_event where deal_id = $1', [deal.id])).rows[0].n)) as number;
  assert.equal(eventCountAfterInvalid, eventCountBeforeInvalid + 1, 'only the 6000-byte boundary submission was added');
  const rejectedAudit = await db.read(async (q) => (await q("select count(*)::int as n from rock.audit_event where object_type = 'deal' and object_id = $1 and detail->>'submissionId' in ('sub-actor', 'sub-blank', 'sub-long')", [deal.id])).rows[0].n);
  assert.equal(rejectedAudit, 0);
});
