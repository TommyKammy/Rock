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

/** ADR-0007 D10/D35/D41/WP4: dedicated apply flag. Default-off; exact "true" required in addition to the proposal flag. */
export function p03ApplyEnabled(env: FeatureEnv = process.env): boolean {
  return enabled(env.ROCK_P0_3_APPLY_ENABLED);
}

/** ADR-0007 D6/WP1: the legacy minutes assistant is stopped by default; only exact "true" re-enables it in an isolated environment. */
export function legacyMinutesAssistantEnabled(env: FeatureEnv = process.env): boolean {
  return enabled(env.ROCK_LEGACY_MINUTES_ASSISTANT_ENABLED);
}

/** ADR-0008: AI worker synthetic-only draft trial flag. Default-off; exact "true" required. */
export function aiWorkerEnabled(env: FeatureEnv = process.env): boolean {
  return enabled(env.ROCK_AI_WORKER_ENABLED);
}

/** ADR-0009: Deal summary synthetic-only LLM trial flag. Default-off; exact "true" required. */
export function dealSummaryTrialEnabled(env: FeatureEnv = process.env): boolean {
  return enabled(env.ROCK_DEAL_SUMMARY_TRIAL_ENABLED);
}
