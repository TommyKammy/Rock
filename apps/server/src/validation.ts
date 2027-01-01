import { HttpError } from './access.ts';

// ---- input checks: unknown keys are refused, so a typo never silently does nothing
export type Rec = Record<string, unknown>;
export const bad = (m: string) => new HttpError(422, m);
export const text = (v: unknown, label: string, max: number, required = true) => {
  if (typeof v !== 'string') throw bad(`${label}を入力してください。`);
  const s = v.trim();
  if (required && !s) throw bad(`${label}を入力してください。`);
  if (s.length > max) throw bad(`${label}は${max}文字までです。`);
  return s;
};
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
export const uuid = (v: unknown, label: string) => {
  if (typeof v !== 'string' || !UUID.test(v)) throw bad(`${label}を選んでください。`);
  return v.toLowerCase();
};
export const optionalUuid = (v: unknown, label: string) => (v === null || v === undefined || v === '' ? null : uuid(v, label));
export const oneOf = <T extends string>(v: unknown, xs: readonly T[], label: string) => {
  if (!xs.includes(v as T)) throw bad(`${label}が正しくありません。`);
  return v as T;
};
export const amount = (v: unknown) => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0 || v > 1e12) throw bad('金額は 0 以上の整数（円）で入力してください。');
  return v;
};
export const integer = (v: unknown, label: string, min: number, max: number) => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) throw bad(`${label}は ${min}〜${max} の整数で入力してください。`);
  return v;
};
export const bool = (v: unknown, label: string) => {
  if (typeof v !== 'boolean') throw bad(`${label}は true か false で指定してください。`);
  return v;
};
export const day = (v: unknown, label = '完了予定日') => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v) throw bad(`${label}を入力してください。`);
  return v;
};
export const optionalDay = (v: unknown, label: string) => (v === null || v === undefined || v === '' ? null : day(v, label));
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const email = (v: unknown, label: string, required = false) => {
  const s = text(v ?? '', label, 254, required);
  if (s && !EMAIL.test(s)) throw bad(`${label}の形式が正しくありません。`);
  return s.toLowerCase();
};
export const EMAIL_RE = EMAIL;
export const only = (b: unknown, keys: string[]): Rec => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('入力の形が正しくありません。');
  const extra = Object.keys(b).filter((k) => !keys.includes(k));
  if (extra.length) throw bad(`使えない項目です: ${extra.join(', ')}`);
  return b as Rec;
};
/** First missing/invalid key for a UUID list. */
export const idList = (v: unknown, label: string, max = 500): string[] => {
  if (!Array.isArray(v) || v.length > max) throw bad(`${label}の指定が正しくありません。`);
  return v.map((x) => uuid(x, label));
};

/**
 * Validates a 13-digit Japanese corporate number (法人番号) using the official NTA check-digit algorithm.
 * Empty string / null / undefined returns '' (optional field).
 */
export function validateCorporateNumber(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw bad('法人番号は13桁の半角数字で入力してください。');
  const s = raw.trim();
  if (!s) return '';
  if (!/^\d{13}$/.test(s)) throw bad('法人番号は13桁の半角数字で入力してください。');
  const checkDigit = Number(s[0]);
  let sum = 0;
  for (let i = 1; i < 13; i += 1) {
    const digit = Number(s[i]);
    // Weight alternates 1, 2 starting from the rightmost digit (index 12 -> weight 1, index 11 -> weight 2, ...).
    const weight = (12 - i) % 2 === 0 ? 1 : 2;
    sum += digit * weight;
  }
  const expected = 9 - (sum % 9);
  if (checkDigit !== expected) {
    throw bad('法人番号のチェックデジットが正しくありません。');
  }
  return s;
}
