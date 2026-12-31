import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { legacyMinutesAssistantEnabled } from '../src/features.ts';

const DB = 'rock_mvp_test_assistant';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { process.env.ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED = 'true'; await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { delete process.env.ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED; await db.close(); });
async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + JSON.stringify(r.body)); return r.body; };
const rows = async (sql: string, params: unknown[] = []) => (await db.read((q) => q(sql, params))).rows;
const one = async (sql: string, params: unknown[] = []) => (await rows(sql, params))[0];

test('minutes assistant suggests rules-based updates without writing; explicit apply validates version, scope, and writes via audit/events', async () => {
  assert.equal((await call(null, 'POST', '/deals/not-a-uuid/assistant/suggestions', { text: 'x' })).status, 401);
  const accounts = await get(USER.aoki, '/accounts');
  const today = (await one("select (current_date + 30)::text as d")).d;
  const suggestedCloseDate = (await one("select (current_date + 75)::text as d")).d;
  const created = await call(USER.aoki, 'POST', '/deals', { name: '議事録アシスタント検証', accountId: accounts[0].id, amount: 1_000_000, closeDate: today, stage: 'discovery', nextStep: '初回ヒアリング' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const deal = created.body;
  const path = '/deals/' + deal.id + '/assistant/';
  const minutesA = `ヒアリングの結果、提案書を提出することになった。予算は1,500万円。\n次回: 見積書を送付する\n次の一手期限: 2027年2月5日\nクローズ予定日: ${suggestedCloseDate.replaceAll('-', '/')}`;

  const suggested = await call(USER.aoki, 'POST', path + 'suggestions', { text: minutesA });
  assert.equal(suggested.status, 200, JSON.stringify(suggested.body));
  assert.equal(suggested.body.source, 'rules-v1'); assert.equal(suggested.body.version, deal.version);
  const map = Object.fromEntries(suggested.body.suggestions.map((s: any) => [s.field, s.suggested]));
  assert.equal(map.stage, 'proposal'); assert.equal(map.amount, 15_000_000); assert.equal(map.nextStep, '見積書を送付する'); assert.equal(map.nextStepDueDate, '2027-02-05'); assert.equal(map.closeDate, suggestedCloseDate);
  assert.ok(suggested.body.suggestions.every((s: any) => !/management_note/.test(s.field)));
  assert.ok(suggested.body.notice.includes('外部のAIサービスへ議事録は送信していません'));
  // Suggestions are read-only for the deal; only an audit record of suggested field names is written.
  const unchanged = await get(USER.aoki, '/deals/' + deal.id);
  assert.deepEqual([unchanged.version, unchanged.stage, unchanged.amount, unchanged.next_step, unchanged.close_date, unchanged.next_step_due_date], [deal.version, 'discovery', 1_000_000, '初回ヒアリング', today, null]);
  const audit = await one("select detail from rock.audit_event where action='deal.assistant_suggested' order by id desc limit 1");
  assert.equal(audit.detail.source, 'rules-v1'); assert.ok(audit.detail.fields.includes('stage')); assert.equal(JSON.stringify(audit.detail).includes('1,500万円'), false, 'minutes text is not stored in audit');
  assert.equal((await one("select count(*)::int as n from rock.outbox_event where aggregate_id=$1 and event_type='deal.updated'", [deal.id])).n, 0, 'suggestion writes no outbox event');

  // Applying with a fingerprint from a different proposal/text is refused.
  const tampered = await call(USER.aoki, 'POST', path + 'apply', { version: deal.version, text: minutesA + ' 受注しました', accept: ['stage'], fingerprint: suggested.body.fingerprint });
  assert.equal(tampered.status, 409);
  // Stale version is rejected without applying anything.
  const stale = await call(USER.aoki, 'POST', path + 'apply', { version: deal.version + 1, text: minutesA, accept: ['stage'], fingerprint: suggested.body.fingerprint });
  assert.equal(stale.status, 409);
  assert.equal((await get(USER.aoki, '/deals/' + deal.id)).stage, 'discovery');
  // Unknown / non-suggested accepted fields are rejected before any update.
  for (const accept of [[], ['notAField'], ['lostReason'], ['management_note']]) {
    assert.equal((await call(USER.aoki, 'POST', path + 'apply', { version: deal.version, text: minutesA, accept, fingerprint: suggested.body.fingerprint })).status, 422, JSON.stringify(accept));
  }
  // Apply chosen subset only.
  const applied = await call(USER.aoki, 'POST', path + 'apply', { version: deal.version, text: minutesA, accept: ['stage', 'amount', 'nextStep', 'nextStepDueDate'], fingerprint: suggested.body.fingerprint });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(applied.body.applied.sort(), ['amount', 'nextStep', 'nextStepDueDate', 'stage']);
  const after = applied.body.deal;
  assert.deepEqual([after.stage, after.amount, after.next_step, after.next_step_due_date, after.close_date], ['proposal', 15_000_000, '見積書を送付する', '2027-02-05', today], 'unaccepted closeDate remains unchanged');
  assert.ok(after.events.some((e: any) => e.kind === 'stage' && e.old_value === 'discovery' && e.new_value === 'proposal'));
  assert.ok(after.events.some((e: any) => e.kind === 'amount' && e.new_value === '15000000'));
  assert.ok(after.events.some((e: any) => e.kind === 'next_step' && e.new_value === '2027-02-05'));
  assert.ok((await one("select count(*)::int as n from rock.audit_event where action='deal.update' and object_id=$1", [deal.id])).n >= 1);
  // Applying again with the old version is a conflict.
  assert.equal((await call(USER.aoki, 'POST', path + 'apply', { version: deal.version, text: minutesA, accept: ['stage'], fingerprint: suggested.body.fingerprint })).status, 409);
  // Another user cannot even suggest on this deal; a manager can suggest on a rep deal.
  const west = await one('select id from rock.deal where owner_id=$1 and archived_at is null limit 1', [USER.koyanagi]);
  assert.equal((await call(USER.aoki, 'POST', '/deals/' + west.id + '/assistant/suggestions', { text: '受注' })).status, 404);
  assert.equal((await call(USER.east, 'POST', path + 'suggestions', { text: '受注しました' })).status, 200);
});

test('minutes assistant handles lost (requires lost reason) and won signals; validates body and limits', async () => {
  const accounts = await get(USER.aoki, '/accounts');
  const today = (await one("select (current_date + 20)::text as d")).d;
  const created = await call(USER.aoki, 'POST', '/deals', { name: '議事録アシスタント検証2', accountId: accounts[0].id, amount: 500_000, closeDate: today, stage: 'negotiation', nextStep: '条件回答待ち' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const deal = created.body; const path = '/deals/' + deal.id + '/assistant/';
  const lostText = '残念ながら今回は見送りとなりました。\n失注理由: 予算が確保できなかった';
  const lostSug = await call(USER.aoki, 'POST', path + 'suggestions', { text: lostText });
  assert.equal(lostSug.status, 200, JSON.stringify(lostSug.body));
  const lostMap = Object.fromEntries(lostSug.body.suggestions.map((s: any) => [s.field, s.suggested]));
  assert.equal(lostMap.stage, 'lost'); assert.equal(lostMap.lostReason, '予算が確保できなかった');
  // Applying stage=lost alone fails validation and leaves the deal untouched.
  const noReason = await call(USER.aoki, 'POST', path + 'apply', { version: dealtVersion(deal), text: lostText, accept: ['stage'], fingerprint: lostSug.body.fingerprint });
  assert.equal(noReason.status, 422); assert.ok(noReason.body.error.includes('失注理由'));
  assert.equal((await get(USER.aoki, '/deals/' + deal.id)).stage, 'negotiation');
  // Applying both stage and lostReason succeeds.
  const lost = await call(USER.aoki, 'POST', path + 'apply', { version: dealtVersion(deal), text: lostText, accept: ['stage', 'lostReason'], fingerprint: lostSug.body.fingerprint });
  assert.equal(lost.status, 200, JSON.stringify(lost.body));
  assert.deepEqual([lost.body.deal.stage, lost.body.deal.lost_reason], ['lost', '予算が確保できなかった']);

  // Won signal in a fresh deal.
  const created2 = await call(USER.aoki, 'POST', '/deals', { name: '議事録アシスタント検証3', accountId: accounts[0].id, amount: 100_000, closeDate: today, stage: 'negotiation' });
  assert.equal(created2.status, 201);
  const wonText = '条件面で合意し、契約締結となりました。受注金額は2,000,000円。';
  const wonSug = await call(USER.aoki, 'POST', '/deals/' + created2.body.id + '/assistant/suggestions', { text: wonText });
  assert.equal(wonSug.status, 200, JSON.stringify(wonSug.body));
  const won = await call(USER.aoki, 'POST', '/deals/' + created2.body.id + '/assistant/apply', { version: created2.body.version, text: wonText, accept: ['stage', 'amount'], fingerprint: wonSug.body.fingerprint });
  assert.equal(won.status, 200, JSON.stringify(won.body));
  assert.deepEqual([won.body.deal.stage, won.body.deal.amount], ['won', 2_000_000]);

  // Forecast wording does not close a deal as won.
  const forecastCloseDate = (await one("select (current_date + 40)::text as d")).d;
  const forecastText = `受注予定です。完了予定日は${forecastCloseDate.replaceAll('-', '/')}です。`;
  const fsug = await call(USER.aoki, 'POST', path + 'suggestions', { text: forecastText });
  assert.equal(fsug.status, 200);
  const fmap = Object.fromEntries(fsug.body.suggestions.map((s: any) => [s.field, s.suggested]));
  assert.equal(fmap.closeDate, forecastCloseDate); assert.equal(fmap.stage, undefined);

  // Validation of request shape and size.
  for (const [p, body] of [
    ['suggestions', { text: '' }], ['suggestions', { text: 'x'.repeat(5001) }], ['suggestions', { text: 123 }], ['suggestions', { text: '受注', extra: 1 }],
    ['apply', { version: deal.version, text: '受注', accept: [] }], ['apply', { version: '1', text: '受注', accept: ['stage'] }], ['apply', { version: 1, text: 'x', accept: ['stage'], extra: 1 }],
  ] as const) {
    assert.equal((await call(USER.aoki, 'POST', '/deals/' + created2.body.id + '/assistant/' + p, body)).status, 422, p + ' ' + JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await call(USER.aoki, 'POST', '/deals/not-a-uuid/assistant/suggestions', { text: '受注' })).status, 404);
});

test('D6/WP1: legacy minutes assistant is default-off, returns fixed-code 410 before parsing, audits without body, and stays independent of proposal flags', async () => {
  const prev = process.env.ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED;
  const prevProposal = process.env.ROCK_P0_3_PROPOSALS_ENABLED;
  try {
    delete process.env.ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED;
    for (const [env, expected] of [[{}, false], [{ ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: '1' }, false], [{ ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'TRUE' }, false], [{ ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true ' }, false], [{ ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'false' }, false], [{ ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED: 'true' }, true]] as const) {
      assert.equal(legacyMinutesAssistantEnabled(env as Record<string, string>), expected, JSON.stringify(env));
    }
    // New saved-proposal flags/control are independent and must not re-enable the legacy path.
    process.env.ROCK_P0_3_PROPOSALS_ENABLED = 'true';
    assert.equal((await call(null, 'GET', '/assistant/status')).status, 401);
    assert.deepEqual(await get(USER.aoki, '/assistant/status'), { enabled: false });
    const deals = await get(USER.aoki, '/deals');
    const deal = deals[0]; assert.ok(deal?.id);
    const marker = 'SECRET-BODY-MARKER-DO-NOT-AUDIT';
    const blockedBefore = (await one("select count(*)::int as n from rock.audit_event where action='deal.assistant_blocked'")).n;
    const suggestedAuditsBefore = (await one("select count(*)::int as n from rock.audit_event where action='deal.assistant_suggested'")).n;

    const suggestions = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/assistant/suggestions', { text: marker });
    assert.equal(suggestions.status, 410);
    assert.equal(suggestions.body.error, '旧議事録アシスタントは停止しています。');
    assert.equal(suggestions.body.code, 'LEGACY_ASSISTANT_DISABLED');
    assert.match(String(suggestions.body.errorId), /^err_[0-9a-f]{16}$/);
    const apply = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/assistant/apply', { version: 999, text: marker, accept: ['stage'], fingerprint: 'a'.repeat(64) });
    assert.equal(apply.status, 410);
    assert.equal(apply.body.error, '旧議事録アシスタントは停止しています。');
    assert.equal(apply.body.code, 'LEGACY_ASSISTANT_DISABLED');
    assert.match(String(apply.body.errorId), /^err_[0-9a-f]{16}$/);
    // Stop is checked before id validation, body parsing or body-size/extra-key validation.
    const badId = await call(USER.aoki, 'POST', '/deals/not-a-uuid/assistant/suggestions', { text: marker, extra: 1 });
    assert.equal(badId.status, 410); assert.equal(badId.body.code, 'LEGACY_ASSISTANT_DISABLED');
    const missingBody = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/assistant/apply');
    assert.equal(missingBody.status, 410); assert.equal(missingBody.body.code, 'LEGACY_ASSISTANT_DISABLED');
    const malformed = await app.request('/api/deals/' + deal.id + '/assistant/suggestions', { method: 'POST', headers: { 'content-type': 'application/json', 'x-rock-user': USER.aoki }, body: '{not-json ' + marker });
    assert.equal(malformed.status, 410); assert.equal((await malformed.json() as { code?: string }).code, 'LEGACY_ASSISTANT_DISABLED');

    const blocked = await rows("select actor_id, outcome, object_type, object_id, detail from rock.audit_event where action='deal.assistant_blocked' order by id");
    assert.equal(blocked.length, blockedBefore + 5);
    const recent = blocked.slice(-5);
    for (const a of recent) {
      assert.equal(a.actor_id, USER.aoki); assert.equal(a.outcome, 'denied'); assert.equal(a.object_type, 'deal');
      assert.deepEqual(a.detail, { reason: 'LEGACY_ASSISTANT_DISABLED' });
      assert.equal(JSON.stringify(a).includes(marker), false, 'audit detail must not contain pasted body');
      assert.equal(JSON.stringify(a).includes('fingerprint'), false);
    }
    assert.ok(recent.some((a: any) => a.object_id === ''), 'invalid uuid is not retained as an audit object id');
    assert.equal((await one("select count(*)::int as n from rock.audit_event where action='deal.assistant_suggested'")).n, suggestedAuditsBefore, 'stopped legacy suggestions write no success audit');
    const unchanged = await one('select version, next_step from rock.deal where id=$1', [deal.id]);
    assert.equal(unchanged.version, deal.version); assert.equal(unchanged.next_step, deal.next_step);

    // W1: the global 1 MiB body limit runs before the route but now returns a fixed 413 code instead of a generic 500. It also writes no audit.
    const oversized = await call(USER.aoki, 'POST', '/deals/' + deal.id + '/assistant/suggestions', { text: 'x'.repeat(1024 * 1024) });
    assert.equal(oversized.status, 413, JSON.stringify(oversized.body));
    assert.equal(oversized.body.error, '送信データが大きすぎます。');
    assert.equal(oversized.body.code, 'PAYLOAD_TOO_LARGE');
    assert.match(String(oversized.body.errorId), /^err_[0-9a-f]{16}$/);
    assert.equal((await rows("select id from rock.audit_event where action='deal.assistant_blocked'")).length, blockedBefore + 5, 'oversized request is rejected before the legacy handler and writes no denial audit');

    // The isolated legacy tests (and a deliberately enabled old environment) still get the old behavior only with exact 'true'.
    process.env.ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED = 'true';
    assert.deepEqual(await get(USER.aoki, '/assistant/status'), { enabled: true });
    assert.equal((await call(USER.aoki, 'POST', '/deals/not-a-uuid/assistant/suggestions', { text: 'x' })).status, 404);
  } finally {
    if (prev === undefined) delete process.env.ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED; else process.env.ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED = prev;
    if (prevProposal === undefined) delete process.env.ROCK_P0_3_PROPOSALS_ENABLED; else process.env.ROCK_P0_3_PROPOSALS_ENABLED = prevProposal;
  }
});

function dealtVersion(deal: any) { return deal.version; }
