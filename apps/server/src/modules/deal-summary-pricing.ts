// Exact integer nanodollar pricing for the synthetic-only deal summary trial (ADR-0009 §2.5).
// Budget enforcement ALWAYS uses exact bigint nanodollars; legacy ai_usage_ledger receives ceil(nUSD / 1000).

export const TRIAL_MODELS = ['gpt-6.1-terra', 'gpt-6-luna'] as const;
export type TrialModel = (typeof TRIAL_MODELS)[number];

export const PRICING_VERSION = 'openai-deal-summary-v1-2026-12-30';
export const MAX_INPUT_TOKENS = 12_000;
export const MAX_OUTPUT_TOKENS = 4_000;
export const MAX_TOTAL_TOKENS = MAX_INPUT_TOKENS + MAX_OUTPUT_TOKENS;
export const TRIAL_BUDGET_CAP_NANO_USD = 20_000_000_000n; // $20.00

// Stage quotas (JST calendar day)
export const STAGE2_DAILY_TOKEN_CAP = 1_000_000;
export const STAGE2_DAILY_CALL_CAP = 200;
export const STAGE2_TOTAL_TOKEN_CAP = 3_000_000; // max 3 days
export const STAGE3_USER_DAILY_TOKEN_CAP = 100_000;
export const STAGE3_USER_DAILY_CALL_CAP = 20;
export const STAGE3_TENANT_DAILY_TOKEN_CAP = 300_000;
export const STAGE3_TENANT_DAILY_CALL_CAP = 60;

export const MODEL_RATES_NANO_USD: Record<TrialModel, { inputPerToken: bigint; outputPerToken: bigint; maxReservationNanoUsd: bigint }> = {
  'gpt-6.1-terra': {
    inputPerToken: 1_000n,
    outputPerToken: 5_000n,
    maxReservationNanoUsd: BigInt(MAX_INPUT_TOKENS) * 1_000n + BigInt(MAX_OUTPUT_TOKENS) * 5_000n, // 32_000_000n ($0.0320)
  },
  'gpt-6-luna': {
    inputPerToken: 100n,
    outputPerToken: 500n,
    maxReservationNanoUsd: BigInt(MAX_INPUT_TOKENS) * 100n + BigInt(MAX_OUTPUT_TOKENS) * 500n, // 3_200_000n ($0.0032)
  },
};

export const STAGE2_MAX_DURATION_MS = 3 * 24 * 60 * 60 * 1000;
export const TRIAL_MAX_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

export type TrialWindowCheckResult =
  | { ok: true; startedMs: number; trialExpiresMs: number }
  | { ok: false; code: 'TRIAL_NOT_STARTED' | 'TRIAL_EXPIRED' | 'TRIAL_STAGE2_WINDOW_EXPIRED'; message: string };

const parseTsMs = (v: string | Date | null | undefined): number => {
  if (!v) return NaN;
  if (v instanceof Date) return v.getTime();
  return Date.parse(String(v));
};

/**
 * Shared trial time-window check used across summary execution and model-list guards:
 * requires started_at <= dbNowMs, expires_at within 30 days of started_at,
 * dbNowMs < min(expires_at, syntheticExpiresMs), and stage 2 <= 3 days from started_at.
 */
export function checkTrialWindow(
  ctl: { stage?: string | null; started_at?: string | Date | null; expires_at?: string | Date | null },
  dbNowMs: number,
  syntheticExpiresMs: number,
): TrialWindowCheckResult {
  const startedMs = parseTsMs(ctl.started_at);
  const trialExpiresMs = parseTsMs(ctl.expires_at);
  if (!Number.isFinite(startedMs) || !Number.isFinite(trialExpiresMs) || !Number.isFinite(syntheticExpiresMs)) {
    return { ok: false, code: 'TRIAL_EXPIRED', message: '試行開始日時または有効期限が未設定です。' };
  }
  if (dbNowMs < startedMs) {
    return { ok: false, code: 'TRIAL_NOT_STARTED', message: '試行開始時刻前のため利用できません。' };
  }
  if (trialExpiresMs > startedMs + TRIAL_MAX_EXPIRY_MS || dbNowMs >= Math.min(trialExpiresMs, syntheticExpiresMs)) {
    return { ok: false, code: 'TRIAL_EXPIRED', message: '試行または合成データ宣言の有効期限が切れているか 30 日上限を超えています。' };
  }
  if (ctl.stage === '2' && dbNowMs >= startedMs + STAGE2_MAX_DURATION_MS) {
    return { ok: false, code: 'TRIAL_STAGE2_WINDOW_EXPIRED', message: '段階 2 評価期間（最大 3 日間）を超えています。' };
  }
  return { ok: true, startedMs, trialExpiresMs };
}

export function isTrialModel(value: unknown): value is TrialModel {
  return typeof value === 'string' && (TRIAL_MODELS as readonly string[]).includes(value);
}

/** Computes exact integer nanodollar cost for validated non-negative integer token counts. */
export function computeCostNanoUsd(model: TrialModel, inputTokens: number, outputTokens: number): bigint {
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(outputTokens) || outputTokens < 0) {
    throw new RangeError('Token counts must be non-negative safe integers');
  }
  const rate = MODEL_RATES_NANO_USD[model];
  return BigInt(inputTokens) * rate.inputPerToken + BigInt(outputTokens) * rate.outputPerToken;
}

/** Converts exact nanodollars to microdollars for the legacy ai_usage_ledger column by ceiling. */
export function toLedgerMicroUsd(costNanoUsd: bigint): number {
  if (costNanoUsd < 0n) throw new RangeError('costNanoUsd must be non-negative');
  const micro = (costNanoUsd + 999n) / 1000n;
  if (micro > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('costMicroUsd exceeds MAX_SAFE_INTEGER');
  }
  return Number(micro);
}

/** Returns current JST calendar date as YYYY-MM-DD. */
export function jstCalendarDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}
