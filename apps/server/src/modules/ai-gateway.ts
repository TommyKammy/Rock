import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, assertAdmin } from '../access.ts';
import { recordAudit, recordDenied } from '../audit.ts';
import { readJson } from '../http.ts';
import { only } from '../validation.ts';

// Admin-only LiteLLM gateway settings. Rock stores only the tenant's gateway URL, encrypted admin key and optional
// monthly budget; models, virtual keys and spend logs live in LiteLLM (or the bundled local compatible API).
const REMOTE_TIMEOUT_MS = 8_000;
const MAX_REMOTE_BYTES = 2_000_000;
const KEY_DURATIONS = new Set(['1d', '7d', '30d', '90d', '1mo']);
type SettingsRow = { tenant_id: string; base_url: string; admin_key_cipher: string | null; admin_key_last4: string | null; monthly_budget_usd: string | number | null; updated_at: string; updated_by: string | null; updated_by_name?: string | null };
type GatewayConfig = { baseUrl: string; adminKey: string | null; monthlyBudgetUsd: number | null };
type ModelRow = { id: string; name: string; providerModel: string; provider: string };
type KeyRow = { token: string; alias: string; keyPrefix: string; models: string[]; spendUsd: number; maxBudgetUsd: number | null; budgetDuration: string | null; expiresAt: string | null; createdAt: string | null; rpmLimit: number | null; tpmLimit: number | null; status: 'active' | 'expired' };
type UsageLogRow = { id: string; createdAt: string; model: string; keyToken: string; keyAlias: string; spendUsd: number; promptTokens: number; completionTokens: number; tokens: number };

const round = (n: number, digits = 6) => { const p = 10 ** digits; return Math.round((n + Number.EPSILON) * p) / p; };
const numberOr0 = (v: unknown) => { const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : 0; };
const optionalNumber = (v: unknown): number | null => { if (v === null || v === undefined) return null; const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : null; };
const isoOrNull = (v: unknown): string | null => { if (v === null || v === undefined || v === '') return null; if (typeof v === 'number' && Number.isFinite(v)) return new Date(v > 1e12 ? v : v * 1000).toISOString(); if (typeof v !== 'string') return null; const t = Date.parse(v); return Number.isNaN(t) ? null : new Date(t).toISOString(); };

function encryptionKey(): Buffer {
  const raw = process.env.ROCK_AI_ENCRYPTION_KEY?.trim();
  if (raw) {
    if (raw.length < 16) throw new HttpError(503, 'ROCK_AI_ENCRYPTION_KEY は16文字以上にしてください。');
    return scryptSync(raw, 'rock-ai-gateway-v1', 32);
  }
  if (process.env.NODE_ENV === 'production') throw new HttpError(503, 'AIゲートウェイの暗号化キー（ROCK_AI_ENCRYPTION_KEY）が設定されていません。');
  return scryptSync('rock-local-development-ai-key', 'rock-ai-gateway-v1', 32);
}
function encryptSecret(plain: string): string {
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}
function decryptSecret(blob: string): string {
  try {
    const [version, iv, tag, ct] = blob.split('.'); if (version !== 'v1' || !iv || !tag || !ct) throw new Error('bad format');
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  } catch { throw new HttpError(500, '保存された管理者キーを復号できませんでした。暗号化キーの設定を確認してください。'); }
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

async function readConfig(db: Db, ctx: Ctx): Promise<{ row: SettingsRow | null; config: GatewayConfig | null }> {
  return db.read(async (q) => {
    const row = (await q('select s.*, u.name as updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by where s.tenant_id = $1', [ctx.tenantId])).rows[0] as SettingsRow | undefined;
    if (!row) return { row: null, config: null };
    return { row, config: { baseUrl: row.base_url, adminKey: row.admin_key_cipher ? decryptSecret(row.admin_key_cipher) : null, monthlyBudgetUsd: row.monthly_budget_usd === null ? null : Number(row.monthly_budget_usd) } };
  });
}

async function remoteFetch<T = unknown>(config: GatewayConfig, method: string, path: string, body?: unknown): Promise<T> {
  if (!config.adminKey) throw new HttpError(409, 'LiteLLMの管理者キーが設定されていません。');
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), REMOTE_TIMEOUT_MS);
  try {
    const res = await fetch(config.baseUrl + path, {
      method, redirect: 'manual', signal: ac.signal,
      headers: { authorization: 'Bearer ' + config.adminKey, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (text.length > MAX_REMOTE_BYTES) throw new HttpError(502, 'LiteLLMの応答が大きすぎます。');
    if (res.status >= 300 && res.status < 400) throw new HttpError(502, 'LiteLLMがリダイレクトを返しました。接続先URLを確認してください。');
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw new HttpError(502, 'LiteLLMの認証に失敗しました。管理者キーを確認してください。');
      if (res.status === 404) throw new HttpError(404, 'LiteLLMのAPIエンドポイントが見つかりません。接続先URLを確認してください。');
      if (res.status === 429) throw new HttpError(429, 'LiteLLMのレート制限または予算上限に達しました。');
      throw new HttpError(502, 'LiteLLMがエラーを返しました（HTTP ' + res.status + '）。');
    }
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

async function loadKeys(config: GatewayConfig): Promise<KeyRow[]> {
  const payload = await remoteFetch<{ keys?: unknown[] }>(config, 'GET', '/key/list?return_full_object=true&page=1&size=100');
  const raw = Array.isArray(payload.keys) ? payload.keys : [];
  const out: KeyRow[] = [];
  for (const item of raw) {
    if (typeof item === 'string') { if (item) out.push({ token: item, alias: '（名称なし）', keyPrefix: item.slice(-4), models: [], spendUsd: 0, maxBudgetUsd: null, budgetDuration: null, expiresAt: null, createdAt: null, rpmLimit: null, tpmLimit: null, status: 'active' }); continue; }
    if (!item || typeof item !== 'object') continue; const k = item as Record<string, any>;
    const token = typeof k.token === 'string' ? k.token : typeof k.key_hash === 'string' ? k.key_hash : '';
    if (!token) continue;
    const expiresAt = isoOrNull(k.expires ?? k.expires_at);
    const models = Array.isArray(k.models) ? k.models.filter((x: unknown): x is string => typeof x === 'string') : [];
    const alias = typeof k.key_alias === 'string' && k.key_alias ? k.key_alias : typeof k.key_name === 'string' && k.key_name ? k.key_name : typeof k.metadata?.alias === 'string' ? k.metadata.alias : '（名称なし）';
    out.push({
      token, alias, keyPrefix: typeof k.key_prefix === 'string' && k.key_prefix ? k.key_prefix : token.slice(-4), models,
      spendUsd: round(numberOr0(k.spend ?? k.spend_usd)), maxBudgetUsd: optionalNumber(k.max_budget ?? k.max_budget_usd),
      budgetDuration: typeof k.budget_duration === 'string' ? k.budget_duration : null, expiresAt,
      createdAt: isoOrNull(k.created_at ?? k.createdAt), rpmLimit: optionalNumber(k.rpm_limit), tpmLimit: optionalNumber(k.tpm_limit),
      status: expiresAt && Date.parse(expiresAt) <= Date.now() ? 'expired' : 'active',
    });
  }
  return out.sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
}

function emptyUsage(monthlyBudgetUsd: number | null) {
  const now = new Date(); const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  return { periodStart: start, periodEnd: now.toISOString(), totalSpendUsd: 0, totalRequests: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, monthlyBudgetUsd, budgetRemainingUsd: monthlyBudgetUsd === null ? null : round(monthlyBudgetUsd, 4), budgetUsedPct: monthlyBudgetUsd === null ? null : 0, overBudget: false, byModel: [] as { model: string; requests: number; spendUsd: number; tokens: number }[], byKey: [] as { token: string; alias: string; requests: number; spendUsd: number; tokens: number }[], logs: [] as UsageLogRow[] };
}

async function loadUsage(config: GatewayConfig, keys: KeyRow[]) {
  const now = new Date(); const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const startDate = monthStart.toISOString().slice(0, 10); const endDate = now.toISOString().slice(0, 10);
  const payload = await remoteFetch<any>(config, 'GET', '/spend/logs?start_date=' + startDate + '&end_date=' + endDate);
  const rawLogs: unknown[] = Array.isArray(payload) ? payload : Array.isArray(payload?.logs) ? payload.logs : Array.isArray(payload?.data) ? payload.data : [];
  const aliasByToken = new Map(keys.map((k) => [k.token, k.alias]));
  const logs: UsageLogRow[] = [];
  for (const item of rawLogs) {
    if (!item || typeof item !== 'object') continue; const l = item as Record<string, any>;
    const createdAt = isoOrNull(l.startTime ?? l.start_time ?? l.createdAt ?? l.created_at) ?? new Date().toISOString();
    if (Date.parse(createdAt) < monthStart.getTime()) continue;
    const prompt = Math.max(0, Math.round(numberOr0(l.prompt_tokens ?? l.promptTokens))); const completion = Math.max(0, Math.round(numberOr0(l.completion_tokens ?? l.completionTokens)));
    const tokens = Math.max(0, Math.round(numberOr0(l.total_tokens ?? l.totalTokens ?? prompt + completion)));
    const keyToken = String(l.api_key ?? l.key_token ?? l.token ?? ''); const spend = round(Math.max(0, numberOr0(l.spend ?? l.spend_usd)));
    logs.push({ id: String(l.request_id ?? l.requestId ?? l.id ?? createdAt + ':' + logs.length), createdAt, model: String(l.model ?? l.model_name ?? 'unknown'), keyToken, keyAlias: keyToken ? (aliasByToken.get(keyToken) ?? '…' + keyToken.slice(-6)) : '管理者', spendUsd: spend, promptTokens: prompt, completionTokens: completion, tokens });
  }
  logs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const totalSpendUsd = round(logs.reduce((a, l) => a + l.spendUsd, 0));
  const byModelMap = new Map<string, { model: string; requests: number; spendUsd: number; tokens: number }>(); const byKeyMap = new Map<string, { token: string; alias: string; requests: number; spendUsd: number; tokens: number }>();
  for (const l of logs) {
    const m = byModelMap.get(l.model) ?? { model: l.model, requests: 0, spendUsd: 0, tokens: 0 }; m.requests += 1; m.spendUsd = round(m.spendUsd + l.spendUsd); m.tokens += l.tokens; byModelMap.set(l.model, m);
    const k = byKeyMap.get(l.keyToken) ?? { token: l.keyToken, alias: l.keyAlias, requests: 0, spendUsd: 0, tokens: 0 }; k.requests += 1; k.spendUsd = round(k.spendUsd + l.spendUsd); k.tokens += l.tokens; byKeyMap.set(l.keyToken, k);
  }
  const budget = config.monthlyBudgetUsd;
  return {
    periodStart: monthStart.toISOString(), periodEnd: now.toISOString(), totalSpendUsd, totalRequests: logs.length,
    promptTokens: logs.reduce((a, l) => a + l.promptTokens, 0), completionTokens: logs.reduce((a, l) => a + l.completionTokens, 0), totalTokens: logs.reduce((a, l) => a + l.tokens, 0),
    monthlyBudgetUsd: budget, budgetRemainingUsd: budget === null ? null : round(budget - totalSpendUsd, 4), budgetUsedPct: budget === null ? null : budget === 0 ? (totalSpendUsd > 0 ? 100 : 0) : round((totalSpendUsd / budget) * 100, 4), overBudget: budget !== null && totalSpendUsd > budget,
    byModel: [...byModelMap.values()].sort((a, b) => b.spendUsd - a.spendUsd), byKey: [...byKeyMap.values()].sort((a, b) => b.spendUsd - a.spendUsd), logs: logs.slice(0, 50),
  };
}

async function buildOverview(db: Db, ctx: Ctx) {
  const { row, config } = await readConfig(db, ctx);
  const checkedAt = new Date().toISOString();
  const budgets = config?.monthlyBudgetUsd ?? null;
  if (!row || !config) {
    return { configured: false, settings: { baseUrl: '', hasAdminKey: false, adminKeyLast4: null, monthlyBudgetUsd: null, updatedAt: null, updatedBy: null }, connection: { connected: false, latencyMs: null, error: null, checkedAt }, models: [] as ModelRow[], keys: [] as KeyRow[], usage: emptyUsage(null), errors: {} as Record<string, string> };
  }
  const settings = settingsView(row); const errors: Record<string, string> = {};
  if (!config.adminKey) {
    return { configured: true, settings, connection: { connected: false, latencyMs: null, error: 'LiteLLMの管理者キーが設定されていません。', checkedAt }, models: [], keys: [], usage: emptyUsage(budgets), errors };
  }
  const [modelsAttempt, keysAttempt] = await Promise.all([tryRun(() => loadModels(config)), tryRun(() => loadKeys(config))]);
  if (!modelsAttempt.ok) errors.models = modelsAttempt.error;
  if (!keysAttempt.ok) errors.keys = keysAttempt.error;
  const keys = keysAttempt.ok ? keysAttempt.data : [];
  const usageAttempt = await tryRun(() => loadUsage(config, keys));
  if (!usageAttempt.ok) errors.usage = usageAttempt.error;
  return {
    configured: true, settings,
    connection: { connected: modelsAttempt.ok, latencyMs: modelsAttempt.ms, error: modelsAttempt.ok ? null : modelsAttempt.error, checkedAt },
    models: modelsAttempt.ok ? modelsAttempt.data : [], keys, usage: usageAttempt.ok ? usageAttempt.data : emptyUsage(budgets), errors,
  };
}

async function requireGateway(db: Db, ctx: Ctx): Promise<GatewayConfig> {
  const { row, config } = await readConfig(db, ctx);
  if (!row || !config) throw new HttpError(409, '先にLiteLLMの接続設定を保存してください。');
  if (!config.adminKey) throw new HttpError(409, 'LiteLLMの管理者キーを設定してください。');
  return config;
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
    const budget = parseBudget(b.monthlyBudgetUsd);
    const saved = await db.write(async (q) => {
      const existing = (await q('select admin_key_cipher, admin_key_last4 from rock.ai_gateway_settings where tenant_id = $1 for update', [ctx.tenantId])).rows[0];
      let cipher: string | null = existing?.admin_key_cipher ?? null; let last4: string | null = existing?.admin_key_last4 ?? null;
      if (clear) { cipher = null; last4 = null; }
      if (newCipher) { cipher = newCipher; last4 = newLast4; }
      await q(
        `insert into rock.ai_gateway_settings (tenant_id, base_url, admin_key_cipher, admin_key_last4, monthly_budget_usd, updated_by, updated_at) values ($1,$2,$3,$4,$5,$6,now())
         on conflict (tenant_id) do update set base_url = excluded.base_url, admin_key_cipher = excluded.admin_key_cipher, admin_key_last4 = excluded.admin_key_last4, monthly_budget_usd = excluded.monthly_budget_usd, updated_by = excluded.updated_by, updated_at = now()`,
        [ctx.tenantId, baseUrl, cipher, last4, budget, ctx.userId]);
      await recordAudit(q, ctx, { action: 'ai_gateway.settings_update', objectType: 'ai_gateway', objectId: 'settings', detail: { baseUrl, adminKeyChanged: Boolean(newCipher), adminKeyCleared: clear, monthlyBudgetUsd: budget } });
      return (await q('select s.*, u.name as updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by where s.tenant_id = $1', [ctx.tenantId])).rows[0] as SettingsRow;
    });
    return c.json({ settings: settingsView(saved) });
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
    const maxBudgetUsd = parseBudget(b.maxBudgetUsd);
    let budgetDuration: string | null = null;
    if (b.budgetDuration !== undefined && b.budgetDuration !== null && b.budgetDuration !== '') { if (typeof b.budgetDuration !== 'string' || !KEY_DURATIONS.has(b.budgetDuration)) throw new HttpError(422, '予算期間の指定が正しくありません。'); budgetDuration = b.budgetDuration; }
    const expiresDays = parseOptionalPositiveInt(b.expiresDays, '有効日数', 3650);
    const rpmLimit = parseOptionalPositiveInt(b.rpmLimit, 'RPM上限', 1_000_000_000);
    const tpmLimit = parseOptionalPositiveInt(b.tpmLimit, 'TPM上限', 1_000_000_000);
    if (models.length) {
      let available: ModelRow[];
      try { available = await loadModels(config); } catch (e) { throw e; }
      const known = new Set(available.map((m) => m.name));
      if (models.some((m) => !known.has(m))) throw new HttpError(422, 'LiteLLMに接続されているモデルから選択してください。');
    }
    const payload: Record<string, unknown> = { key_alias: alias };
    if (models.length) payload.models = models; if (maxBudgetUsd !== null) payload.max_budget = maxBudgetUsd; if (budgetDuration) payload.budget_duration = budgetDuration;
    if (expiresDays !== null) payload.duration = expiresDays + 'd'; if (rpmLimit !== null) payload.rpm_limit = rpmLimit; if (tpmLimit !== null) payload.tpm_limit = tpmLimit;
    const created = await remoteFetch<Record<string, unknown>>(config, 'POST', '/key/generate', payload);
    const rawKey = typeof created.key === 'string' ? created.key : '';
    if (!rawKey) throw new HttpError(502, 'LiteLLMからAPIキーが返されませんでした。');
    // Audit metadata only; never persist or log the one-time raw key.
    await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.key_create', objectType: 'ai_gateway_key', objectId: alias, detail: { alias, models, maxBudgetUsd, budgetDuration, expiresDays, rpmLimit, tpmLimit } }));
    return c.json({ key: rawKey, token: typeof created.token === 'string' ? created.token : null, alias, notice: 'APIキーはこの画面でのみ表示されます。安全な場所に保管してください。' }, 201);
  });

  app.post('/ai-gateway/keys/revoke', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.key_revoke');
    const config = await requireGateway(db, ctx);
    const b = only(await readJson(c), ['token']);
    const token = cleanString(b.token, 'キー', 512);
    await remoteFetch(config, 'POST', '/key/delete', { keys: [token] });
    await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.key_revoke', objectType: 'ai_gateway_key', objectId: token.slice(-8), detail: { keySuffix: token.slice(-6) } }));
    return c.json({ revoked: true });
  });
}
