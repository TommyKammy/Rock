import type { Context, Hono } from 'hono';
import { createHash } from 'node:crypto';
import type { Db } from '@rock/db';
import { HttpError, type Ctx } from '../access.ts';
import { recordAudit, recordDenied } from '../audit.ts';
import { check } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { legacyMinutesAssistantEnabled } from '../features.ts';
import { readJson, requireId } from '../http.ts';
import { jsonError } from '../error-response.ts';
import { getDeal, updateDeal } from '../usecases.ts';
import { isUuid, only } from '../validation.ts';

/** D6/WP1 fixed error code returned when the legacy minutes assistant is stopped. */
export const LEGACY_ASSISTANT_DISABLED_CODE = 'LEGACY_ASSISTANT_DISABLED';

// Minutes -> proposed deal updates. Pure deterministic rules on this server; no external AI provider is called
// and the text is never persisted. A human must explicitly choose fields and apply them with the current version.
const FIELD_LIMIT = 5000;
const STAGE_LABEL: Record<string, string> = { contact: '初回接触', discovery: 'ヒアリング', proposal: '提案', negotiation: '交渉', won: '受注', lost: '失注' };
type Suggestion = { field: string; label: string; current: unknown; suggested: unknown; reason: string; confidence: number };

function norm(s: string): string { return s.normalize('NFKC'); }
function validDate(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1) return null;
  const dt = new Date(Date.UTC(y, m - 1, d)); if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return String(y).padStart(4, '0') + '-' + String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

function extractDateCandidates(text: string, today: string): { date: string; context: string; index: number }[] {
  const t = norm(text); const out: { date: string; context: string; index: number }[] = [];
  const todayDate = new Date(today + 'T00:00:00Z');
  const push = (index: number, date: string | null) => {
    if (!date) return;
    const ls = t.lastIndexOf('\n', index - 1) + 1; const le = t.indexOf('\n', index); out.push({ date, index, context: t.slice(ls, le < 0 ? t.length : le) });
  };
  const full = /(\d{4})\s*[\/\-年.]\s*(\d{1,2})\s*[\/\-月.]\s*(\d{1,2})\s*日?/g;
  for (const m of t.matchAll(full)) push(m.index ?? 0, validDate(Number(m[1]), Number(m[2]), Number(m[3])));
  const md = /(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
  for (const m of t.matchAll(md)) {
    const mo = Number(m[1]), d = Number(m[2]);
    let y = todayDate.getUTCFullYear();
    let date = validDate(y, mo, d);
    if (!date) continue;
    // A month/day already more than 31 days in the past is treated as next year's plan.
    if (new Date(date + 'T00:00:00Z').getTime() < todayDate.getTime() - 31 * 86400000) date = validDate(y + 1, mo, d);
    push(m.index ?? 0, date);
  }
  for (const [word, offset] of [['今日', 0], ['本日', 0], ['明日', 1], ['あした', 1], ['明後日', 2]] as const) {
    let from = 0; for (;;) { const i = t.indexOf(word, from); if (i < 0) break; from = i + word.length; const dt = new Date(todayDate.getTime() + offset * 86400000); push(i, dt.toISOString().slice(0, 10)); }
  }
  return out.sort((a, b) => a.index - b.index);
}

function detectStage(t: string): { stage: string; keyword: string } | null {
  const has = (re: RegExp) => { const m = t.match(re); return m ? m[0] : null; };
  const lost = has(/失注|見送り|不成立|解約|ご縁がなかった|今回は見送/);
  if (lost) return { stage: 'lost', keyword: lost };
  // Forecast wording ("受注予定", "受注見込み") is not a closed-won signal.
  const won = has(/受注(?!予定|見込|可能性)|契約締結|成約|発注(?!予定)|クローズ(?!予定)|契約が決/);
  if (won) return { stage: 'won', keyword: won };
  const neg = has(/交渉|条件折衝|値引き|契約条件|条件面/);
  if (neg) return { stage: 'negotiation', keyword: neg };
  const prop = has(/提案書|見積書?|提案(?!予定)|稟議/);
  if (prop) return { stage: 'proposal', keyword: prop };
  const disc = has(/ヒアリング|課題|懸念|要件|現状整理/);
  if (disc) return { stage: 'discovery', keyword: disc };
  return null;
}

function extractAmount(t: string, current: number): { amount: number; reason: string } | null {
  const re = /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(億円|万円|万|千円|円)/g;
  for (const m of t.matchAll(re)) {
    const start = m.index ?? 0; const context = t.slice(Math.max(0, start - 24), Math.min(t.length, start + m[0].length + 18));
    if (!/金額|見積|予算|契約|受注|ご提案|提案額|値上げ|値下げ|総額|単価/.test(context)) continue;
    const base = Number(m[1].replace(/,/g, '')) + (m[2] ? Number('0.' + m[2]) : 0);
    const unit = m[3]; const mult = unit === '億円' ? 100000000 : (unit === '万円' || unit === '万') ? 10000 : unit === '千円' ? 1000 : 1;
    const value = Math.round(base * mult);
    if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000_000) continue;
    if (value === current) continue;
    return { amount: value, reason: '「' + m[0] + '」の記載から金額を抽出しました。' };
  }
  return null;
}

function propose(deal: any, text: string, today: string, writable: Set<string>): Suggestion[] {
  const t = norm(text); const out: Suggestion[] = [];
  const consider = (field: string, label: string, current: unknown, suggested: unknown, reason: string, confidence: number) => {
    if (suggested === undefined || suggested === null || suggested === '' || suggested === current) return;
    const dbField: Record<string, string> = { nextStep: 'next_step', nextStepDueDate: 'next_step_due_date', lostReason: 'lost_reason', closeDate: 'close_date' };
    if (field !== 'nextStepDueDate' && !writable.has(field) && !writable.has(dbField[field] ?? '')) return;
    out.push({ field, label, current: current ?? '', suggested, reason, confidence });
  };
  const stage = detectStage(t);
  if (stage) consider('stage', 'ステージ', deal.stage, stage.stage, (deal.stage !== stage.stage ? 'ステージ「' + (STAGE_LABEL[deal.stage] ?? deal.stage) + '」→「' + STAGE_LABEL[stage.stage] + '」の手がかり「' + stage.keyword + '」が見つかりました。' : ''), 0.8);
  const lines = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const nextLine = lines.map((l) => /^(?:次回|次の一手|next\s*step|next|アクション|宿題|todo)\s*[:：\-]\s*(.+)$/i.exec(l)).find(Boolean);
  if (nextLine) consider('nextStep', '次の一手', deal.next_step, nextLine[1].trim().slice(0, 500), '「' + nextLine[0].slice(0, 24) + '…」の行を次の一手として抽出しました。', 0.85);
  const lostLine = lines.map((l) => /^(?:失注理由|見送り理由|理由)\s*[:：]\s*(.+)$/.exec(l)).find(Boolean);
  if (lostLine) consider('lostReason', '失注理由', deal.lost_reason ?? '', lostLine[1].trim().slice(0, 500), '議事録の失注理由の記載から抽出しました。', 0.85);
  for (const c of extractDateCandidates(t, today)) {
    const ctx = c.context;
    const close = /完了予定|クローズ予定|契約予定|契約日|受注予定|納品予定|締め切り|締切/.test(ctx);
    const due = /次回|次の一手|期限|までに|アクション|宿題|TODO|タスク|再訪|連絡予定|提出期限/.test(ctx);
    if (close && !due) consider('closeDate', '完了予定日', deal.close_date, c.date, '「' + ctx.trim().slice(0, 44) + '」の記載から完了予定日を抽出しました。', 0.7);
    else if (due) consider('nextStepDueDate', '次の一手の期限', deal.next_step_due_date ?? '', c.date, '「' + ctx.trim().slice(0, 44) + '」の記載から次の一手の期限を抽出しました。', 0.7);
    else if (close && due) consider('closeDate', '完了予定日', deal.close_date, c.date, '日付の近くに完了・期限の両方の表現があります。完了予定日として提案します。', 0.5);
  }
  const amt = extractAmount(t, Number(deal.amount ?? 0));
  if (amt) consider('amount', '金額', deal.amount, amt.amount, amt.reason, 0.65);
  // De-duplicate by field; keep the first (highest-priority) suggestion per field.
  const seen = new Set<string>(); return out.filter((s) => (seen.has(s.field) ? false : (seen.add(s.field), true)));
}

function parseBody(b: any): string {
  if (typeof b.text !== 'string') throw new HttpError(422, '議事録テキストを入力してください。');
  const text = b.text.trim();
  if (!text) throw new HttpError(422, '議事録テキストを入力してください。');
  if (text.length > FIELD_LIMIT) throw new HttpError(422, '議事録テキストは5000文字以内にしてください。');
  return text;
}
function fingerprintOf(suggestions: Suggestion[]): string { return createHash('sha256').update(JSON.stringify(suggestions)).digest('hex'); }

export function mountAssistant(app: Hono<AppEnv>, db: Db): void {
  // D6/WP1: a dedicated UI-facing state endpoint, separate from the saved-proposal availability/control APIs.
  app.get('/assistant/status', async (c) => c.json({ enabled: legacyMinutesAssistantEnabled() }));

  // Check the stop switch before reading or validating any request body. Body text never reaches audit or this module when stopped.
  const legacyBlocked = async (c: Context<AppEnv>): Promise<Response | null> => {
    if (legacyMinutesAssistantEnabled()) return null;
    const rawId = c.req.param('id') ?? '';
    await recordDenied(db, c.var.ctx, 'deal.assistant_blocked', 'deal', isUuid(rawId) ? rawId : '', { reason: LEGACY_ASSISTANT_DISABLED_CODE });
    return jsonError(c, 410, '旧議事録アシスタントは停止しています。', LEGACY_ASSISTANT_DISABLED_CODE);
  };

  app.post('/deals/:id/assistant/suggestions', async (c) => {
    const blocked = await legacyBlocked(c); if (blocked) return blocked;
    const ctx = c.var.ctx; const id = requireId(c.req.param('id'), '商談');
    const b = only(await readJson(c), ['text']); const text = parseBody(b);
    const deal = await getDeal(db, ctx, id) as any;
    const today = (await db.read((q) => q('select current_date::text as d'))).rows[0].d as string;
    const decision = check(ctx, 'Deal', 'update');
    const writable = new Set(decision.allow ? decision.fields.map(String) : []);
    writable.add('nextStepDueDate'); // host metadata validated by updateDeal, same as manual edits
    const suggestions = propose(deal, text, today, writable);
    await db.write(async (q) => { await recordAudit(q, ctx, { action: 'deal.assistant_suggested', objectType: 'deal', objectId: id, detail: { source: 'rules-v1', fields: suggestions.map((s) => s.field), count: suggestions.length } }); });
    return c.json({ source: 'rules-v1', dealId: id, version: deal.version, generatedAt: new Date().toISOString(), suggestions, fingerprint: fingerprintOf(suggestions), notice: 'この更新案はサーバー内のルールで作成しました。外部のAIサービスへ議事録は送信していません。内容を確認し、必要な項目だけを選んで適用してください。' });
  });

  app.post('/deals/:id/assistant/apply', async (c) => {
    const blocked = await legacyBlocked(c); if (blocked) return blocked;
    const ctx = c.var.ctx; const id = requireId(c.req.param('id'), '商談');
    const b = only(await readJson(c), ['version', 'text', 'accept', 'fingerprint']);
    if (typeof b.version !== 'number' || !Number.isInteger(b.version) || b.version < 1) throw new HttpError(422, 'versionを指定してください。');
    const text = parseBody(b);
    if (typeof b.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(b.fingerprint)) throw new HttpError(422, '更新案を作成し直してから適用してください（fingerprintが必要です）。');
    if (!Array.isArray(b.accept) || b.accept.length === 0 || b.accept.length > 10) throw new HttpError(422, '適用する項目を1つ以上指定してください。');
    const deal = await getDeal(db, ctx, id) as any;
    if (deal.version !== b.version) throw new HttpError(409, '古い版です。ほかの人が先に更新しました。最新の内容を読み直してください。');
    const today = (await db.read((q) => q('select current_date::text as d'))).rows[0].d as string;
    const decision = check(ctx, 'Deal', 'update');
    const writable = new Set(decision.allow ? decision.fields.map(String) : []); writable.add('nextStepDueDate');
    const suggestions = propose(deal, text, today, writable);
    if (fingerprintOf(suggestions) !== b.fingerprint) throw new HttpError(409, '表示した更新案と内容が一致しません。議事録を確認して更新案を作成し直してください。');
    const accepted = Array.from(new Set(b.accept.map(String)));
    for (const field of accepted) if (!suggestions.some((s) => s.field === field)) throw new HttpError(422, '選択された項目「' + field.slice(0, 40) + '」に適用できる更新案がありません。');
    const map: Record<string, string> = { stage: 'stage', amount: 'amount', closeDate: 'closeDate', nextStep: 'nextStep', nextStepDueDate: 'nextStepDueDate', lostReason: 'lostReason' };
    const patch: Record<string, unknown> = { version: b.version };
    const applied: string[] = [];
    for (const s of suggestions) if (accepted.includes(s.field)) { patch[map[s.field]] = s.suggested; applied.push(s.field); }
    try {
      const updated = await updateDeal(db, ctx, id, patch);
      return c.json({ applied, deal: updated });
    } catch (e) {
      if (e instanceof HttpError && e.status === 422 && typeof patch.stage === 'string' && patch.stage === 'lost') throw new HttpError(422, '失注へ変更するには失注理由が必要です。議事録に「失注理由: ...」を記載して再実行してください。');
      throw e;
    }
  });
}
