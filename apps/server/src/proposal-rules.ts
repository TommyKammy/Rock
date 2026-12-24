// ADR-0007 stage 1: deterministic, side-effect-free rule extraction for saved proposals.
// No LLM, no network, no persistence of pasted text or quoted reasons. Only the three allow-listed
// next-step/task fields are ever proposed; amount/stage/close_date/lost_reason are ignored here.
import { createHash } from 'node:crypto';
import { HttpError } from './access.ts';

export const PROPOSAL_RULE_SET = 'proposal-rules';
export const PROPOSAL_RULE_VERSION = 2;
export const PROPOSAL_INPUT_LIMIT = 5000;
export const PROPOSAL_MAX_PER_GENERATION = 2;
export const PROPOSAL_DAILY_GENERATION_LIMIT = 50;
export const PROPOSAL_EXPIRY_DAYS = 7;
export const PROPOSAL_UNJUDGED_RETENTION_DAYS = 30;
export const PROPOSAL_APPLIED_RETENTION_DAYS = 90;

export const TASK_KINDS = ['todo', 'call', 'meeting', 'email'] as const;
export const TASK_PRIORITIES = ['low', 'normal', 'high'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export type ProposalEffectKind = 'deal.update' | 'task.create';

export const DEAL_PROPOSAL_FIELDS = ['next_step', 'next_step_due_date'] as const;
export const TASK_PROPOSAL_FIELDS = ['title', 'kind', 'priority', 'due_date'] as const;
export const PROPOSAL_FIELDS: Record<ProposalEffectKind, readonly string[]> = {
  'deal.update': DEAL_PROPOSAL_FIELDS,
  'task.create': TASK_PROPOSAL_FIELDS,
};

/** Static labels only; never interpolate pasted text into these strings. */
export const PROPOSAL_RULE_REASONS: Record<string, string> = {
  next_step_line_v1: '「次の一手」の行から定型ルールで抽出しました。',
  next_step_due_date_v1: '「次の一手」の期限に関する記載から定型ルールで日付を抽出しました。',
  task_line_v1: '「タスク:」行から定型ルールでタスク案を抽出しました（電話→call、訪問/会議/打合せ→meeting、メール→email、それ以外→todo）。',
  next_step_due_date_v2: '「次の一手」の行、または「次の一手期限:」「次回期限:」の行から定型ルールで日付を抽出しました。',
  task_line_v2: '「タスク[種別]:」行から、明示された種別・優先度と期限の日付だけを使って定型ルールでタスク案を抽出しました。',
};

export function reasonLabels(ruleIds: unknown): string[] {
  if (!Array.isArray(ruleIds)) return [];
  return ruleIds.map(String).map((id) => PROPOSAL_RULE_REASONS[id] ?? '定型ルールによる提案です。');
}

export function normalizeText(s: string): string { return s.normalize('NFKC'); }
export function sha256Hex(s: string): string { return createHash('sha256').update(s, 'utf8').digest('hex'); }

/** Deterministic canonical JSON (sorted object keys) used for equality, digests and idempotent regeneration. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

export function isRealDay(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const dt = new Date(date + 'T00:00:00Z');
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === date;
}

function validDate(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return String(y).padStart(4, '0') + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

type DateCandidate = { date: string; context: string; index: number; end: number; raw: string };
function extractDateCandidates(text: string, today: string): DateCandidate[] {
  const t = text; const out: DateCandidate[] = [];
  const todayDate = new Date(today + 'T00:00:00Z');
  const push = (index: number, end: number, raw: string, date: string | null) => {
    if (!date) return;
    const ls = t.lastIndexOf('\n', index - 1) + 1; const le = t.indexOf('\n', index);
    out.push({ date, index, end, raw, context: t.slice(ls, le < 0 ? t.length : le) });
  };
  const full = /(\d{4})\s*[\/\-年.]\s*(\d{1,2})\s*[\/\-月.]\s*(\d{1,2})\s*日?/g;
  const fullSpans: Array<[number, number]> = [];
  for (const m of t.matchAll(full)) {
    const start = m.index ?? 0; const end = start + m[0].length;
    fullSpans.push([start, end]);
    push(start, end, m[0], validDate(Number(m[1]), Number(m[2]), Number(m[3])));
  }
  const md = /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
  for (const m of t.matchAll(md)) {
    const start = m.index ?? 0;
    // A year-qualified date like 2026年3月1日 must never be re-read as a yearless 3月1日 (which could roll into next year).
    if (fullSpans.some(([s, e]) => start >= s && start < e)) continue;
    const mo = Number(m[1]); const d = Number(m[2]);
    let date = validDate(todayDate.getUTCFullYear(), mo, d);
    if (!date) continue;
    // Mirror the existing minutes-assistant convention: a month/day more than 31 days in the past means next year.
    if (new Date(date + 'T00:00:00Z').getTime() < todayDate.getTime() - 31 * 86400000) date = validDate(todayDate.getUTCFullYear() + 1, mo, d);
    push(start, start + m[0].length, m[0], date);
  }
  for (const [word, offset] of [['今日', 0], ['本日', 0], ['明日', 1], ['あした', 1], ['明後日', 2]] as const) {
    let from = 0;
    for (;;) {
      const i = t.indexOf(word, from); if (i < 0) break; from = i + word.length;
      if (fullSpans.some(([s, e]) => i >= s && i < e)) continue;
      push(i, i + word.length, word, new Date(todayDate.getTime() + offset * 86400000).toISOString().slice(0, 10));
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

export type RuleDealSnapshot = { id: string; version: number; next_step: string | null; next_step_due_date: string | null };
export type RuleCandidate = {
  effectKind: ProposalEffectKind;
  baseVersion: number;
  baseValues: Record<string, unknown>;
  proposedValues: Record<string, unknown>;
  fieldNames: string[];
  ruleIds: string[];
};

const NEXT_STEP_LINE_RE = /^(?:次回|次の一手|next\s*step|next|アクション|宿題|todo)\s*[:：\-]\s*(.+)$/i;
const NEXT_STEP_DUE_LINE_RE = /^(?:次の一手期限|次回期限)\s*[:：\-]\s*(.+)$/i;
const TASK_LINE_RE = /^(?:タスク|task)(?:\[([^\]]+)\])?\s*[:：\-]\s*(.+)$/i;

const TASK_KIND_MARKERS: Record<string, TaskKind> = {
  '電話': 'call', 'コール': 'call', 'call': 'call',
  '訪問': 'meeting', '会議': 'meeting', '打合せ': 'meeting', '打ち合わせ': 'meeting', 'meeting': 'meeting',
  'メール': 'email', 'email': 'email',
  'todo': 'todo', 'to-do': 'todo', 'タスク': 'todo',
};

/** Rule v2: deterministic next-step/due-date/task extraction. No LLM, network, or persistence of pasted text. */
export function generateRuleCandidates(input: { deal: RuleDealSnapshot; text: string; today: string; canUpdateDeal: boolean; canCreateTask: boolean }): RuleCandidate[] {
  const t = normalizeText(input.text);
  const today = input.today;
  if (!isRealDay(today)) throw new Error('invalid today');
  const out: RuleCandidate[] = [];
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const dates = extractDateCandidates(t, today);
  let proposedNextStep: string | null = null;

  if (input.canUpdateDeal) {
    const proposed: Record<string, unknown> = {};
    const base: Record<string, unknown> = {};
    const rules: string[] = [];
    const nextLine = lines.map((l) => NEXT_STEP_LINE_RE.exec(l)).find(Boolean);
    if (nextLine) {
      const value = nextLine[1].trim().slice(0, 500);
      if (value && value !== String(input.deal.next_step ?? '')) {
        proposed.next_step = value; base.next_step = input.deal.next_step ?? ''; rules.push('next_step_line_v1');
        proposedNextStep = value;
      }
    }
    // D4: only the next-step line itself and the explicit due-date lines may supply the next-step due date.
    const dueContexts = new Set<string>();
    for (const l of lines) {
      if (NEXT_STEP_LINE_RE.test(l) || NEXT_STEP_DUE_LINE_RE.test(l)) dueContexts.add(l);
    }
    let dueDate: string | null = null;
    for (const c of dates) {
      if (!dueContexts.has(c.context.trim())) continue;
      if (c.date < today) continue;
      if (c.date === String(input.deal.next_step_due_date ?? '')) continue;
      dueDate = c.date; break;
    }
    if (dueDate) { proposed.next_step_due_date = dueDate; base.next_step_due_date = input.deal.next_step_due_date ?? null; rules.push('next_step_due_date_v2'); }
    if (Object.keys(proposed).length > 0) {
      const fieldNames = DEAL_PROPOSAL_FIELDS.filter((f) => Object.hasOwn(proposed, f));
      out.push({ effectKind: 'deal.update', baseVersion: input.deal.version, baseValues: base, proposedValues: proposed, fieldNames, ruleIds: rules });
    }
  }

  if (input.canCreateTask) {
    const taskLine = lines.map((l) => TASK_LINE_RE.exec(l)).find(Boolean);
    if (taskLine) {
      const rawLine = taskLine[0];
      const marker = (taskLine[1] ?? '').trim();
      const kind: TaskKind = TASK_KIND_MARKERS[normalizeText(marker).toLowerCase()] ?? 'todo';
      const rawTitle = taskLine[2].trim();
      const priority: TaskPriority = /【至急】|優先度\s*[:：]\s*高/.test(rawTitle) ? 'high' : 'normal';
      // Remove only the priority notation and the date adopted as the task due date from the title.
      let title = rawTitle.replace(/【至急】/g, ' ').replace(/優先度\s*[:：]\s*高/g, ' ');
      const due = dates.find((c) => c.context.trim() === rawLine && c.date >= today);
      const proposed: Record<string, unknown> = { title: '', kind, priority };
      if (due) {
        const rawDate = due.raw.trim();
        const at = title.indexOf(rawDate);
        if (at >= 0) title = title.slice(0, at) + ' ' + title.slice(at + rawDate.length);
        proposed.due_date = due.date;
      }
      title = title.replace(/\s+/g, ' ').trim();
      const comparable = (v: string) => normalizeText(v).replace(/\s+/g, ' ').trim();
      const titleKey = comparable(title);
      const validTask = title.length > 0 && title.length <= 150
        && titleKey !== comparable(String(input.deal.next_step ?? ''))
        && (proposedNextStep === null || titleKey !== comparable(proposedNextStep));
      if (validTask) {
        proposed.title = title;
        const fieldNames = TASK_PROPOSAL_FIELDS.filter((f) => Object.hasOwn(proposed, f));
        out.push({ effectKind: 'task.create', baseVersion: input.deal.version, baseValues: {}, proposedValues: proposed, fieldNames, ruleIds: ['task_line_v2'] });
      }
    }
  }
  return out;
}

export function buildGenerator(ruleIds: string[]): Record<string, unknown> {
  return { ruleSet: PROPOSAL_RULE_SET, ruleVersion: PROPOSAL_RULE_VERSION, inputKinds: ['deal_fields', 'pasted_text'], ruleIds: [...ruleIds] };
}

/** Hash and length live only in evidence; generator must not retain any input digest after payload purge. */
export function buildEvidence(inputText: string, dealVersion: number): Record<string, unknown> {
  return { inputSha256: sha256Hex(normalizeText(inputText)), inputChars: inputText.length, sourceDealVersion: dealVersion };
}

function plainObject(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(422, '提案値の形が正しくありません。', 'INVALID_VALUE');
  return v as Record<string, unknown>;
}

function ensureKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) throw new HttpError(422, '提案できない項目が含まれています。', 'FIELD_NOT_ALLOWED');
}

/** Validates and normalizes values for an allow-listed proposal effect. Used for generation and human revisions. */
export function validateProposalValues(effectKind: ProposalEffectKind, rawValues: unknown, today: string): Record<string, unknown> {
  if (!isRealDay(today)) throw new Error('invalid today');
  const obj = plainObject(rawValues);
  if (effectKind === 'deal.update') {
    ensureKeys(obj, DEAL_PROPOSAL_FIELDS);
    const out: Record<string, unknown> = {};
    if (obj.next_step !== undefined) {
      if (typeof obj.next_step !== 'string') throw new HttpError(422, '次の一手は文字列で入力してください。', 'INVALID_VALUE');
      const s = obj.next_step.trim();
      if (!s || s.length > 500) throw new HttpError(422, '次の一手は1〜500文字で入力してください。', 'INVALID_VALUE');
      out.next_step = s;
    }
    if (obj.next_step_due_date !== undefined) {
      if (typeof obj.next_step_due_date !== 'string' || !isRealDay(obj.next_step_due_date)) throw new HttpError(422, '次の一手の期限は YYYY-MM-DD 形式で入力してください。', 'INVALID_VALUE');
      if (obj.next_step_due_date < today) throw new HttpError(422, '次の一手の期限は今日以降の日付にしてください。', 'INVALID_VALUE');
      out.next_step_due_date = obj.next_step_due_date;
    }
    if (Object.keys(out).length === 0) throw new HttpError(422, '提案する項目がありません。', 'INVALID_VALUE');
    return out;
  }
  ensureKeys(obj, TASK_PROPOSAL_FIELDS);
  if (obj.title === undefined) throw new HttpError(422, 'タスク名を入力してください。', 'INVALID_VALUE');
  if (typeof obj.title !== 'string') throw new HttpError(422, 'タスク名は文字列で入力してください。', 'INVALID_VALUE');
  const title = obj.title.trim();
  if (!title || title.length > 150) throw new HttpError(422, 'タスク名は1〜150文字で入力してください。', 'INVALID_VALUE');
  const out: Record<string, unknown> = { title };
  if (obj.kind !== undefined) {
    if (typeof obj.kind !== 'string' || !(TASK_KINDS as readonly string[]).includes(obj.kind)) throw new HttpError(422, 'タスク種別が正しくありません。', 'INVALID_VALUE');
    out.kind = obj.kind;
  }
  if (obj.priority !== undefined) {
    if (typeof obj.priority !== 'string' || !(TASK_PRIORITIES as readonly string[]).includes(obj.priority)) throw new HttpError(422, '優先度が正しくありません。', 'INVALID_VALUE');
    out.priority = obj.priority;
  }
  if (obj.due_date !== undefined) {
    if (typeof obj.due_date !== 'string' || !isRealDay(obj.due_date)) throw new HttpError(422, '期限は YYYY-MM-DD 形式で入力してください。', 'INVALID_VALUE');
    if (obj.due_date < today) throw new HttpError(422, '期限は今日以降の日付にしてください。', 'INVALID_VALUE');
    out.due_date = obj.due_date;
  }
  return out;
}
