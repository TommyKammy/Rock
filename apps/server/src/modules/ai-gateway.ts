import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, assertAdmin } from '../access.ts';
import { recordAudit, recordDenied, type AuditEntry } from '../audit.ts';
import { readJson } from '../http.ts';
import { only } from '../validation.ts';
import { isProduction } from '../runtime-config.ts';
import { isLoopbackHostname, isPrivateHostname } from '../host-policy.ts';

// Admin-only LiteLLM gateway settings. Rock stores only the tenant's gateway URL, encrypted admin key and optional
// monthly budget; models, virtual keys and spend logs live in LiteLLM (or the bundled local compatible API).
const DEFAULT_REMOTE_TIMEOUT_MS = 8_000;
const remoteTimeoutMs = (): number => { const raw = Number(process.env.ROCK_AI_REMOTE_TIMEOUT_MS); return Number.isFinite(raw) && raw >= 100 && raw <= 30_000 ? raw : DEFAULT_REMOTE_TIMEOUT_MS; };
const MAX_REMOTE_BYTES = 2_000_000;
const KEY_DURATIONS = new Set(['1d', '7d', '30d', '90d', '1mo']);
type SettingsRow = {
  tenant_id: string; base_url: string; admin_key_cipher: string | null; admin_key_last4: string | null;
  monthly_budget_usd: string | number | null; updated_at: string; updated_by: string | null; updated_by_name?: string | null;
  assistant_model: string | null; assistant_key_cipher: string | null; assistant_key_token_cipher: string | null;
  assistant_key_last4: string | null; assistant_key_alias: string | null; assistant_key_created_at: string | null;
  assistant_updated_at: string | null; assistant_updated_by_name?: string | null;
};
type GatewayConfig = { baseUrl: string; adminKey: string | null; monthlyBudgetUsd: number | null };
export type AssistantRuntime = { baseUrl: string; model: string; virtualKey: string };
export type AssistantView = { configured: boolean; available: boolean; model: string | null; keyLast4: string | null; keyAlias: string | null; createdAt: string | null; updatedAt: string | null; updatedBy: string | null; error: string | null };
type ModelRow = { id: string; name: string; providerModel: string; provider: string };
type KeyRow = { token: string; alias: string; keyPrefix: string; models: string[]; spendUsd: number; maxBudgetUsd: number | null; budgetDuration: string | null; expiresAt: string | null; createdAt: string | null; rpmLimit: number | null; tpmLimit: number | null; status: 'active' | 'expired' | 'blocked' };
type UsageLogRow = { id: string; createdAt: string; model: string; keyToken: string; keyAlias: string; spendUsd: number; promptTokens: number; completionTokens: number; tokens: number };

const round = (n: number, digits = 6) => { const p = 10 ** digits; return Math.round((n + Number.EPSILON) * p) / p; };
const numberOr0 = (v: unknown) => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : 0; };
const optionalNumber = (v: unknown): number | null => { if (v === null || v === undefined) return null; const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : null; };
const isoOrNull = (v: unknown): string | null => { if (v === null || v === undefined || v === '') return null; if (typeof v === 'number' && Number.isFinite(v)) return new Date(v > 1e12 ? v : v * 1000).toISOString(); if (typeof v !== 'string') return null; const raw = v.trim(); const naive = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(raw); const t = naive ? Date.parse(raw.replace(' ', 'T') + 'Z') : Date.parse(raw); return Number.isNaN(t) ? null : new Date(t).toISOString(); };

let cachedEncryptionKey: { raw: string; key: Buffer } | null = null;
function encryptionKey(): Buffer {
  const raw = process.env.ROCK_AI_ENCRYPTION_KEY?.trim();
  if (raw) {
    if (raw.length < 16) throw new HttpError(503, 'ROCK_AI_ENCRYPTION_KEY は16文字以上にしてください。');
    if (cachedEncryptionKey?.raw === raw) return cachedEncryptionKey.key;
    const key = scryptSync(raw, 'rock-ai-gateway-v1', 32);
    cachedEncryptionKey = { raw, key };
    return key;
  }
  if (isProduction()) throw new HttpError(503, 'AIゲートウェイの暗号化キー（ROCK_AI_ENCRYPTION_KEY）が設定されていません。');
  const fallback = 'rock-local-development-ai-key';
  if (cachedEncryptionKey?.raw === fallback) return cachedEncryptionKey.key;
  const key = scryptSync(fallback, 'rock-ai-gateway-v1', 32);
  cachedEncryptionKey = { raw: fallback, key };
  return key;
}
function encryptSecret(plain: string): string {
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}
function decryptSecret(blob: string, label = '管理者キー'): string {
  try {
    const [version, iv, tag, ct] = blob.split('.'); if (version !== 'v1' || !iv || !tag || !ct) throw new Error('bad format');
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(500, '保存された' + label + 'を復号できませんでした。暗号化キーの設定を確認してください。'); }
}

function gatewayAllowedHosts(): string[] {
  return (process.env.ROCK_AI_ALLOWED_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}
function gatewayHostAllowlisted(parsed: URL): boolean {
  const host = parsed.host.toLowerCase(); const hostname = parsed.hostname.toLowerCase(); const bare = hostname.replace(/^\[|\]$/g, '');
  return gatewayAllowedHosts().some((entry) => { const clean = entry.replace(/^\[|\]$/g, ''); return clean === host || clean === hostname || clean === bare; });
}
function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(422, 'LiteLLMのベースURLを入力してください。');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) throw new HttpError(422, 'LiteLLMのベースURLは1〜512文字で入力してください。');
  let parsed: URL; try { parsed = new URL(trimmed); } catch { throw new HttpError(422, 'LiteLLMのベースURLの形式が正しくありません。'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new HttpError(422, 'LiteLLMのベースURLは http:// または https:// で指定してください。');
  if (parsed.username || parsed.password) throw new HttpError(422, 'LiteLLMのベースURLにユーザー情報を含めないでください。');
  if (parsed.search || parsed.hash) throw new HttpError(422, 'LiteLLMのベースURLにクエリやフラグメントを含めないでください。');
  if (!parsed.hostname) throw new HttpError(422, 'LiteLLMのベースURLのホスト名が正しくありません。');
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) throw new HttpError(422, 'LiteLLMのベースURLで http:// を使えるのは localhost / 127.0.0.1 / ::1 のみです。その他のホストは https:// で指定してください。');
  if (isProduction() && isPrivateHostname(parsed.hostname) && !gatewayHostAllowlisted(parsed)) throw new HttpError(422, '本番構成では内部ホストのAIゲートウェイに接続できません。ROCK_AI_ALLOWED_HOSTS に接続先ホストを明示してください。');
  return trimmed.replace(/\/+$/, '');
}
function parseBudget(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1_000_000) throw new HttpError(422, '月間予算は0〜1,000,000 USDの数値で入力してください。');
  return round(raw, 4);
}
function parseOptionalPositiveInt(raw: unknown, label: string, max: number): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > max) throw new HttpError(422, label + 'が正しくありません。');
  return raw;
}

async function requireAdmin(db: Db, ctx: Ctx, action: string): Promise<void> {
  if (ctx.isAdmin) return;
  await recordDenied(db, ctx, action, 'ai_gateway', '', { reason: 'NOT_ADMIN' });
  assertAdmin(ctx);
}

function settingsView(row: SettingsRow) {
  return { baseUrl: row.base_url, hasAdminKey: Boolean(row.admin_key_cipher), adminKeyLast4: row.admin_key_last4, monthlyBudgetUsd: row.monthly_budget_usd === null ? null : Number(row.monthly_budget_usd), updatedAt: row.updated_at, updatedBy: row.updated_by_name ?? null };
}

function hasAssistantKey(row: SettingsRow | null | undefined): boolean {
  return Boolean(row && (row.assistant_key_cipher || row.assistant_key_token_cipher));
}

/** Admin-facing status of the Rock assistant. Never includes ciphertext, token, or plaintext key material. */
function assistantView(row: SettingsRow | null | undefined, options: { adminKeyError?: string | null; keys?: KeyRow[] | null; keysTruncated?: boolean; gatewayError?: string | null; models?: ModelRow[] | null } = {}): AssistantView {
  const rawCipher = row?.assistant_key_cipher ?? null;
  const configured = Boolean(row?.assistant_model && rawCipher);
  const base: AssistantView = {
    configured, available: false, model: row?.assistant_model ?? null, keyLast4: row?.assistant_key_last4 ?? null,
    keyAlias: row?.assistant_key_alias ?? null, createdAt: row?.assistant_key_created_at ?? null,
    updatedAt: row?.assistant_updated_at ?? null, updatedBy: row?.assistant_updated_by_name ?? null, error: null,
  };
  if (!configured || !row || !rawCipher) return base;
  if (options.adminKeyError) return { ...base, error: options.adminKeyError + ' 接続設定から管理者キーを再入力して保存してください。' };
  if (!row?.admin_key_cipher) return { ...base, error: 'LiteLLMの管理者キーが設定されていません。' };
  try {
    decryptSecret(rawCipher, 'AIアシスタント用キー');
    if (row.assistant_key_token_cipher) decryptSecret(row.assistant_key_token_cipher, 'AIアシスタント用キー');
  } catch {
    return { ...base, error: '保存されたAIアシスタント用キーを復号できませんでした。暗号化キーの設定を確認し、キーを再発行してください。' };
  }
  if (options.gatewayError) return { ...base, error: 'LiteLLMの状態を確認できないため、AIアシスタントの利用可否を確認できません。接続設定を確認してください。' };
  if (options.models && !options.models.some((m) => m.name === row.assistant_model)) return { ...base, error: '設定されたモデルがLiteLLMに見つかりません。モデルを選び直すか、キーを再発行してください。' };
  if (options.keys && !options.keysTruncated) {
    const found = options.keys.find((k) => k.alias === row.assistant_key_alias);
    if (!found) return { ...base, error: 'Rock専用の仮想キーがLiteLLMに見つかりません。キーを再発行してください。' };
    if (found.status !== 'active') return { ...base, error: 'Rock専用の仮想キーが無効または期限切れです。キーを再発行してください。' };
  }
  return { ...base, available: true };
}

const EMPTY_ASSISTANT = (): AssistantView => assistantView(null);

async function readConfig(db: Db, ctx: Ctx): Promise<{ row: SettingsRow | null; config: GatewayConfig | null; adminKeyError: string | null }> {
  return db.read(async (q) => {
    const row = (await q('select s.*, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1', [ctx.tenantId])).rows[0] as SettingsRow | undefined;
    if (!row) return { row: null, config: null, adminKeyError: null };
    let adminKey: string | null = null; let adminKeyError: string | null = null;
    if (row.admin_key_cipher) {
      try { adminKey = decryptSecret(row.admin_key_cipher); }
      catch (e) { adminKeyError = e instanceof Error ? e.message : '保存された管理者キーを復号できませんでした。管理者キーを再入力してください。'; }
    }
    const config: GatewayConfig = { baseUrl: row.base_url, adminKey, monthlyBudgetUsd: row.monthly_budget_usd === null ? null : Number(row.monthly_budget_usd) };
    return { row, config, adminKeyError };
  });
}

/** Reads a fetch response body up to maxBytes without buffering an unbounded upstream response. */
async function readTextLimited(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) { const text = await res.text(); if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new HttpError(502, 'LiteLLMの応答が大きすぎます。'); return text; }
  const reader = res.body.getReader(); const chunks: Uint8Array[] = []; let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break; if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) { await reader.cancel().catch(() => undefined); throw new HttpError(502, 'LiteLLMの応答が大きすぎます。'); }
      chunks.push(value);
    }
  } finally { try { reader.releaseLock(); } catch { /* already released */ } }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

async function remoteFetch<T = unknown>(config: GatewayConfig, method: string, path: string, body?: unknown): Promise<T> {
  if (!config.adminKey) throw new HttpError(409, 'LiteLLMの管理者キーが設定されていません。');
  let baseUrl: string;
  try { baseUrl = normalizeBaseUrl(config.baseUrl); }
  catch { throw new HttpError(503, 'LiteLLMの接続先URLが現在のポリシーで許可されていません。接続設定を確認してください。'); }
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), remoteTimeoutMs());
  try {
    const res = await fetch(baseUrl + path, {
      method, redirect: 'manual', signal: ac.signal,
      headers: { authorization: 'Bearer ' + config.adminKey, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status >= 300 && res.status < 400) { await res.body?.cancel().catch(() => undefined); throw new HttpError(502, 'LiteLLMがリダイレクトを返しました。接続先URLを確認してください。'); }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 401 || res.status === 403) throw new HttpError(502, 'LiteLLMの認証に失敗しました。管理者キーを確認してください。');
      if (res.status === 404) throw new HttpError(404, 'LiteLLMのAPIエンドポイントまたは対象リソースが見つかりません。接続先URLと対象を確認してください。');
      if (res.status === 429) throw new HttpError(429, 'LiteLLMのレート制限または予算上限に達しました。');
      if (res.status === 400 || res.status === 409 || res.status === 422) throw new HttpError(422, 'LiteLLMがリクエストを拒否しました（HTTP ' + res.status + '）。入力内容やキー名の重複を確認してください。');
      throw new HttpError(502, 'LiteLLMがエラーを返しました（HTTP ' + res.status + '）。');
    }
    const text = await readTextLimited(res, MAX_REMOTE_BYTES);
    try { return (text ? JSON.parse(text) : {}) as T; } catch { throw new HttpError(502, 'LiteLLMの応答を読み取れませんでした。'); }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if ((e as { name?: string }).name === 'AbortError') throw new HttpError(504, 'LiteLLMへの接続がタイムアウトしました。');
    throw new HttpError(503, 'LiteLLMに接続できませんでした。接続先URLとネットワークを確認してください。');
  } finally { clearTimeout(timer); }
}

async function tryRun<T>(fn: () => Promise<T>): Promise<{ ok: true; data: T; ms: number } | { ok: false; error: string; ms: number }> {
  const started = Date.now();
  try { return { ok: true, data: await fn(), ms: Date.now() - started }; }
  catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'LiteLLMとの通信に失敗しました。', ms: Date.now() - started }; }
}

async function loadModels(config: GatewayConfig): Promise<ModelRow[]> {
  let payload: { data?: unknown[] };
  try { payload = await remoteFetch<{ data?: unknown[] }>(config, 'GET', '/model/info'); }
  catch (e) {
    if (e instanceof HttpError && e.status === 404) payload = await remoteFetch<{ data?: unknown[] }>(config, 'GET', '/models');
    else throw e;
  }
  const raw = Array.isArray(payload.data) ? payload.data : [];
  const out: ModelRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue; const m = item as Record<string, any>;
    const name = typeof m.model_name === 'string' ? m.model_name : typeof m.id === 'string' ? m.id : '';
    if (!name) continue;
    const providerModel = typeof m.litellm_params?.model === 'string' ? m.litellm_params.model : typeof m.model_info?.base_model === 'string' ? m.model_info.base_model : name;
    out.push({ id: typeof m.model_info?.id === 'string' ? m.model_info.id : name, name, providerModel, provider: providerModel.includes('/') ? providerModel.split('/')[0] : 'litellm' });
  }
  return out;
}

const KEY_PAGE_SIZE = 100;
const MAX_KEY_PAGES = 20; // up to 2,000 keys

function normalizeKey(k: Record<string, any>, fallbackToken: string): KeyRow | null {
  const token = typeof k.token === 'string' ? k.token : typeof k.key_hash === 'string' ? k.key_hash : fallbackToken;
  if (!token) return null;
  const expiresAt = isoOrNull(k.expires ?? k.expires_at);
  const models = Array.isArray(k.models) ? k.models.filter((x: unknown): x is string => typeof x === 'string') : [];
  const alias = typeof k.key_alias === 'string' && k.key_alias ? k.key_alias : typeof k.metadata?.alias === 'string' ? k.metadata.alias : '（名称なし）';
  // LiteLLM's list response has no key_prefix; key_name is the abbreviated key (e.g. sk-...abcd).
  const keyHint = typeof k.key_prefix === 'string' && k.key_prefix ? k.key_prefix : typeof k.key_name === 'string' && k.key_name ? k.key_name : '…' + token.slice(-4);
  const status: KeyRow['status'] = k.blocked === true ? 'blocked' : expiresAt && Date.parse(expiresAt) <= Date.now() ? 'expired' : 'active';
  return {
    token, alias, keyPrefix: keyHint, models,
    spendUsd: round(numberOr0(k.spend ?? k.spend_usd)), maxBudgetUsd: optionalNumber(k.max_budget ?? k.max_budget_usd),
    budgetDuration: typeof k.budget_duration === 'string' ? k.budget_duration : null, expiresAt,
    createdAt: isoOrNull(k.created_at ?? k.createdAt), rpmLimit: optionalNumber(k.rpm_limit), tpmLimit: optionalNumber(k.tpm_limit), status,
  };
}

async function loadKeys(config: GatewayConfig): Promise<{ keys: KeyRow[]; truncated: boolean; limit: number }> {
  const out: KeyRow[] = []; let page = 1; let totalPages = 1;
  while (page <= totalPages && page <= MAX_KEY_PAGES) {
    const payload = await remoteFetch<{ keys?: unknown[]; total_pages?: number; total_count?: number }>(config, 'GET', '/key/list?return_full_object=true&page=' + page + '&size=' + KEY_PAGE_SIZE);
    const raw = Array.isArray(payload?.keys) ? payload.keys : [];
    for (const item of raw) {
      if (typeof item === 'string') { if (item) out.push({ token: item, alias: '（名称なし）', keyPrefix: '…' + item.slice(-4), models: [], spendUsd: 0, maxBudgetUsd: null, budgetDuration: null, expiresAt: null, createdAt: null, rpmLimit: null, tpmLimit: null, status: 'active' }); continue; }
      if (!item || typeof item !== 'object') continue; const k = normalizeKey(item as Record<string, any>, ''); if (k) out.push(k);
    }
    const reportedPages = typeof payload?.total_pages === 'number' ? payload.total_pages : typeof payload?.total_count === 'number' ? Math.ceil(payload.total_count / KEY_PAGE_SIZE) : page;
    totalPages = Math.max(page, reportedPages);
    if (raw.length === 0) break;
    page += 1;
  }
  return { keys: out.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')), truncated: totalPages > MAX_KEY_PAGES, limit: MAX_KEY_PAGES * KEY_PAGE_SIZE };
}

const MAX_USAGE_LOGS = 2000;
const USAGE_PAGE_SIZE = 100;

function emptyUsage(monthlyBudgetUsd: number | null) {
  const now = new Date(); const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  return { periodStart: start, periodEnd: now.toISOString(), totalSpendUsd: 0, totalRequests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, monthlyBudgetUsd, budgetRemainingUsd: monthlyBudgetUsd === null ? null : round(monthlyBudgetUsd, 4), budgetUsedPct: monthlyBudgetUsd === null ? null : 0, overBudget: false, truncated: false, logLimit: MAX_USAGE_LOGS, budgetReliable: true, requestsCapped: false, byModel: [] as { model: string; requests: number; spendUsd: number; tokens: number }[], byKey: [] as { token: string; alias: string; requests: number; spendUsd: number; tokens: number }[], logs: [] as UsageLogRow[] };
}

/**
 * Reads this month's individual usage rows from LiteLLM's paginated /spend/logs/v2 contract.
 * When the log limit truncates the detail rows, the legacy /spend/logs daily summary (default summarize=true)
 * supplies authoritative spend totals for budget detection; token/request breakdown remains partial.
 */
async function loadUsage(config: GatewayConfig, keys: KeyRow[]) {
  const now = new Date(); const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const fmtUtc = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
  const startParam = fmtUtc(monthStart); const endParam = fmtUtc(new Date(now.getTime() + 1000));
  const monthStartDate = monthStart.toISOString().slice(0, 10); const todayDate = now.toISOString().slice(0, 10);
  const rawLogs: unknown[] = []; let page = 1; let totalPages = 1; let upstreamTotal = 0; let truncated = false; let requestsCapped = false;
  while (page <= totalPages && page <= MAX_USAGE_LOGS / USAGE_PAGE_SIZE) {
    const payload = await remoteFetch<any>(config, 'GET', '/spend/logs/v2?start_date=' + encodeURIComponent(startParam) + '&end_date=' + encodeURIComponent(endParam) + '&page=' + page + '&page_size=' + USAGE_PAGE_SIZE + '&sort_by=startTime&sort_order=desc');
    if (Array.isArray(payload?.data)) {
      rawLogs.push(...payload.data); upstreamTotal = Math.max(0, Math.round(numberOr0(payload.total)));
      if (payload.total_is_capped === true || payload.totalIsCapped === true) requestsCapped = true;
      totalPages = payload.total_pages !== undefined ? Math.max(0, Math.round(numberOr0(payload.total_pages))) : Math.ceil(upstreamTotal / USAGE_PAGE_SIZE);
    } else if (Array.isArray(payload)) {
      rawLogs.push(...payload); upstreamTotal = rawLogs.length; totalPages = 1;
    } else {
      throw new HttpError(502, 'LiteLLMの利用ログ応答の形式が正しくありません（/spend/logs/v2 は data 配列を返す必要があります）。');
    }
    if (payload?.data && payload.data.length === 0) break;
    page += 1;
  }
  if (totalPages > page - 1 || rawLogs.length < upstreamTotal) truncated = true;
  const aliasByToken = new Map(keys.map((k) => [k.token, k.alias]));
  // Pages are fetched newest-first; logs written during fetching can shift page boundaries and repeat a row. Deduplicate by request id.
  const seen = new Map<string, UsageLogRow>();
  for (const item of rawLogs) {
    if (!item || typeof item !== 'object') continue; const l = item as Record<string, any>;
    const createdAt = isoOrNull(l.startTime ?? l.start_time ?? l.createdAt ?? l.created_at) ?? new Date().toISOString();
    if (Date.parse(createdAt) < monthStart.getTime()) continue;
    const prompt = Math.max(0, Math.round(numberOr0(l.prompt_tokens ?? l.promptTokens))); const completion = Math.max(0, Math.round(numberOr0(l.completion_tokens ?? l.completionTokens)));
    const tokens = Math.max(0, Math.round(numberOr0(l.total_tokens ?? l.totalTokens ?? prompt + completion)));
    const keyToken = String(l.api_key ?? l.key_token ?? l.token ?? ''); const spend = round(Math.max(0, numberOr0(l.spend ?? l.spend_usd)));
    const model = String(l.model ?? l.model_name ?? 'unknown');
    const rawId = l.request_id ?? l.requestId ?? l.id;
    const id = rawId !== undefined && rawId !== null && String(rawId) !== '' ? String(rawId) : [createdAt, keyToken, model, prompt, completion, spend].join(':');
    if (seen.has(id)) continue;
    seen.set(id, { id, createdAt, model, keyToken, keyAlias: keyToken ? (aliasByToken.get(keyToken) ?? '…' + keyToken.slice(-6)) : '管理者', spendUsd: spend, promptTokens: prompt, completionTokens: completion, tokens });
  }
  const logs = [...seen.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const byModelMap = new Map<string, { model: string; requests: number; spendUsd: number; tokens: number }>(); const byKeyMap = new Map<string, { token: string; alias: string; requests: number; spendUsd: number; tokens: number }>();
  for (const l of logs) {
    const m = byModelMap.get(l.model) ?? { model: l.model, requests: 0, spendUsd: 0, tokens: 0 }; m.requests += 1; m.spendUsd = round(m.spendUsd + l.spendUsd); m.tokens += l.tokens; byModelMap.set(l.model, m);
    const k = byKeyMap.get(l.keyToken) ?? { token: l.keyToken, alias: l.keyAlias, requests: 0, spendUsd: 0, tokens: 0 }; k.requests += 1; k.spendUsd = round(k.spendUsd + l.spendUsd); k.tokens += l.tokens; byKeyMap.set(l.keyToken, k);
  }
  let totalSpendUsd = round(logs.reduce((a, l) => a + l.spendUsd, 0));
  let budgetReliable = true;
  if (truncated) {
    try {
      // LiteLLM v1 with both dates returns daily aggregate rows by default; unlike v2 it is not capped by recent log rows.
      const summary = await remoteFetch<any>(config, 'GET', '/spend/logs?start_date=' + monthStartDate + '&end_date=' + todayDate);
      const rows = Array.isArray(summary) ? summary : Array.isArray(summary?.data) ? summary.data : null;
      if (!rows) throw new HttpError(502, 'LiteLLMの日別利用集計の形式が正しくありません。');
      let summarySpend = 0; const modelSpend = new Map<string, number>(); const keySpend = new Map<string, number>();
      for (const item of rows) {
        if (!item || typeof item !== 'object') continue; const r = item as Record<string, any>;
        summarySpend += Math.max(0, numberOr0(r.spend));
        if (r.models && typeof r.models === 'object') for (const [model, value] of Object.entries(r.models)) { const n = Math.max(0, numberOr0(value)); if (n > 0) modelSpend.set(model, (modelSpend.get(model) ?? 0) + n); }
        for (const [k, v] of Object.entries(r)) {
          if (k === 'startTime' || k === 'spend' || k === 'users' || k === 'models') continue;
          const n = Math.max(0, numberOr0(v)); if (n > 0) keySpend.set(k, (keySpend.get(k) ?? 0) + n);
        }
      }
      // Older LiteLLM versions may treat end_date differently; never report less than the detail rows already fetched.
      totalSpendUsd = round(Math.max(summarySpend, totalSpendUsd));
      for (const [model, spend] of modelSpend) { const entry = byModelMap.get(model) ?? { model, requests: 0, spendUsd: 0, tokens: 0 }; entry.spendUsd = round(Math.max(spend, entry.spendUsd)); byModelMap.set(model, entry); }
      for (const [token, spend] of keySpend) { const entry = byKeyMap.get(token) ?? { token, alias: aliasByToken.get(token) ?? '…' + token.slice(-6), requests: 0, spendUsd: 0, tokens: 0 }; entry.spendUsd = round(Math.max(spend, entry.spendUsd)); byKeyMap.set(token, entry); }
    } catch { budgetReliable = false; }
  }
  const budget = config.monthlyBudgetUsd;
  return {
    periodStart: monthStart.toISOString(), periodEnd: now.toISOString(), totalSpendUsd, totalRequests: truncated ? upstreamTotal : logs.length,
    promptTokens: logs.reduce((a, l) => a + l.promptTokens, 0), completionTokens: logs.reduce((a, l) => a + l.completionTokens, 0), totalTokens: logs.reduce((a, l) => a + l.tokens, 0),
    monthlyBudgetUsd: budget,
    budgetRemainingUsd: budget === null || !budgetReliable ? null : round(budget - totalSpendUsd, 4),
    budgetUsedPct: budget === null || !budgetReliable ? null : budget === 0 ? (totalSpendUsd > 0 ? 100 : 0) : round((totalSpendUsd / budget) * 100, 4),
    overBudget: budget !== null && budgetReliable && totalSpendUsd > budget,
    truncated, logLimit: MAX_USAGE_LOGS, budgetReliable, requestsCapped,
    byModel: [...byModelMap.values()].sort((a, b) => b.spendUsd - a.spendUsd), byKey: [...byKeyMap.values()].sort((a, b) => b.spendUsd - a.spendUsd), logs: logs.slice(0, 50),
  };
}

function parseKeyBudget(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1_000_000) throw new HttpError(422, 'キーの最大予算は0〜1,000,000 USDの数値で入力してください。');
  if (raw > 0 && raw < 0.000001) throw new HttpError(422, 'キーの最大予算は0.000001 USD以上で入力してください。');
  return round(raw, 6);
}

async function bestEffortAudit(db: Db, ctx: Ctx, entry: AuditEntry): Promise<void> {
  try { await db.write((q) => recordAudit(q, ctx, entry)); }
  catch (e) { console.error('ai gateway audit write failed:', (e as Error).message); }
}

async function buildOverview(db: Db, ctx: Ctx) {
  const { row, config, adminKeyError } = await readConfig(db, ctx);
  const checkedAt = new Date().toISOString();
  const budgets = config?.monthlyBudgetUsd ?? null;
  if (!row || !config) {
    return { configured: false, settings: { baseUrl: '', hasAdminKey: false, adminKeyLast4: null, monthlyBudgetUsd: null, updatedAt: null, updatedBy: null }, connection: { connected: false, latencyMs: null, error: null, checkedAt }, models: [] as ModelRow[], keys: [] as KeyRow[], keysTruncated: false, keyLimit: KEY_PAGE_SIZE * MAX_KEY_PAGES, usage: emptyUsage(null), assistant: EMPTY_ASSISTANT(), errors: {} as Record<string, string> };
  }
  const settings = settingsView(row); const errors: Record<string, string> = {};
  if (adminKeyError) {
    return { configured: true, settings, connection: { connected: false, latencyMs: null, error: adminKeyError + ' 接続設定から管理者キーを再入力して保存してください。', checkedAt }, models: [], keys: [], keysTruncated: false, keyLimit: KEY_PAGE_SIZE * MAX_KEY_PAGES, usage: emptyUsage(budgets), assistant: assistantView(row, { adminKeyError }), errors };
  }
  if (!config.adminKey) {
    return { configured: true, settings, connection: { connected: false, latencyMs: null, error: 'LiteLLMの管理者キーが設定されていません。', checkedAt }, models: [], keys: [], usage: emptyUsage(budgets), assistant: assistantView(row), errors };
  }
  const [modelsAttempt, keysAttempt] = await Promise.all([tryRun(() => loadModels(config)), tryRun(() => loadKeys(config))]);
  if (!modelsAttempt.ok) errors.models = modelsAttempt.error;
  if (!keysAttempt.ok) errors.keys = keysAttempt.error;
  const keyList = keysAttempt.ok ? keysAttempt.data : { keys: [] as KeyRow[], truncated: false, limit: KEY_PAGE_SIZE * MAX_KEY_PAGES };
  const keys = keyList.keys;
  const usageAttempt = await tryRun(() => loadUsage(config, keys));
  if (!usageAttempt.ok) errors.usage = usageAttempt.error;
  return {
    configured: true, settings,
    connection: { connected: modelsAttempt.ok, latencyMs: modelsAttempt.ms, error: modelsAttempt.ok ? null : modelsAttempt.error, checkedAt },
    models: modelsAttempt.ok ? modelsAttempt.data : [], keys, keysTruncated: keyList.truncated, keyLimit: keyList.limit, usage: usageAttempt.ok ? usageAttempt.data : emptyUsage(budgets), errors,
    assistant: assistantView(row, {
      keys: keysAttempt.ok ? keys : null, keysTruncated: keyList.truncated,
      models: modelsAttempt.ok ? modelsAttempt.data : null,
      gatewayError: keysAttempt.ok && modelsAttempt.ok ? null : 'gateway_unavailable',
    }),
  };
}

async function requireGateway(db: Db, ctx: Ctx): Promise<GatewayConfig> {
  const { row, config, adminKeyError } = await readConfig(db, ctx);
  if (!row || !config) throw new HttpError(409, '先にLiteLLMの接続設定を保存してください。');
  if (adminKeyError) throw new HttpError(503, adminKeyError + ' 接続設定から管理者キーを再入力して保存してください。');
  if (!config.adminKey) throw new HttpError(409, 'LiteLLMの管理者キーを設定してください。');
  return config;
}

/**
 * Resolves the server-side runtime for Rock's read-only AI assistant. Regular users never receive key material or
 * upstream error details; admins get the detailed status in the AI gateway overview instead.
 */
export async function loadAssistantRuntime(db: Db, ctx: Ctx): Promise<{ ok: true; runtime: AssistantRuntime } | { ok: false; reason: 'not_configured' | 'unavailable' }> {
  return db.read(async (q) => {
    const row = (await q('select s.* from rock.ai_gateway_settings s where s.tenant_id = $1', [ctx.tenantId])).rows[0] as SettingsRow | undefined;
    if (!row || !row.assistant_model || !hasAssistantKey(row)) return { ok: false, reason: 'not_configured' as const };
    if (!row.admin_key_cipher) return { ok: false, reason: 'unavailable' as const };
    try {
      const baseUrl = normalizeBaseUrl(row.base_url);
      decryptSecret(row.admin_key_cipher);
      const virtualKey = row.assistant_key_cipher ? decryptSecret(row.assistant_key_cipher, 'AIアシスタント用キー') : '';
      if (!virtualKey) return { ok: false, reason: 'unavailable' as const };
      return { ok: true as const, runtime: { baseUrl, model: row.assistant_model, virtualKey } };
    } catch { return { ok: false, reason: 'unavailable' as const }; }
  });
}

/** Deletes a virtual key in LiteLLM after Rock has swapped or invalidated it. 404 means it is already gone. */
async function deleteGatewayKey(config: GatewayConfig, token: string | null, rawKey: string | null): Promise<{ ok: boolean; error?: HttpError | Error }> {
  const target = token || rawKey;
  if (!target) return { ok: false, error: new Error('missing_key_material') };
  try {
    const deleted = await remoteFetch<Record<string, unknown>>(config, 'POST', '/key/delete', { keys: [target] });
    const deletedCount = typeof deleted?.deleted_count === 'number' ? deleted.deleted_count : null;
    const deletedKeys = Array.isArray(deleted?.deleted_keys) ? deleted.deleted_keys : null;
    if (deletedCount === 0 || (deletedKeys !== null && !deletedKeys.includes(target))) {
      // Some LiteLLM versions key deleted_keys by token even when the raw key was supplied.
      if (!rawKey || token || !deletedKeys || !deletedKeys.length) throw new HttpError(404, '対象のキーが見つかりませんでした。');
    }
    return { ok: true };
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return { ok: true };
    return { ok: false, error: e instanceof Error ? e : new Error('unknown') };
  }
}
const cleanString = (v: unknown, label: string, max: number): string => { if (typeof v !== 'string' || !v.trim() || v.trim().length > max) throw new HttpError(422, label + 'は1〜' + max + '文字で入力してください。'); return v.trim(); };

export function mountAiGateway(app: Hono<AppEnv>, db: Db): void {
  app.get('/ai-gateway', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.read');
    return c.json(await buildOverview(db, ctx));
  });

  app.put('/ai-gateway/settings', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.settings_update');
    const b = only(await readJson(c), ['baseUrl', 'adminKey', 'clearAdminKey', 'monthlyBudgetUsd']);
    const baseUrl = normalizeBaseUrl(b.baseUrl);
    if (b.clearAdminKey !== undefined && typeof b.clearAdminKey !== 'boolean') throw new HttpError(422, 'clearAdminKeyは真偽値で指定してください。');
    const clear = b.clearAdminKey === true;
    let newCipher: string | null = null; let newLast4: string | null = null;
    if (b.adminKey !== undefined) {
      if (typeof b.adminKey !== 'string') throw new HttpError(422, '管理者キーは文字列で指定してください。');
      const trimmed = b.adminKey.trim();
      if (trimmed) {
        if (clear) throw new HttpError(422, '管理者キーの変更と削除は同時に指定できません。');
        if (trimmed.length < 8 || trimmed.length > 512) throw new HttpError(422, 'LiteLLMの管理者キーは8〜512文字で入力してください。');
        newCipher = encryptSecret(trimmed); newLast4 = trimmed.slice(-4);
      }
    }
    const hasBudget = Object.prototype.hasOwnProperty.call(b, 'monthlyBudgetUsd');
    const parsedBudget = hasBudget ? parseBudget(b.monthlyBudgetUsd) : null;
    const saved = await db.write(async (q) => {
      const existing = (await q('select base_url, admin_key_cipher, admin_key_last4, monthly_budget_usd, assistant_model, assistant_key_cipher, assistant_key_token_cipher, assistant_key_alias from rock.ai_gateway_settings where tenant_id = $1 for update', [ctx.tenantId])).rows[0];
      let cipher: string | null = existing?.admin_key_cipher ?? null; let last4: string | null = existing?.admin_key_last4 ?? null;
      let sameOrigin = true;
      try { sameOrigin = existing ? new URL(existing.base_url).origin === new URL(baseUrl).origin : true; } catch { sameOrigin = false; }
      if (existing?.admin_key_cipher && !clear && !newCipher) {
        if (!sameOrigin) throw new HttpError(422, '接続先のオリジン（スキーム・ホスト・ポート）を変更する場合は、LiteLLMの管理者キーを再入力して保存してください。');
      }
      // A new admin key, a cleared key, or any base URL change (including path changes on the same origin) invalidates
      // the assistant's gateway binding. The previous row is captured under FOR UPDATE for post-commit revocation.
      const invalidateAssistant = Boolean(existing && (existing.assistant_model || existing.assistant_key_cipher || existing.assistant_key_token_cipher) && (clear || Boolean(newCipher) || existing.base_url !== baseUrl));
      const previous = existing ? { baseUrl: existing.base_url as string, adminKeyCipher: existing.admin_key_cipher as string | null, assistantKeyCipher: existing.assistant_key_cipher as string | null, assistantTokenCipher: existing.assistant_key_token_cipher as string | null, assistantAlias: existing.assistant_key_alias as string | null } : null;
      if (clear) { cipher = null; last4 = null; }
      if (newCipher) { cipher = newCipher; last4 = newLast4; }
      const budget = hasBudget ? parsedBudget : existing && existing.monthly_budget_usd !== null && existing.monthly_budget_usd !== undefined ? Number(existing.monthly_budget_usd) : null;
      await q('insert into rock.ai_gateway_settings (tenant_id, base_url, admin_key_cipher, admin_key_last4, monthly_budget_usd, updated_by, updated_at) values ($1,$2,$3,$4,$5,$6,now()) on conflict (tenant_id) do update set base_url = excluded.base_url, admin_key_cipher = excluded.admin_key_cipher, admin_key_last4 = excluded.admin_key_last4, monthly_budget_usd = excluded.monthly_budget_usd, updated_by = excluded.updated_by, updated_at = now()', [ctx.tenantId, baseUrl, cipher, last4, budget, ctx.userId]);
      if (invalidateAssistant) {
        await q('update rock.ai_gateway_settings set assistant_model = null, assistant_key_cipher = null, assistant_key_token_cipher = null, assistant_key_last4 = null, assistant_key_alias = null, assistant_key_created_at = null, assistant_updated_by = $2, assistant_updated_at = now() where tenant_id = $1', [ctx.tenantId, ctx.userId]);
      }
      await recordAudit(q, ctx, { action: 'ai_gateway.settings_update', objectType: 'ai_gateway', objectId: 'settings', detail: { baseUrl, adminKeyChanged: Boolean(newCipher), adminKeyCleared: clear, monthlyBudgetUsd: budget, assistantInvalidated: invalidateAssistant } });
      const savedRow = (await q('select s.*, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1', [ctx.tenantId])).rows[0] as SettingsRow;
      return { row: savedRow, invalidateAssistant, previous };
    });
    if (saved.invalidateAssistant && saved.previous && saved.previous.adminKeyCipher && (saved.previous.assistantKeyCipher || saved.previous.assistantTokenCipher)) {
      // Revoke the exact key from the locked snapshot, against the previous gateway connection, best-effort.
      try {
        const oldConfig: GatewayConfig = { baseUrl: normalizeBaseUrl(saved.previous.baseUrl), adminKey: decryptSecret(saved.previous.adminKeyCipher), monthlyBudgetUsd: null };
        const oldToken = saved.previous.assistantTokenCipher ? decryptSecret(saved.previous.assistantTokenCipher, 'AIアシスタント用キー') : null;
        const oldRaw = saved.previous.assistantKeyCipher ? decryptSecret(saved.previous.assistantKeyCipher, 'AIアシスタント用キー') : null;
        const removed = await deleteGatewayKey(oldConfig, oldToken, oldRaw);
        if (!removed.ok) await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { reason: 'gateway_settings_changed' } });
      } catch { await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { reason: 'old_key_decrypt_or_delete_failed' } }); }
    }
    return c.json({ settings: settingsView(saved.row) });
  });

  app.post('/ai-gateway/keys', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.key_create');
    const config = await requireGateway(db, ctx);
    const b = only(await readJson(c), ['alias', 'models', 'maxBudgetUsd', 'budgetDuration', 'expiresDays', 'rpmLimit', 'tpmLimit']);
    const alias = cleanString(b.alias, 'キーの名前', 60);
    let models: string[] = [];
    if (b.models !== undefined && b.models !== null) {
      if (!Array.isArray(b.models) || b.models.length > 30) throw new HttpError(422, '対象モデルは配列で指定してください。');
      for (const m of b.models) { if (typeof m !== 'string' || !m.trim() || m.trim().length > 128) throw new HttpError(422, '対象モデルの指定が正しくありません。'); }
      models = [...new Set((b.models as string[]).map((m) => m.trim()))];
    }
    const maxBudgetUsd = parseKeyBudget(b.maxBudgetUsd);
    let budgetDuration: string | null = null;
    if (b.budgetDuration !== undefined && b.budgetDuration !== null && b.budgetDuration !== '') { if (typeof b.budgetDuration !== 'string' || !KEY_DURATIONS.has(b.budgetDuration)) throw new HttpError(422, '予算期間の指定が正しくありません。'); budgetDuration = b.budgetDuration; }
    const expiresDays = parseOptionalPositiveInt(b.expiresDays, '有効日数', 3650);
    const rpmLimit = parseOptionalPositiveInt(b.rpmLimit, 'RPM上限', 1_000_000_000);
    const tpmLimit = parseOptionalPositiveInt(b.tpmLimit, 'TPM上限', 1_000_000_000);
    if (models.length) {
      const available = await loadModels(config);
      const known = new Set(available.map((m) => m.name));
      if (models.some((m) => !known.has(m))) throw new HttpError(422, 'LiteLLMに接続されているモデルから選択してください。');
    }
    const payload: Record<string, unknown> = { key_alias: alias };
    if (models.length) payload.models = models; if (maxBudgetUsd !== null) payload.max_budget = maxBudgetUsd; if (budgetDuration) payload.budget_duration = budgetDuration;
    if (expiresDays !== null) payload.duration = expiresDays + 'd'; if (rpmLimit !== null) payload.rpm_limit = rpmLimit; if (tpmLimit !== null) payload.tpm_limit = tpmLimit;
    const auditBase = { alias, models, maxBudgetUsd, budgetDuration, expiresDays, rpmLimit, tpmLimit };
    // Write a request audit before calling LiteLLM so an issued key is never invisible if a later write fails.
    await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.key_create_requested', objectType: 'ai_gateway_key', objectId: alias, detail: auditBase }));
    let created: Record<string, unknown>;
    try { created = await remoteFetch<Record<string, unknown>>(config, 'POST', '/key/generate', payload); }
    catch (e) {
      const unknown = e instanceof HttpError && e.status === 504;
      await bestEffortAudit(db, ctx, { action: unknown ? 'ai_gateway.key_create_result_unknown' : 'ai_gateway.key_create_failed', objectType: 'ai_gateway_key', objectId: alias, outcome: 'failure', detail: { ...auditBase, reason: unknown ? 'timeout_result_unknown' : e instanceof Error ? e.message : 'unknown' } });
      if (unknown) throw new HttpError(504, 'LiteLLMへの接続がタイムアウトしました。キーが発行済みの可能性があるため、「状態を更新」してキー一覧を確認してください。');
      throw e;
    }
    const rawKey = typeof created.key === 'string' ? created.key : '';
    if (!rawKey) {
      await bestEffortAudit(db, ctx, { action: 'ai_gateway.key_create_failed', objectType: 'ai_gateway_key', objectId: alias, outcome: 'failure', detail: { ...auditBase, reason: 'missing_key_in_response' } });
      throw new HttpError(502, 'LiteLLMからAPIキーが返されませんでした。');
    }
    // Audit metadata only; never persist or log the one-time raw key.
    try {
      await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.key_create', objectType: 'ai_gateway_key', objectId: alias, detail: auditBase }));
    } catch (auditError) {
      const cleanupToken = typeof created.token === 'string' && created.token ? created.token : rawKey;
      let cleanup = 'failed';
      try { await remoteFetch(config, 'POST', '/key/delete', { keys: [cleanupToken] }); cleanup = 'succeeded'; } catch (cleanupError) { cleanup = 'failed'; }
      await bestEffortAudit(db, ctx, { action: 'ai_gateway.key_create_failed', objectType: 'ai_gateway_key', objectId: alias, outcome: 'failure', detail: { ...auditBase, reason: 'audit_write_failed', cleanup } });
      if (cleanup === 'succeeded') throw new HttpError(500, 'APIキーの発行後に監査記録へ書き込めなかったため、LiteLLM側のキーを取り消しました。');
      throw new HttpError(500, 'APIキーの発行後に監査記録へ書き込めませんでした。LiteLLM側にキーが残っている可能性があるため、管理画面で確認してください。');
    }
    return c.json({ key: rawKey, token: typeof created.token === 'string' ? created.token : null, alias, notice: 'APIキーはこの画面でのみ表示されます。安全な場所に保管してください。' }, 201);
  });

  app.post('/ai-gateway/keys/revoke', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.key_revoke');
    const config = await requireGateway(db, ctx);
    const b = only(await readJson(c), ['token']);
    const token = cleanString(b.token, 'キー', 512);
    const auditMeta = { objectType: 'ai_gateway_key', objectId: token.slice(-8), detail: { keySuffix: token.slice(-6) } };
    await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.key_revoke_requested', ...auditMeta }));
    let deleted: Record<string, unknown>;
    try {
      deleted = await remoteFetch<Record<string, unknown>>(config, 'POST', '/key/delete', { keys: [token] });
      const deletedCount = typeof deleted?.deleted_count === 'number' ? deleted.deleted_count : null;
      const deletedKeys = Array.isArray(deleted?.deleted_keys) ? deleted.deleted_keys : null;
      if (deletedCount === 0 || (deletedKeys !== null && !deletedKeys.includes(token))) throw new HttpError(404, '指定されたAPIキーが見つかりませんでした。');
    } catch (e) {
      const unknown = e instanceof HttpError && e.status === 504;
      const mapped = e instanceof HttpError && e.status === 404 ? new HttpError(404, '指定されたAPIキーが見つかりませんでした。') : unknown ? new HttpError(504, 'LiteLLMへの接続がタイムアウトしました。失効が完了したか不明なため、「状態を更新」してキー一覧を確認してください。') : e;
      await bestEffortAudit(db, ctx, { action: unknown ? 'ai_gateway.key_revoke_result_unknown' : 'ai_gateway.key_revoke_failed', ...auditMeta, outcome: 'failure', detail: { ...auditMeta.detail, reason: unknown ? 'timeout_result_unknown' : mapped instanceof Error ? mapped.message : 'unknown' } });
      throw mapped;
    }
    try {
      await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.key_revoke', ...auditMeta }));
    } catch (auditError) {
      await bestEffortAudit(db, ctx, { action: 'ai_gateway.key_revoke_failed', ...auditMeta, outcome: 'failure', detail: { ...auditMeta.detail, reason: 'audit_write_failed_after_delete' } });
      throw new HttpError(500, 'APIキーの失効はLiteLLM側で完了しましたが、監査記録へ書き込めませんでした。');
    }
    return c.json({ revoked: true });
  });

  const readAssistantRow = (tenantId: string) => db.read(async (q) => (await q('select s.*, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1', [tenantId])).rows[0] as SettingsRow | undefined);

  app.put('/ai-gateway/assistant', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.assistant_update');
    const b = only(await readJson(c), ['model', 'rotate']);
    const model = cleanString(b.model, 'モデル', 128);
    if (b.rotate !== undefined && typeof b.rotate !== 'boolean') throw new HttpError(422, 'rotateは真偽値で指定してください。');
    const rotate = b.rotate === true;
    const config = await requireGateway(db, ctx);
    const models = await loadModels(config);
    if (!models.some((m) => m.name === model)) throw new HttpError(422, 'LiteLLMに接続されているモデルから選択してください。');
    const current = await readAssistantRow(ctx.tenantId);
    if (current?.assistant_model === model && hasAssistantKey(current) && !rotate) {
      // Idempotent save only when the stored virtual key still exists and is active in LiteLLM.
      const keyList = await loadKeys(config);
      const activeKey = keyList.keys.find((k) => k.alias === current.assistant_key_alias);
      if (activeKey && activeKey.status === 'active') {
        return c.json({ assistant: assistantView(current, { models, keys: keyList.keys, keysTruncated: keyList.truncated }), oldKeyRevoked: null });
      }
      // Missing/blocked/expired key: fall through and issue a fresh key below.
    }
    const alias = 'rock-assistant-' + ctx.tenantId.slice(0, 8) + '-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
    const payload = { key_alias: alias, models: [model], metadata: { rock_assistant: true } };
    const hadOldKey = hasAssistantKey(current);
    await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.assistant_key_create_requested', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { model, alias, rotate, hadKey: hadOldKey } }));
    let created: Record<string, unknown>;
    try { created = await remoteFetch<Record<string, unknown>>(config, 'POST', '/key/generate', payload); }
    catch (e) {
      const unknown = e instanceof HttpError && e.status === 504;
      await bestEffortAudit(db, ctx, { action: unknown ? 'ai_gateway.assistant_key_create_result_unknown' : 'ai_gateway.assistant_key_create_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { model, alias, reason: unknown ? 'timeout_result_unknown' : e instanceof Error ? e.message : 'unknown' } });
      if (unknown) throw new HttpError(504, 'LiteLLMへの接続がタイムアウトしました。キーが発行済みの可能性があるため、管理画面のキー一覧を確認してください。');
      throw e;
    }
    const rawKey = typeof created.key === 'string' ? created.key : '';
    const token = typeof created.token === 'string' && created.token ? created.token : null;
    if (!rawKey) {
      await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_create_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { model, alias, reason: 'missing_key_in_response' } });
      throw new HttpError(502, 'LiteLLMからAPIキーが返されませんでした。');
    }
    const keyCipher = encryptSecret(rawKey); const tokenCipher = token ? encryptSecret(token) : null; const last4 = rawKey.slice(-4);
    let savedRow: SettingsRow | null = null;
    let previousAssistant: { tokenCipher: string | null; rawCipher: string | null; alias: string | null } | null = null;
    try {
      const saved = await db.write(async (q) => {
        const existing = (await q('select s.base_url, s.admin_key_cipher, s.assistant_key_cipher, s.assistant_key_token_cipher, s.assistant_key_alias from rock.ai_gateway_settings s where s.tenant_id = $1 for update', [ctx.tenantId])).rows[0] as Pick<SettingsRow, 'base_url' | 'admin_key_cipher' | 'assistant_key_cipher' | 'assistant_key_token_cipher' | 'assistant_key_alias'> | undefined;
        if (!existing) throw new HttpError(409, '先にLiteLLMの接続設定を保存してください。');
        if (existing.base_url !== config.baseUrl) throw new HttpError(409, 'ゲートウェイ接続設定が変更されました。内容を確認してからもう一度お試しください。');
        let existingAdminKey = '';
        try { existingAdminKey = existing.admin_key_cipher ? decryptSecret(existing.admin_key_cipher) : ''; } catch { existingAdminKey = ''; }
        if (!existingAdminKey || existingAdminKey !== config.adminKey) throw new HttpError(409, 'ゲートウェイ接続設定が変更されました。内容を確認してからもう一度お試しください。');
        const hadLockedKey = Boolean(existing.assistant_key_cipher || existing.assistant_key_token_cipher);
        const previous = { tokenCipher: existing.assistant_key_token_cipher, rawCipher: existing.assistant_key_cipher, alias: existing.assistant_key_alias };
        await q('update rock.ai_gateway_settings set assistant_model = $2, assistant_key_cipher = $3, assistant_key_token_cipher = $4, assistant_key_last4 = $5, assistant_key_alias = $6, assistant_key_created_at = now(), assistant_updated_by = $7, assistant_updated_at = now() where tenant_id = $1', [ctx.tenantId, model, keyCipher, tokenCipher, last4, alias, ctx.userId]);
        await recordAudit(q, ctx, { action: hadLockedKey ? 'ai_gateway.assistant_key_rotated' : 'ai_gateway.assistant_enabled', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { model, alias, hadKey: hadLockedKey } });
        return { row: (await q('select s.*, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1', [ctx.tenantId])).rows[0] as SettingsRow, previous };
      });
      savedRow = saved.row; previousAssistant = saved.previous;
    } catch (e) {
      const removed = await deleteGatewayKey(config, token, rawKey);
      const conflict = e instanceof HttpError && e.status === 409;
      await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_create_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { model, alias, reason: conflict ? 'gateway_settings_changed' : 'save_failed', cleanup: removed.ok ? 'succeeded' : 'failed' } });
      throw e instanceof HttpError ? e : new HttpError(500, 'AIアシスタント設定の保存に失敗しました。もう一度お試しください。');
    }
    let oldKeyRevoked: boolean | null = null;
    if (previousAssistant && (previousAssistant.rawCipher || previousAssistant.tokenCipher)) {
      try {
        const oldToken = previousAssistant.tokenCipher ? decryptSecret(previousAssistant.tokenCipher, 'AIアシスタント用キー') : null;
        const oldRaw = previousAssistant.rawCipher ? decryptSecret(previousAssistant.rawCipher, 'AIアシスタント用キー') : null;
        const removed = await deleteGatewayKey(config, oldToken, oldRaw);
        oldKeyRevoked = removed.ok;
        if (!removed.ok) await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { reason: 'rotation_old_key_delete_failed', alias: previousAssistant.alias } });
      } catch {
        oldKeyRevoked = false;
        await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { reason: 'rotation_old_key_decrypt_failed', alias: previousAssistant.alias } });
      }
    }
    return c.json({ assistant: assistantView(savedRow!), oldKeyRevoked });
  });

  app.delete('/ai-gateway/assistant', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.assistant_disable');
    const config = await requireGateway(db, ctx);
    const current = await readAssistantRow(ctx.tenantId);
    if (!hasAssistantKey(current)) return c.json({ assistant: assistantView(current) });
    const alias = current?.assistant_key_alias ?? null;
    const snapshotRaw = current?.assistant_key_cipher ?? null;
    const snapshotToken = current?.assistant_key_token_cipher ?? null;
    await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.assistant_disable_requested', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { alias } }));
    let oldToken: string | null; let oldRaw: string | null;
    try {
      oldToken = current?.assistant_key_token_cipher ? decryptSecret(current.assistant_key_token_cipher, 'AIアシスタント用キー') : null;
      oldRaw = current?.assistant_key_cipher ? decryptSecret(current.assistant_key_cipher, 'AIアシスタント用キー') : null;
    } catch {
      await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { alias, reason: 'decrypt_failed' } });
      throw new HttpError(500, '保存されたAIアシスタント用キーを復号できませんでした。暗号化キーの設定を確認してください。');
    }
    if (!oldToken && !oldRaw) throw new HttpError(409, 'AIアシスタント用の仮想キーが保存されていません。');
    const removed = await deleteGatewayKey(config, oldToken, oldRaw);
    if (!removed.ok) {
      const timeout = removed.error instanceof HttpError && removed.error.status === 504;
      await bestEffortAudit(db, ctx, { action: timeout ? 'ai_gateway.assistant_key_revoke_result_unknown' : 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { alias, reason: timeout ? 'timeout_result_unknown' : 'delete_failed' } });
      throw timeout ? new HttpError(504, 'LiteLLMへの接続がタイムアウトしました。失効が完了したか不明なため、「状態を更新」してキー一覧を確認してください。') : new HttpError(502, 'LiteLLM側の仮想キーを失効できませんでした。時間をおいて再度お試しください。');
    }
    let savedRow: SettingsRow;
    try {
      savedRow = await db.write(async (q) => {
        const locked = (await q('select s.assistant_key_cipher, s.assistant_key_token_cipher, s.assistant_key_alias from rock.ai_gateway_settings s where s.tenant_id = $1 for update', [ctx.tenantId])).rows[0] as { assistant_key_cipher: string | null; assistant_key_token_cipher: string | null; assistant_key_alias: string | null } | undefined;
        if (!locked || (!locked.assistant_key_cipher && !locked.assistant_key_token_cipher)) {
          return (await q('select s.*, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1', [ctx.tenantId])).rows[0] as SettingsRow;
        }
        if (locked.assistant_key_cipher !== snapshotRaw || locked.assistant_key_token_cipher !== snapshotToken || locked.assistant_key_alias !== alias) {
          throw new HttpError(409, 'AIアシスタントの設定が別の操作で更新されました。状態を更新して確認してください。');
        }
        await q('update rock.ai_gateway_settings set assistant_model = null, assistant_key_cipher = null, assistant_key_token_cipher = null, assistant_key_last4 = null, assistant_key_alias = null, assistant_key_created_at = null, assistant_updated_by = $2, assistant_updated_at = now() where tenant_id = $1', [ctx.tenantId, ctx.userId]);
        await recordAudit(q, ctx, { action: 'ai_gateway.assistant_disabled', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { alias } });
        return (await q('select s.*, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1', [ctx.tenantId])).rows[0] as SettingsRow;
      });
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) throw e;
      await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { alias, reason: 'state_write_failed_after_delete' } });
      throw new HttpError(500, 'AIアシスタント用キーの失効はLiteLLM側で完了しましたが、設定の更新に失敗しました。');
    }
    return c.json({ assistant: assistantView(savedRow) });
  });
}
