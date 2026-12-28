// Fail-closed approval configuration validation (Issue #38).
// Startup validation rejects empty strings, whitespace, letters, commas, units, signs, decimals, and out-of-range values.
// Runtime readers only fall back to the STRICTEST value (never relaxing approval requirements) if env is corrupted after startup.
export type ApprovalConfigEnv = Record<string, string | undefined>;

export const DEFAULT_DISCOUNT_THRESHOLD_BP = 1000;
export const MAX_DISCOUNT_THRESHOLD_BP = 10_000;
export const DEFAULT_MIN_GROSS_MARGIN_BP = 0;
export const MAX_MIN_GROSS_MARGIN_BP = 10_000;
export const DEFAULT_TWO_STEP_APPROVAL_AMOUNT = 50_000_000;
export const MIN_TWO_STEP_APPROVAL_AMOUNT = 1;
export const MAX_TWO_STEP_APPROVAL_AMOUNT = 1_000_000_000_000;

const DIGITS_ONLY_RE = /^\d+$/;

function parseStrictInt(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false } {
  if (raw === undefined) return { ok: true, value: defaultValue };
  if (raw === '' || !DIGITS_ONLY_RE.test(raw)) return { ok: false };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) return { ok: false };
  return { ok: true, value: n };
}

/** Validates approval-related environment variables at startup. Unset (undefined) uses defaults; empty string is rejected. */
export function validateApprovalConfig(env: ApprovalConfigEnv = process.env): string[] {
  const errors: string[] = [];

  const bp = parseStrictInt(env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP, DEFAULT_DISCOUNT_THRESHOLD_BP, 0, MAX_DISCOUNT_THRESHOLD_BP);
  if (!bp.ok) {
    errors.push(`ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP は 0〜${MAX_DISCOUNT_THRESHOLD_BP} の半角整数（数字のみ、桁区切り・単位・空文字不可）で指定してください（未設定時は既定値 ${DEFAULT_DISCOUNT_THRESHOLD_BP}）。`);
  }

  const margin = parseStrictInt(env.ROCK_MIN_GROSS_MARGIN_BP, DEFAULT_MIN_GROSS_MARGIN_BP, 0, MAX_MIN_GROSS_MARGIN_BP);
  if (!margin.ok) {
    errors.push(`ROCK_MIN_GROSS_MARGIN_BP は 0〜${MAX_MIN_GROSS_MARGIN_BP} の半角整数（数字のみ、桁区切り・単位・空文字不可）で指定してください（未設定時は既定値 ${DEFAULT_MIN_GROSS_MARGIN_BP}）。`);
  }

  const twoStep = parseStrictInt(env.ROCK_TWO_STEP_APPROVAL_AMOUNT, DEFAULT_TWO_STEP_APPROVAL_AMOUNT, MIN_TWO_STEP_APPROVAL_AMOUNT, MAX_TWO_STEP_APPROVAL_AMOUNT);
  if (!twoStep.ok) {
    errors.push(`ROCK_TWO_STEP_APPROVAL_AMOUNT は ${MIN_TWO_STEP_APPROVAL_AMOUNT}〜${MAX_TWO_STEP_APPROVAL_AMOUNT} の半角整数（数字のみ、桁区切り・単位・空文字不可）で指定してください（未設定時は既定値 ${DEFAULT_TWO_STEP_APPROVAL_AMOUNT}）。`);
  }

  if (env.ROCK_APPROVAL_ENGINE !== undefined) {
    const engine = env.ROCK_APPROVAL_ENGINE.trim().toLowerCase();
    if (engine !== 'host' && engine !== 'draflow') {
      errors.push('ROCK_APPROVAL_ENGINE は host または draflow を指定してください（空文字不可、未設定時は既定値 host）。');
    }
  }

  return errors;
}

/**
 * Discount approval threshold in basis points (1000 = 10%).
 * If corrupted after startup validation, fails closed to 0 (all discounts require approval).
 */
export function discountThresholdBp(env: ApprovalConfigEnv = process.env): number {
  const parsed = parseStrictInt(env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP, DEFAULT_DISCOUNT_THRESHOLD_BP, 0, MAX_DISCOUNT_THRESHOLD_BP);
  return parsed.ok ? parsed.value : 0;
}

/**
 * Minimum gross margin floor in basis points (2000 = 20%, default 0 = only negative gross profit triggers margin floor).
 * If corrupted after startup validation, fails closed to 10000 (strictest: requires approval).
 */
export function minGrossMarginBp(env: ApprovalConfigEnv = process.env): number {
  const parsed = parseStrictInt(env.ROCK_MIN_GROSS_MARGIN_BP, DEFAULT_MIN_GROSS_MARGIN_BP, 0, MAX_MIN_GROSS_MARGIN_BP);
  return parsed.ok ? parsed.value : MAX_MIN_GROSS_MARGIN_BP;
}

/**
 * Two-step approval amount threshold in JPY.
 * If corrupted after startup validation, fails closed to 0 (all approval-required quotes require 2-step approval).
 */
export function twoStepApprovalAmount(env: ApprovalConfigEnv = process.env): number {
  const parsed = parseStrictInt(env.ROCK_TWO_STEP_APPROVAL_AMOUNT, DEFAULT_TWO_STEP_APPROVAL_AMOUNT, MIN_TWO_STEP_APPROVAL_AMOUNT, MAX_TWO_STEP_APPROVAL_AMOUNT);
  return parsed.ok ? parsed.value : 0;
}
