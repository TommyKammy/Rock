// ADR-0007 stage 1: deterministic, side-effect-free rule extraction for saved proposals.
// No LLM, no network, no persistence of pasted text or quoted reasons. Only the three allow-listed
// next-step/task fields are ever proposed; amount/stage/close_date/lost_reason are ignored here.
import { createHash } from 'node:crypto';
import { HttpError } from './access.ts';

export const PROPOSAL_RULE_SET = 'proposal-rules';
export const PROPOSAL_RULE_VERSION = 3;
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
  next_step_line_v3: '「次の一手」の行から定型ルールで抽出しました（500文字を超える場合は提案しません）。',
  next_step_due_date_v3: '明示期限行を優先し（「次の一手期限:」「次回期限:」、固有ラベルもタスク行もない場合だけ「期限:」）、なければ「次の一手」の行だけから、最初の日付候補を定型ルールで日付として採用しました。',
  task_line_v3: '「タスク[種別]:」行から、明示された種別・優先度と、独立した日付・明示期限の表記だけを使って定型ルールでタスク案を抽出しました。',
};

export function reasonLabels(ruleIds: unknown): string[] {
  if (!Array.isArray(ruleIds)) return [];
  return ruleIds.map(String).map((id) => PROPOSAL_RULE_REASONS[id] ?? '定型ルールによる提案です。');
}

export function normalizeText(s: string): string { return s.normalize('NFKC'); }
/** D25/D31: the single comparison form used for task duplicates and next-step overlap. No whitespace removal or case folding. */
export function normalizeComparableText(s: string): string { return normalizeText(s).replace(/\s+/g, ' ').trim(); }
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

type DateCandidate = { date: string | null; index: number; end: number; raw: string; followedByNo: boolean };

/** D39: a year expression separated from a month/day token (e.g. "来年の12月28日", "2026年(令和8年)3月1日") must not be reinterpreted as a yearless date. */
const YEAR_PREFIX_RE = /(?:\d{1,4}|元|[〇零一二三四五六七八九十]{1,3}|再来|一昨|昨|去|今|来|翌|前|本|当|明)年度?\s*(?:[（(][^（）()]{0,20}[）)])?\s*の?\s*$/u;
const WEEKDAY_RE_SRC = '(?:\\s*[（(][月火水木金土日](?:曜日?)?(?:[・,，、](?:[月火水木金土日](?:曜日?)?|祝日?))*[）)])?';

/** Rule v3 (D31/D39): extract every date-like token on one line in textual order. Invalid/unconvertible tokens stay as candidates with date=null. */
function extractLineDateCandidates(line: string, today: string): DateCandidate[] {
  const todayDate = new Date(today + 'T00:00:00Z');
  const found: Array<{ index: number; end: number; raw: string; date: string | null }> = [];
  const overlaps = (index: number, end: number) => found.some((f) => index < f.end && end > f.index);
  const add = (pattern: RegExp, resolve: (m: RegExpExecArray) => string | null) => {
    for (const m of line.matchAll(pattern)) {
      const index = m.index ?? 0; const end = index + m[0].length;
      if (overlaps(index, end)) continue;
      found.push({ index, end, raw: m[0], date: resolve(m) });
    }
  };
  const weekday = WEEKDAY_RE_SRC;
  // 1. Western year with exactly four digits (valid or invalid calendar date). Optional weekday belongs to the token.
  add(new RegExp('(?<!\\d)(\\d{4})\\s*[\\/\\-年.]\\s*(\\d{1,2})\\s*[\\/\\-月.]\\s*(\\d{1,2})日?' + weekday, 'gu'), (m) => validDate(Number(m[1]), Number(m[2]), Number(m[3])));
  // 2. Japanese era years are recognized as date-like tokens but never converted.
  add(new RegExp('(?:令和|平成|昭和|大正|明治)\\s*(?:元|\\d{1,2}|[〇零一二三四五六七八九十百]{1,3})\\s*[年./\\-]\\s*\\d{1,2}\\s*[月./\\-]\\s*\\d{1,2}日?' + weekday, 'gu'), () => null);
  add(new RegExp('(?<![A-Za-z])(?:R|H|S|T|M)\\s*(?:元|\\d{1,2})\\s*[年./\\-]\\s*\\d{1,2}\\s*[月./\\-]\\s*\\d{1,2}日?' + weekday, 'gu'), () => null);
  // 3. Relative-year month/day expressions (with or without の, and with a parenthesized Western year) are not converted.
  add(new RegExp('(?:再来|一昨|昨|去|今|来|翌|前|本|当|明)年度?\\s*(?:[（(][^（）()]{0,20}[）)])?\\s*の?\\s*\\d{1,2}\\s*月\\s*\\d{1,2}\\s*日' + weekday, 'gu'), () => null);
  // 4. One-to-three-digit year-like values are not converted (e.g. 26年3月1日, 27/1/20). They still stop later candidates.
  add(new RegExp('(?<!\\d)(\\d{1,3})\\s*[\\/\\-年.]\\s*(\\d{1,2})\\s*[\\/\\-月.]\\s*(\\d{1,2})日?' + weekday, 'gu'), () => null);
  // 4b. Month/day forms without a year that are not converted by rule v3 (D39) still stop later candidates.
  add(/(?<![\d\/.\-])(\d{1,2})\s*\/\s*(\d{1,2})(?![\d\/])/gu, () => null);
  add(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})(?!\d)(?!\s*日)/gu, () => null);
  // 5. Yearless Japanese month/day (with the established >31-day rollover convention), unless immediately preceded by a year expression.
  add(new RegExp('(?<!\\d)(\\d{1,2})\\s*月\\s*(\\d{1,2})日' + weekday, 'gu'), (m) => {
    if (YEAR_PREFIX_RE.test(line.slice(0, m.index ?? 0))) return null;
    const mo = Number(m[1]); const d = Number(m[2]); const y = todayDate.getUTCFullYear();
    let date = validDate(y, mo, d); if (!date) return null;
    if (new Date(date + 'T00:00:00Z').getTime() < todayDate.getTime() - 31 * 86400000) date = validDate(y + 1, mo, d);
    return date;
  });
  // 6. Relative day words only when they are not the first part of a name such as 明日香 or 今日子 (R3).
  const relativeDays: Array<[RegExp, number]> = [
    [/(?:今日|本日)(?=$|[\s、。，,．.！!？?）)\]】」』ぁ-ん0-9中朝午夕夜・〜])/g, 0],
    [/(?:明日|あした)(?=$|[\s、。，,．.！!？?）)\]】」』ぁ-ん0-9中朝午夕夜・〜])/g, 1],
    [/(?:明後日)(?=$|[\s、。，,．.！!？?）)\]】」』ぁ-ん0-9中朝午夕夜・〜])/g, 2],
  ];
  for (const [pattern, offset] of relativeDays) {
    for (const m of line.matchAll(pattern)) {
      const index = m.index ?? 0; const end = index + m[0].length;
      if (overlaps(index, end)) continue;
      found.push({ index, end, raw: m[0], date: new Date(todayDate.getTime() + offset * 86400000).toISOString().slice(0, 10) });
    }
  }
  return found.sort((a, b) => a.index - b.index).map((f) => ({ ...f, followedByNo: line.slice(f.end).trimStart().startsWith('の') }));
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

// N13: bare "next" is accepted only with a colon, so "Next-generation..." is not a next-step line.
const NEXT_STEP_LINE_RE = /^(?:(?:次回|次の一手|next\s*step|next|アクション|宿題|todo)\s*[:：]|(?:次回|次の一手|next\s*step|アクション|宿題|todo)\s+-\s+)\s*(.+)$/i;
// D4/D31/D39: specific due labels win. Standalone "期限:" is only used when there is no specific label line and no task line; compound labels such as "見積有効期限:" are not due lines.
const SPECIFIC_DUE_LINE_RE = /^(?:次の一手期限|次回期限)\s*[:：\-]\s*(.*)$/i;
const GENERIC_DUE_LINE_RE = /^期限\s*[:：\-]\s*(.*)$/i;
const TASK_LINE_RE = /^(?:タスク|task)(?:\s*\[([^\]]*)\])?\s*(?:(?::|：)\s*|\s+-\s+)(.+)$/i;

const TASK_KIND_MARKERS: Record<string, TaskKind> = {
  '電話': 'call', 'コール': 'call', 'call': 'call',
  '訪問': 'meeting', '会議': 'meeting', '打合せ': 'meeting', '打ち合わせ': 'meeting', 'meeting': 'meeting',
  'メール': 'email', 'email': 'email',
  'todo': 'todo', 'to-do': 'todo', 'タスク': 'todo',
};

function adoptDueDate(candidate: DateCandidate | undefined, today: string, currentDueDate: string | null = null): string | null {
  if (!candidate || candidate.date === null || candidate.followedByNo) return null;
  if (candidate.date < today) return null;
  if (currentDueDate !== null && candidate.date === currentDueDate) return null;
  return candidate.date;
}

function hasIndependentBoundary(line: string, start: number, end: number): boolean {
  const left = start === 0 || /[\s（(\[【「『、，,。]/.test(line[start - 1]!);
  const right = end === line.length || /[\s）)\]】」』、，,。]/.test(line[end]!);
  return left && right;
}

/** Rule v3 (D31/D25): first date-like candidate decides; invalid, past, followed-by-の or unchanged candidates stop the search. */
export function generateRuleCandidates(input: { deal: RuleDealSnapshot; text: string; today: string; canUpdateDeal: boolean; canCreateTask: boolean; pendingNextSteps?: string[] }): RuleCandidate[] {
  const t = normalizeText(input.text);
  const today = input.today;
  if (!isRealDay(today)) throw new Error('invalid today');
  const out: RuleCandidate[] = [];
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let proposedNextStep: string | null = null;
  const nextLineText = lines.find((l) => NEXT_STEP_LINE_RE.test(l));
  const taskLine = lines.map((l) => TASK_LINE_RE.exec(l)).find(Boolean);
  const nextLine = nextLineText ? NEXT_STEP_LINE_RE.exec(nextLineText) : null;
  const rawNext = nextLine ? nextLine[1].trim() : null;
  const nextLineTooLong = rawNext !== null && rawNext.length > 500;

  if (input.canUpdateDeal) {
    const proposed: Record<string, unknown> = {};
    const base: Record<string, unknown> = {};
    const rules: string[] = [];
    if (rawNext) {
      // N13/D31/D39: never truncate a next step over 500 characters; skipping it is not a proposal.
      if (!nextLineTooLong && normalizeComparableText(rawNext) !== normalizeComparableText(String(input.deal.next_step ?? ''))) {
        proposed.next_step = rawNext; base.next_step = input.deal.next_step ?? ''; rules.push('next_step_line_v3');
        proposedNextStep = rawNext;
      }
    }
    // D4/D25/D31/D39: specific labels win. Generic 期限: is used only when there is no specific label and no task line.
    // The first applicable line decides even when it has no adoptable date; only then fall back to the selected next-step line.
    // A next-step line over 500 characters is not used as the due-date source (R5).
    const specificDueLine = lines.find((l) => SPECIFIC_DUE_LINE_RE.test(l));
    const genericDueLine = lines.find((l) => GENERIC_DUE_LINE_RE.test(l));
    const explicitDueLine = specificDueLine ?? (taskLine ? undefined : genericDueLine);
    const dueSourceLine = explicitDueLine ?? (nextLineTooLong ? undefined : nextLineText);
    let dueDate: string | null = null;
    if (dueSourceLine) {
      const candidates = extractLineDateCandidates(dueSourceLine, today);
      const ad = adoptDueDate(candidates[0], today, String(input.deal.next_step_due_date ?? ''));
      if (ad) dueDate = ad;
    }
    if (dueDate) { proposed.next_step_due_date = dueDate; base.next_step_due_date = input.deal.next_step_due_date ?? null; rules.push('next_step_due_date_v3'); }
    if (Object.keys(proposed).length > 0) {
      const fieldNames = DEAL_PROPOSAL_FIELDS.filter((f) => Object.hasOwn(proposed, f));
      out.push({ effectKind: 'deal.update', baseVersion: input.deal.version, baseValues: base, proposedValues: proposed, fieldNames, ruleIds: rules });
    }
  }

  if (input.canCreateTask) {
    if (taskLine) {
      const marker = (taskLine[1] ?? '').trim();
      // N13: own-property lookup prevents prototype names (e.g. "constructor") from becoming a task kind.
      const kindKey = normalizeText(marker).trim().toLowerCase();
      const kind: TaskKind = Object.hasOwn(TASK_KIND_MARKERS, kindKey) ? TASK_KIND_MARKERS[kindKey]! : 'todo';
      const rawTitle = taskLine[2].trim();
      let priority: TaskPriority = 'normal';
      const removalSpans: Array<[number, number]> = [];
      for (const pattern of [/【至急】/g, /優先度\s*[:：]\s*高/g]) {
        for (const m of rawTitle.matchAll(pattern)) {
          const start = m.index ?? 0; removalSpans.push([start, start + m[0].length]); priority = 'high';
        }
      }
      const candidates = extractLineDateCandidates(rawTitle, today);
      const first = candidates[0];
      let dueDate = adoptDueDate(first, today);
      let labelStart: number | null = null;
      if (first && dueDate) {
        const label = /(?:期限|締切|期日|due)\s*[:：]\s*$/i.exec(rawTitle.slice(0, first.index));
        if (label) {
          labelStart = first.index - label[0].length;
          const prev = labelStart > 0 ? rawTitle[labelStart - 1] : undefined;
          // R12/D39: only a standalone label such as "期限:" marks a task due date; a compound label such as "見積有効期限:" does not.
          if (prev !== undefined && !/[\s（(\[【「『、，,。]/.test(prev)) dueDate = null;
        }
      }
      const proposed: Record<string, unknown> = { title: '', kind, priority };
      if (first && dueDate) {
        proposed.due_date = dueDate;
        // D31: remove only an independent date token. An optional label directly before it (e.g. "期限:") is part of the removable span.
        const start = labelStart ?? first.index; const end = first.end;
        if (hasIndependentBoundary(rawTitle, start, end)) removalSpans.push([start, end]);
      }
      removalSpans.sort((a, b) => a[0] - b[0]);
      let title = ''; let pos = 0;
      for (const [start, end] of removalSpans) {
        if (start < pos) continue;
        title += rawTitle.slice(pos, start) + ' '; pos = end;
      }
      title = (title + rawTitle.slice(pos)).replace(/\s+/g, ' ').trim();
      const titleKey = normalizeComparableText(title);
      const currentKey = normalizeComparableText(String(input.deal.next_step ?? ''));
      // D3/D25: current next step, a newly proposed next step, or (when no new next step is proposed) a saved unexpired open next-step proposal.
      const pending = proposedNextStep === null ? (input.pendingNextSteps ?? []) : [];
      const overlapsNext = titleKey === currentKey
        || (proposedNextStep !== null && titleKey === normalizeComparableText(proposedNextStep))
        || pending.some((v) => titleKey === normalizeComparableText(String(v)));
      const validTask = title.length > 0 && title.length <= 150 && !overlapsNext;
      if (validTask) {
        proposed.title = title;
        const fieldNames = TASK_PROPOSAL_FIELDS.filter((f) => Object.hasOwn(proposed, f));
        out.push({ effectKind: 'task.create', baseVersion: input.deal.version, baseValues: {}, proposedValues: proposed, fieldNames, ruleIds: ['task_line_v3'] });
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
export function validateProposalValues(effectKind: ProposalEffectKind, rawValues: unknown, today: string, opts: { allowPastDates?: boolean } = {}): Record<string, unknown> {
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
      if (!opts.allowPastDates && obj.next_step_due_date < today) throw new HttpError(422, '次の一手の期限は今日以降の日付にしてください。', 'INVALID_VALUE');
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
    if (!opts.allowPastDates && obj.due_date < today) throw new HttpError(422, '期限は今日以降の日付にしてください。', 'INVALID_VALUE');
    out.due_date = obj.due_date;
  }
  return out;
}
