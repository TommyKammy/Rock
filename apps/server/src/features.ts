// Pre-validation feature flags for the first sprint (P0-2 rule prototype and F2 authorized retrieval).
// Only the exact value "true" enables a prototype; unset/other values keep it off.
export type FeatureEnv = Record<string, string | undefined>;

function enabled(raw: string | undefined): boolean {
  return raw === 'true';
}

export function p02PriorityRulesEnabled(env: FeatureEnv = process.env): boolean {
  return enabled(env.ROCK_P0_2_PRIORITY_RULES_ENABLED);
}

export function f2RetrievalEnabled(env: FeatureEnv = process.env): boolean {
  return enabled(env.ROCK_F2_RETRIEVAL_ENABLED);
}

/** ADR-0007 stage 1 saved proposals: preview/reject/revise/purge only. Default-off; exact "true" required. */
export function p03ProposalsEnabled(env: FeatureEnv = process.env): boolean {
  return enabled(env.ROCK_P0_3_PROPOSALS_ENABLED);
}
