import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { p02PriorityRulesEnabled } from '../src/features.ts';
import { PRIORITY_RULES, priorityReasonsFor, rankPriorityDeals, scorePriorityDeal, type PriorityRuleDeal } from '../src/priority-rules.ts';

const base = (over: Partial<PriorityRuleDeal> = {}): PriorityRuleDeal => ({
  id: '00000000-0000-4000-8000-000000000001', name: '合成商談', account_name: '合成商会', owner_id: USER.aoki, owner_name: '青木 陽', stage: 'proposal',
  amount: 1000000, close_date: '2099-01-01', next_step: '次回連絡', next_step_due_date: '2099-01-01', quiet_days: 1, is_stalled: false, is_overdue: false, is_next_step_overdue: false, ...over,
});

test('P0-2 priority rules: fixed points, reasons and transparent ranking', () => {
  assert.deepEqual(priorityReasonsFor(base()).map((r) => r.code), []);
  assert.equal(scorePriorityDeal(base()).score, 0);
  const stalled = scorePriorityDeal(base({ is_stalled: true, is_next_step_overdue: true, is_overdue: true, next_step: '' }));
  assert.deepEqual(stalled.reasons.map((r) => [r.code, r.points]), [['stalled', 50], ['next_step_overdue', 25], ['close_date_overdue', 15], ['next_step_missing', 10]]);
  assert.equal(stalled.score, 100);
  assert.equal(scorePriorityDeal(base({ next_step: '   ' })).score, 10);
  assert.equal(scorePriorityDeal(base({ next_step: null })).reasons[0].code, 'next_step_missing');
  assert.deepEqual(PRIORITY_RULES.map((r) => r.points), [50, 25, 15, 10]);

  const deals: PriorityRuleDeal[] = [
    base({ id: '00000000-0000-4000-8000-00000000000a', name: 'none', quiet_days: 3, amount: 5 }),
    base({ id: '00000000-0000-4000-8000-00000000000b', name: 'stalledLow', quiet_days: 20, amount: 10, is_stalled: true }),
    base({ id: '00000000-0000-4000-8000-00000000000c', name: 'overdue', quiet_days: 25, amount: 1, is_overdue: true }),
    base({ id: '00000000-0000-4000-8000-00000000000d', name: 'nextOverdue', quiet_days: 5, amount: 1, is_next_step_overdue: true }),
    base({ id: '00000000-0000-4000-8000-00000000000e', name: 'missing', quiet_days: 8, amount: 1, next_step: '' }),
    base({ id: '00000000-0000-4000-8000-00000000000f', name: 'stalledHigh', quiet_days: 30, amount: 999, is_stalled: true, is_overdue: true, is_next_step_overdue: true }),
    base({ id: '00000000-0000-4000-8000-000000000010', name: 'tieA', quiet_days: 8, amount: 1, next_step: '' }),
  ];
  const ranking = rankPriorityDeals(deals, 5);
  assert.equal(ranking.ranked_count, 7);
  assert.deepEqual(ranking.top.map((d) => d.name), ['stalledHigh', 'stalledLow', 'nextOverdue', 'overdue', 'missing']);
  assert.deepEqual(ranking.top.map((d) => d.score), [90, 50, 25, 15, 10]);
  assert.ok(ranking.top.every((d) => d.baseline_rank !== null && d.baseline_rank >= 1));
  // Baseline is the existing /review order: stalled, next-step overdue, overdue, quiet days, amount, id.
  assert.deepEqual(ranking.baseline_top_ids, ['00000000-0000-4000-8000-00000000000f', '00000000-0000-4000-8000-00000000000b', '00000000-0000-4000-8000-00000000000d', '00000000-0000-4000-8000-00000000000c', '00000000-0000-4000-8000-00000000000e']);
  assert.equal(ranking.overlap_count, 5);
  assert.equal(ranking.same_top_order, true);
  assert.equal(scorePriorityDeal(deals[0]).score, 0);
});

test('P0-2 baseline_rank is null when a rule-priority deal lies outside the /review 100-item window', () => {
  const deals: PriorityRuleDeal[] = [];
  for (let i = 0; i < 100; i++) deals.push(base({ id: `b-${String(i).padStart(3, '0')}`, name: `baseline-${i}`, quiet_days: 200 - i, amount: 0 }));
  // No overdue flags, so /review orders only by quiet_days; this deal falls at baseline position 101.
  deals.push(base({ id: 'a-special', name: 'special-missing-next-step', quiet_days: 0, amount: 0, next_step: '' }));
  const ranking = rankPriorityDeals(deals, 5);
  assert.equal(ranking.ranked_count, 101);
  assert.equal(ranking.top[0].id, 'a-special'); assert.equal(ranking.top[0].score, 10);
  assert.equal(ranking.top[0].baseline_rank, null, 'outside the 100 rows that GET /review returns');
  assert.equal(ranking.baseline_top_ids.length, 5);
  assert.equal(ranking.baseline_top_ids.includes('a-special'), false);
  assert.equal(ranking.top[1].baseline_rank, 1);
  assert.equal(ranking.overlap_count, 4);
});

test('P0-2 feature flag is default-off and only the exact string true enables the prototype', () => {
  assert.equal(p02PriorityRulesEnabled({}), false);
  assert.equal(p02PriorityRulesEnabled({ ROCK_P0_2_PRIORITY_RULES_ENABLED: '1' }), false);
  assert.equal(p02PriorityRulesEnabled({ ROCK_P0_2_PRIORITY_RULES_ENABLED: ' TRUE ' }), false);
  assert.equal(p02PriorityRulesEnabled({ ROCK_P0_2_PRIORITY_RULES_ENABLED: 'true ' }), false);
  assert.equal(p02PriorityRulesEnabled({ ROCK_P0_2_PRIORITY_RULES_ENABLED: 'true' }), true);
});

const DB = 'rock_mvp_test_p0_2_priority';
process.env.ROCK_DB = DB;
let db: ReturnType<typeof openDb>; let app: ReturnType<typeof createApp>;
before(async () => { delete process.env.ROCK_P0_2_PRIORITY_RULES_ENABLED; await setup(DB, true); db = openDb(DB); app = createApp(db); });
after(async () => { delete process.env.ROCK_P0_2_PRIORITY_RULES_ENABLED; await db.close(); });

async function call(user: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  const r = await app.request('/api' + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-rock-user': user } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any; try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: r.status, body: parsed, text };
}
const get = async (user: string, path: string) => { const r = await call(user, 'GET', path); assert.equal(r.status, 200, path + ': ' + r.text); return r.body; };

test('P0-2 endpoint: feature flag, visibility, deterministic reasons, top5 and baseline comparison', async () => {
  assert.equal((await call(null, 'GET', '/priority-review')).status, 401);
  const off = await call(USER.aoki, 'GET', '/priority-review'); assert.equal(off.status, 200); assert.deepEqual(off.body, { enabled: false });

  process.env.ROCK_P0_2_PRIORITY_RULES_ENABLED = 'true';
  const open = (await get(USER.aoki, '/deals')).filter((d: any) => d.is_open);
  assert.ok(open.length >= 2);
  // Make one visible deal a high-priority case: stalled, overdue, and no next step (50+15+10=75).
  const target = open[0];
  await db.write((q) => q(`update rock.deal set stage = 'proposal', close_date = current_date - 1, next_step = '', next_step_due_date = null, last_contact_at = now() - interval '40 days', touched_at = now() - interval '40 days' where id = $1 and tenant_id = $2 and owner_id = $3`, [target.id, TENANT, USER.aoki]));
  const plain = open.find((d: any) => d.id !== target.id && d.stage !== 'lost' && d.stage !== 'won');
  assert.ok(plain);
  await db.write((q) => q(`update rock.deal set close_date = current_date + 30, next_step = '通常のフォロー', next_step_due_date = current_date + 5, last_contact_at = now() - interval '1 day', touched_at = now() - interval '1 day' where id = $1 and tenant_id = $2`, [plain.id, TENANT]));

  const data = await get(USER.aoki, '/priority-review');
  assert.equal(data.enabled, true); assert.equal(data.uses_llm, false); assert.equal(data.method, 'deterministic-rules-v1'); assert.equal(data.evaluation_status, 'pre-validation-prototype');
  assert.ok(data.items.length > 0 && data.items.length <= 5); assert.equal(data.summary.returned_count, data.items.length); assert.equal(data.summary.visible_open_count, open.length);
  const ids = data.items.map((d: any) => d.id); assert.equal(new Set(ids).size, ids.length);
  const visible = new Set(open.map((d: any) => d.id)); assert.ok(ids.every((id: string) => visible.has(id)), 'only the caller\'s visible open deals are included');
  assert.deepEqual(data.items.map((d: any) => d.score), [...data.items.map((d: any) => d.score)].sort((a: number, b: number) => b - a));
  for (const d of data.items) {
    assert.equal(d.score, d.reasons.reduce((n: number, r: any) => n + r.points, 0));
    assert.ok(d.rank >= 1 && d.baseline_rank >= 1);
    for (const forbidden of ['management_note', 'events', 'changes', 'custom', 'contact']) assert.equal(Object.hasOwn(d, forbidden), false, forbidden);
  }
  const top = data.items.find((d: any) => d.id === target.id);
  assert.ok(top, 'the manufactured stalled/overdue/missing-next-step deal appears in top 5');
  assert.equal(top.score, 75); assert.deepEqual(top.reasons.map((r: any) => r.code).sort(), ['close_date_overdue', 'next_step_missing', 'stalled'].sort());
  const review = await get(USER.aoki, '/review');
  assert.deepEqual(data.summary.baseline_top_ids, review.items.slice(0, 5).map((d: any) => d.id));
  for (const d of data.items) assert.equal(d.baseline_rank, review.items.findIndex((r: any) => r.id === d.id) + 1);
  assert.equal(data.summary.baseline_top5_overlap, data.items.filter((d: any) => data.summary.baseline_top_ids.includes(d.id)).length);

  // Team visibility: moving a top deal to another team removes it from this rep's rule list (same rule as /review).
  await db.write((q) => q('update rock.deal set owner_id = $1 where id = $2 and tenant_id = $3', [USER.koyanagi, target.id, TENANT]));
  const afterMove = await get(USER.aoki, '/priority-review');
  assert.equal(afterMove.items.some((d: any) => d.id === target.id), false);
  assert.equal(afterMove.summary.baseline_top_ids.includes(target.id), false);
  const director = await get(USER.director, '/priority-review');
  assert.equal(director.enabled, true); assert.ok(director.items.length > 0);
  assert.ok(director.items.every((d: any) => typeof d.score === 'number' && d.score === d.reasons.reduce((n: number, r: any) => n + r.points, 0)));
  const directorTarget = director.items.find((d: any) => d.id === target.id);
  assert.ok(directorTarget, 'director still sees the reassigned cross-team target in the rule list');
  assert.equal(directorTarget.score, 75); assert.deepEqual(directorTarget.reasons.map((r: any) => r.code).sort(), ['close_date_overdue', 'next_step_missing', 'stalled'].sort());
});
