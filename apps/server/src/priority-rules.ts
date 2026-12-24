// P0-2 rule-based priority prototype (no LLM, no external calls).
// Deterministic, fully explainable scoring over the existing visible open-deal fields.

export type PriorityReasonCode = 'stalled' | 'next_step_overdue' | 'close_date_overdue' | 'next_step_missing';
export type PriorityReason = { code: PriorityReasonCode; label: string; points: number };
export type PriorityRuleDeal = {
  id: string; name: string; account_name: string; owner_id: string; owner_name: string; stage: string;
  amount?: number; close_date: string; next_step: string | null; next_step_due_date: string | null;
  last_contact_at?: string | Date | null; quiet_days: number; is_stalled: boolean; is_overdue: boolean; is_next_step_overdue: boolean;
};
export type ScoredPriorityDeal = PriorityRuleDeal & { score: number; reasons: PriorityReason[] };
export type PriorityRanking = {
  top: (ScoredPriorityDeal & { baseline_rank: number | null })[];
  ranked_count: number;
  baseline_top_ids: string[];
  overlap_count: number;
  same_top_order: boolean;
};
/** Existing GET /review returns at most this many open visible deals. */
export const REVIEW_BASELINE_LIMIT = 100;

/** Fixed, documented weights. Stalled is the dominant signal, matching existing review priority. */
export const PRIORITY_RULES: PriorityReason[] = [
  { code: 'stalled', label: '顧客接点から14日以上経過（停滞）', points: 50 },
  { code: 'next_step_overdue', label: '次の一手の期限を経過', points: 25 },
  { code: 'close_date_overdue', label: '完了予定日を経過', points: 15 },
  { code: 'next_step_missing', label: '次の一手が未設定', points: 10 },
];

const RULE_BY_CODE = new Map(PRIORITY_RULES.map((r) => [r.code, r]));
function reason(code: PriorityReasonCode): PriorityReason { return RULE_BY_CODE.get(code)!; }

export function priorityReasonsFor(deal: PriorityRuleDeal): PriorityReason[] {
  const reasons: PriorityReason[] = [];
  if (deal.is_stalled) reasons.push(reason('stalled'));
  if (deal.is_next_step_overdue) reasons.push(reason('next_step_overdue'));
  if (deal.is_overdue) reasons.push(reason('close_date_overdue'));
  if (!deal.next_step || deal.next_step.trim() === '') reasons.push(reason('next_step_missing'));
  return reasons;
}

export function scorePriorityDeal(deal: PriorityRuleDeal): ScoredPriorityDeal {
  const reasons = priorityReasonsFor(deal);
  return { ...deal, score: reasons.reduce((sum, r) => sum + r.points, 0), reasons };
}

// Tie-breakers mirror the old weekly review order: quiet days, amount (when readable), then id.
function compareTies(a: PriorityRuleDeal, b: PriorityRuleDeal): number {
  return b.quiet_days - a.quiet_days || (b.amount ?? 0) - (a.amount ?? 0) || a.id.localeCompare(b.id);
}

/** The baseline order of the existing /review endpoint, re-computed from the same visible open deals. */
export function compareBaselineReview(a: PriorityRuleDeal, b: PriorityRuleDeal): number {
  return Number(b.is_stalled) - Number(a.is_stalled)
    || Number(b.is_next_step_overdue) - Number(a.is_next_step_overdue)
    || Number(b.is_overdue) - Number(a.is_overdue)
    || compareTies(a, b);
}

export function rankPriorityDeals(deals: PriorityRuleDeal[], limit = 5, baselineLimit = REVIEW_BASELINE_LIMIT): PriorityRanking {
  const ranked = deals.map(scorePriorityDeal).sort((a, b) => b.score - a.score || compareTies(a, b));
  // baseline_rank mirrors what GET /review actually returns (its first `baselineLimit` rows); null means outside that window.
  const baselineWindow = [...deals].sort(compareBaselineReview).slice(0, Math.max(0, baselineLimit));
  const baselineRank = new Map(baselineWindow.map((d, i) => [d.id, i + 1]));
  const top = ranked.slice(0, Math.max(0, limit)).map((d) => ({ ...d, baseline_rank: baselineRank.get(d.id) ?? null }));
  const baselineTop = baselineWindow.slice(0, limit);
  const sameTopOrder = top.length === baselineTop.length && top.every((d, i) => d.id === baselineTop[i]?.id);
  const baselineTopSet = new Set(baselineTop.map((d) => d.id));
  return {
    top,
    ranked_count: ranked.length,
    baseline_top_ids: baselineTop.map((d) => d.id),
    overlap_count: top.filter((d) => baselineTopSet.has(d.id)).length,
    same_top_order: sameTopOrder,
  };
}

/** Position of every scored deal, including beyond top N; used by tests and future evaluation views. */
export function scorePriorityDeals(deals: PriorityRuleDeal[]): ScoredPriorityDeal[] {
  return deals.map(scorePriorityDeal).sort((a, b) => b.score - a.score || compareTies(a, b));
}
