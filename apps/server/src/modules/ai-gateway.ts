import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, assertAdmin } from '../access.ts';
import { recordAudit, recordDenied, type AuditEntry } from '../audit.ts';
import { readJson } from '../http.ts';
import { isUuid, only } from '../validation.ts';
import { safeRequest, UnsafeProviderHostError, ResponseTooLargeError, RedirectNotAllowedError } from '../ai-safe-http.ts';
import { defaultErrorCode, jsonError, logServerError, newErrorId } from '../error-response.ts';
import { isProduction } from '../runtime-config.ts';
import { evaluateExternalAiGate, externalAiGateForPolicy, readAiPolicyStatus, readRuntimeControlInTx, resolveDataPolicy, setEmergencyStop, setExternalAiEnabled } from '../data-policy.ts';
import { dealSummaryTrialEnabled } from '../features.ts';
import { isLoopbackHostname, isPrivateHostname } from '../host-policy.ts';
import { checkTrialWindow } from './deal-summary-pricing.ts';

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
export type ProviderKind = 'openai' | 'opencode' | 'opencode_go' | 'custom';
export type ProviderModel = { id: string; name: string; tools: boolean; efforts: string[] };
export type AssistantRuntime = {
  kind: 'litellm' | 'provider'; chatUrl: string; apiKey: string; model: string; effort: string | null;
  provider?: ProviderKind; providerId?: string; providerLabel?: string;
  /** OpenAI reasoning-capable models use the Responses API for tool calls, because Chat Completions rejects tools combined with reasoning effort. */
  useResponsesApi?: boolean;
};
export type AssistantView = {
  configured: boolean; available: boolean; route: 'litellm' | 'provider' | null; model: string | null; effort: string | null;
  providerId: string | null; provider: ProviderKind | null; providerLabel: string | null;
  keyLast4: string | null; keyAlias: string | null; createdAt: string | null; updatedAt: string | null; updatedBy: string | null; error: string | null;
};
export type ProviderScope = 'general' | 'deal_summary_trial';
type ProviderRow = { id: string; tenant_id: string; provider: ProviderKind; label: string; base_url: string; api_key_cipher: string; api_key_last4: string; models: unknown; models_fetched_at: string | null; purpose_scope: ProviderScope; key_version: number; project_id: string | null; created_at: string; updated_at: string; updated_by: string | null; updated_by_name?: string | null };
type ProviderView = { id: string; provider: ProviderKind; label: string; baseUrl: string; keyLast4: string; models: ProviderModel[]; modelsFetchedAt: string | null; purposeScope: ProviderScope; keyVersion: number; projectId: string | null; createdAt: string; updatedAt: string; updatedBy: string | null; keyError: string | null; inUse: boolean };
type AssistantConfigRow = { tenant_id: string; route: 'litellm' | 'provider'; provider_id: string | null; model: string | null; effort: string | null; updated_at: string; updated_by: string | null; updated_by_name?: string | null };
type ProviderExtra = { rows: ProviderRow[]; providers: ProviderView[]; config: AssistantConfigRow | null };

const PROVIDER_KINDS: readonly ProviderKind[] = ['openai', 'opencode', 'opencode_go', 'custom'];
const EFFORT_VALUES = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const PROVIDER_DEFAULTS: Record<ProviderKind, { label: string; baseUrl: string }> = {
  openai: { label: 'ChatGPT（OpenAI API）', baseUrl: 'https://api.openai.com/v1' },
  opencode: { label: 'OpenCode API', baseUrl: 'https://opencode.ai/inference' },
  opencode_go: { label: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go' },
  custom: { label: 'OpenAI互換API', baseUrl: '' },
};
const MAX_PROVIDERS = 20;
const MAX_PROVIDER_MODELS = 500;
const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;
const providerTimeoutMs = (): number => { const n = Number(process.env.ROCK_AI_PROVIDER_TIMEOUT_MS); return Number.isFinite(n) && n >= 1000 && n <= 60_000 ? n : DEFAULT_PROVIDER_TIMEOUT_MS; };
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
  if (isProduction() || dealSummaryTrialEnabled()) {
    throw new HttpError(503, 'AIゲートウェイの暗号化キー（ROCK_AI_ENCRYPTION_KEY）が設定されていません。');
  }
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

export function decryptProviderApiKey(blob: string): string {
  return decryptSecret(blob, 'プロバイダーAPIキー');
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
  const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
  err.denialAudited = true;
  throw err;
}

function settingsView(row: SettingsRow) {
  return { baseUrl: row.base_url, hasAdminKey: Boolean(row.admin_key_cipher), adminKeyLast4: row.admin_key_last4, monthlyBudgetUsd: row.monthly_budget_usd === null ? null : Number(row.monthly_budget_usd), updatedAt: row.updated_at, updatedBy: row.updated_by_name ?? null };
}

function hasAssistantKey(row: SettingsRow | null | undefined): boolean {
  return Boolean(row && (row.assistant_key_cipher || row.assistant_key_token_cipher));
}

/** Admin-facing status of the Rock assistant. Never includes ciphertext, token, or plaintext key material. */
function validateProviderApiKey(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(422, 'APIキーを入力してください。');
  const key = raw.trim();
  if (key.length < 8 || key.length > 512) throw new HttpError(422, 'APIキーは8〜512文字で入力してください。');
  if (!/^[\x21-\x7e]+$/.test(key)) throw new HttpError(422, 'APIキーは英数字と記号（ASCIIの表示可能文字）で入力してください。');
  return key;
}

function normalizeProviderUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(422, 'プロバイダーの接続先URLを入力してください。');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) throw new HttpError(422, 'プロバイダーの接続先URLは1〜512文字で入力してください。');
  if (/[\s?#@]/.test(trimmed) || /[\u0000-\u001f\u007f]/.test(trimmed)) throw new HttpError(422, 'プロバイダーの接続先URLに空白・制御文字・?・#・@ を含めないでください。');
  let parsed: URL; try { parsed = new URL(trimmed); } catch { throw new HttpError(422, 'プロバイダーの接続先URLの形式が正しくありません。'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new HttpError(422, 'プロバイダーの接続先URLは http:// または https:// で指定してください。');
  if (parsed.username || parsed.password) throw new HttpError(422, 'プロバイダーの接続先URLにユーザー情報を含めないでください。');
  if (parsed.search || parsed.hash) throw new HttpError(422, 'プロバイダーの接続先URLにクエリやフラグメントを含めないでください。');
  if (!parsed.hostname) throw new HttpError(422, 'プロバイダーの接続先URLのホスト名が正しくありません。');
  if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) throw new HttpError(422, 'プロバイダーの接続先URLで http:// を使えるのは localhost / 127.0.0.1 / ::1 のみです。その他のホストは https:// で指定してください。');
  if (isProduction() && isPrivateHostname(parsed.hostname) && !gatewayHostAllowlisted(parsed)) throw new HttpError(422, '本番構成では内部ホストのプロバイダー接続先は許可されていません。ROCK_AI_ALLOWED_HOSTS に接続先ホストを明示してください。');
  return (parsed.origin + parsed.pathname).replace(/\/+$/, '');
}

/** Resolves provider-specific OpenAI-compatible paths. OpenCode uses /v1/models and /openai/v1/chat/completions under its inference root. */
function providerEndpoints(provider: ProviderKind, rawBaseUrl: unknown): { baseUrl: string; modelsUrl: string; chatUrl: string } {
  const baseUrl = normalizeProviderUrl(rawBaseUrl);
  if (provider === 'opencode' || provider === 'opencode_go') {
    const root = baseUrl.replace(/\/openai\/v1$/i, '').replace(/\/v1$/i, '');
    return { baseUrl, modelsUrl: root + '/v1/models', chatUrl: root + '/openai/v1/chat/completions' };
  }
  return { baseUrl, modelsUrl: baseUrl + '/models', chatUrl: baseUrl + '/chat/completions' };
}

// deep-research and search-api models are Responses/Search API-only and reject function tools; they must not be offered for the read-only tool assistant.
const OPENAI_NON_CHAT = /embedding|moderation|tts|whisper|transcribe|dall-e|audio|realtime|image|sora|search-preview|search-api|deep-research|computer-use|babbage|davinci|curie|instruct|(?:^|[-/])ada(?:-|$)/i;

/** OpenAI's /models endpoint does not advertise reasoning capabilities. Known reasoning-capable families only. */
export function isOpenAiReasoningModel(id: string): boolean {
  return /^(?:o[1-9](?:-|$)|gpt-[5-9](?:[.-]|$)|codex)/i.test(id.trim());
}

/**
 * Effort values accepted by OpenAI reasoning models, grouped by generation.
 * gpt-5 / gpt-5-mini / gpt-5-nano: minimal~high. gpt-5.2+: adds xhigh. gpt-5.6+: adds max.
 * gpt-6*: low~max (no minimal). Unknown reasoning-capable models fall back to the conservative low~high.
 */
export function openaiEffortsFor(id: string): string[] {
  const lower = id.trim().toLowerCase();
  if (/chat-latest|deep-research|search-api/.test(lower)) return [];
  if (/codex/.test(lower)) return ['low', 'medium', 'high'];
  if (/^o[1-9](?:-|$)/.test(lower)) return ['low', 'medium', 'high'];
  if (/^gpt-5-pro(?:-|$)/.test(lower)) return ['high'];
  const pro5 = /^gpt-5\.(\d+)-pro(?:-|$)/.exec(lower);
  if (pro5) return Number(pro5[1]) >= 2 ? ['medium', 'high', 'xhigh'] : ['medium', 'high'];
  const g5 = /^gpt-5\.(\d+)(?:-|$)/.exec(lower);
  if (g5) {
    const minor = Number(g5[1]);
    if (minor >= 6) return ['low', 'medium', 'high', 'xhigh', 'max'];
    if (minor >= 2) return ['low', 'medium', 'high', 'xhigh'];
    return ['low', 'medium', 'high'];
  }
  if (/^gpt-5(?:-|$)/.test(lower)) return ['minimal', 'low', 'medium', 'high'];
  if (/^gpt-6(?:\.\d+)?(?:-|$)/.test(lower)) return ['low', 'medium', 'high', 'xhigh', 'max'];
  return ['low', 'medium', 'high'];
}
function providerModelFromEntry(provider: ProviderKind, item: unknown): ProviderModel | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const raw = item as Record<string, any>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 128) return null;
  const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
  if (type && type !== 'chat') return null;
  if (provider === 'openai' && OPENAI_NON_CHAT.test(id)) return null;
  const caps = raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : null;
  if (caps?.tools && typeof caps.tools === 'object' && caps.tools.supported === false) return null;
  let efforts: string[];
  const reasoning = caps?.reasoning && typeof caps.reasoning === 'object' ? caps.reasoning : null;
  if (reasoning) {
    if (reasoning.supported === false) efforts = [];
    else {
      const list: string[] = Array.isArray(reasoning.effort)
        ? reasoning.effort.flatMap((x: unknown) => typeof x === 'string' && EFFORT_VALUES.includes(x.trim().toLowerCase() as typeof EFFORT_VALUES[number]) ? [x.trim().toLowerCase()] : [])
        : [];
      efforts = list.length ? Array.from(new Set(list)) : ['low', 'medium', 'high'];
    }
  } else if (provider === 'openai') {
    efforts = isOpenAiReasoningModel(id) ? openaiEffortsFor(id) : [];
  } else if (provider === 'opencode' || provider === 'opencode_go') efforts = ['low', 'medium', 'high'];
  else efforts = ['minimal', 'low', 'medium', 'high'];
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 128) : id;
  return { id, name, tools: true, efforts };
}

export function parseProviderModels(raw: unknown, provider?: ProviderKind): ProviderModel[] {
  if (!Array.isArray(raw)) return [];
  const out: ProviderModel[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const m = item as Record<string, any>; const id = typeof m.id === 'string' ? m.id : '';
    if (!id || id.length > 128 || m.tools === false) continue;
    if (provider === 'openai' && OPENAI_NON_CHAT.test(id)) continue;
    // Stored OpenAI caches from older builds may carry stale effort lists; derive them from the model ID on every read.
    const cachedEfforts = Array.isArray(m.efforts) ? m.efforts.filter((x: unknown): x is string => typeof x === 'string' && EFFORT_VALUES.includes(x as typeof EFFORT_VALUES[number])) : [];
    const efforts = provider === 'openai' ? (isOpenAiReasoningModel(id) ? openaiEffortsFor(id) : []) : cachedEfforts;
    out.push({ id, name: typeof m.name === 'string' && m.name ? m.name : id, tools: m.tools !== false, efforts });
    if (out.length >= MAX_PROVIDER_MODELS) break;
  }
  return out;
}

async function providerFetchModels(
  provider: ProviderKind,
  rawBaseUrl: unknown,
  apiKey: string,
  httpRequest: typeof safeRequest = safeRequest,
): Promise<{ baseUrl: string; models: ProviderModel[] }> {
  const endpoints = providerEndpoints(provider, rawBaseUrl);
  let response: { status: number; body: string };
  try {
    response = await httpRequest(endpoints.modelsUrl, { method: 'GET', headers: { authorization: 'Bearer ' + apiKey, accept: 'application/json', 'user-agent': 'Rock-CRM-AI/0.1' }, timeoutMs: providerTimeoutMs(), maxBytes: 2_000_000, policy: { rejectRedirects: true } });
  } catch (e) {
    if (e instanceof UnsafeProviderHostError) throw new HttpError(422, 'プロバイダーの接続先ホストが許可されていません。パブリックなホスト、または ROCK_AI_ALLOWED_HOSTS で許可されたホストを指定してください。');
    if (e instanceof RedirectNotAllowedError) throw new HttpError(502, 'プロバイダーがリダイレクトを返しました。接続先URLを確認してください。');
    if (e instanceof ResponseTooLargeError) throw new HttpError(502, 'プロバイダーの応答が大きすぎます。');
    if ((e as { name?: string }).name === 'AbortError') throw new HttpError(504, 'プロバイダーのモデル一覧取得がタイムアウトしました。しばらくしてから再度お試しください。');
    throw new HttpError(503, 'プロバイダーに接続できませんでした。接続先URLとネットワークを確認してください。');
  }
  if (response.status >= 300 && response.status < 400) throw new HttpError(502, 'プロバイダーがリダイレクトを返しました。接続先URLを確認してください。');
  if (response.status < 200 || response.status >= 300) {
    if (response.status === 401 || response.status === 403) throw new HttpError(422, 'APIキーが無効か、モデル一覧を取得する権限がありません。');
    if (response.status === 429) throw new HttpError(429, 'プロバイダーのレート制限に達しました。時間をおいて再度お試しください。');
    if (response.status === 404) throw new HttpError(422, 'モデル一覧のエンドポイントが見つかりません。接続先URLを確認してください。');
    throw new HttpError(502, 'プロバイダーがエラーを返しました。', 'AI_GATEWAY_ERROR');
  }
  let parsed: any; try { parsed = response.body ? JSON.parse(response.body) : {}; } catch { throw new HttpError(502, 'プロバイダーの応答を読み取れませんでした。'); }
  const data = Array.isArray(parsed?.data) ? parsed.data : [];
  const models: ProviderModel[] = []; const seen = new Set<string>();
  for (const entry of data) { const model = providerModelFromEntry(provider, entry); if (model && !seen.has(model.id)) { seen.add(model.id); models.push(model); } if (models.length >= MAX_PROVIDER_MODELS) break; }
  if (!models.length) throw new HttpError(422, '利用できるチャットモデルが見つかりませんでした。APIキー・プラン・接続先URLを確認してください。');
  models.sort((a, b) => a.id.localeCompare(b.id));
  return { baseUrl: endpoints.baseUrl, models };
}

function providerView(row: ProviderRow, config: AssistantConfigRow | null): ProviderView {
  let keyError: string | null = null;
  try { decryptSecret(row.api_key_cipher, 'プロバイダーAPIキー'); }
  catch { keyError = '保存されたAPIキーを復号できませんでした。暗号化キーの設定を確認し、APIキーを更新してください。'; }
  return {
    id: row.id, provider: row.provider, label: row.label, baseUrl: row.base_url, keyLast4: row.api_key_last4,
    models: parseProviderModels(row.models, row.provider), modelsFetchedAt: row.models_fetched_at ?? null,
    purposeScope: row.purpose_scope ?? 'general', keyVersion: Number(row.key_version ?? 1), projectId: row.project_id ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at, updatedBy: row.updated_by_name ?? null,
    keyError, inUse: Boolean(config && config.route === 'provider' && config.provider_id === row.id),
  };
}

const AI_GATEWAY_SETTINGS_COLS = `s.tenant_id, s.base_url, s.admin_key_cipher, s.admin_key_last4, s.monthly_budget_usd,
  s.updated_at, s.updated_by, s.assistant_model, s.assistant_key_cipher, s.assistant_key_token_cipher,
  s.assistant_key_last4, s.assistant_key_alias, s.assistant_key_created_at, s.assistant_updated_at`;
const AI_PROVIDER_COLS = `p.id, p.tenant_id, p.provider, p.label, p.base_url, p.api_key_cipher, p.api_key_last4,
  p.models, p.models_fetched_at, p.purpose_scope, p.key_version, p.project_id, p.created_at, p.updated_at, p.updated_by`;
const AI_ASSISTANT_CONFIG_COLS = `c.tenant_id, c.route, c.provider_id, c.model, c.effort, c.updated_at, c.updated_by`;

async function readProviderExtra(db: Db, ctx: Pick<Ctx, 'tenantId'>): Promise<ProviderExtra> {
  return db.read(async (q) => {
    const rows = (await q(`select ${AI_PROVIDER_COLS}, u.name as updated_by_name from rock.ai_provider_connection p left join rock.app_user u on u.id = p.updated_by where p.tenant_id = $1 order by p.created_at, p.id`, [ctx.tenantId])).rows as ProviderRow[];
    const config = (await q(`select ${AI_ASSISTANT_CONFIG_COLS}, u.name as updated_by_name from rock.ai_assistant_config c left join rock.app_user u on u.id = c.updated_by where c.tenant_id = $1`, [ctx.tenantId])).rows[0] as AssistantConfigRow | undefined;
    const cfg = config ?? null;
    return { rows, providers: rows.map((r) => providerView(r, cfg)), config: cfg };
  });
}

function parseEffort(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '' || raw === 'auto') return null;
  if (typeof raw !== 'string' || !EFFORT_VALUES.includes(raw as typeof EFFORT_VALUES[number])) throw new HttpError(422, 'Effortは auto / minimal / low / medium / high / xhigh / max から選択してください。');
  return raw;
}

function legacyAssistantView(row: SettingsRow | null | undefined, options: { adminKeyError?: string | null; keys?: KeyRow[] | null; keysTruncated?: boolean; gatewayError?: string | null; models?: ModelRow[] | null; effort?: string | null } = {}): AssistantView {
  const rawCipher = row?.assistant_key_cipher ?? null;
  const configured = Boolean(row?.assistant_model && rawCipher);
  const base: AssistantView = {
    configured, available: false, route: configured ? 'litellm' : null, model: row?.assistant_model ?? null,
    effort: options.effort ?? null, providerId: null, provider: null, providerLabel: null,
    keyLast4: row?.assistant_key_last4 ?? null, keyAlias: row?.assistant_key_alias ?? null,
    createdAt: row?.assistant_key_created_at ?? null, updatedAt: row?.assistant_updated_at ?? null,
    updatedBy: row?.assistant_updated_by_name ?? null, error: null,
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

function providerAssistantView(extra: ProviderExtra): AssistantView {
  const config = extra.config;
  const provider = extra.providers.find((p) => p.id === config?.provider_id);
  const base: AssistantView = {
    configured: Boolean(config?.model && provider), available: false, route: 'provider', model: config?.model ?? null,
    effort: config?.effort ?? null, providerId: config?.provider_id ?? null, provider: provider?.provider ?? null,
    providerLabel: provider?.label ?? null, keyLast4: provider?.keyLast4 ?? null, keyAlias: null, createdAt: null,
    updatedAt: config?.updated_at ?? null, updatedBy: config?.updated_by_name ?? null, error: null,
  };
  if (!config) return base;
  if (!provider) return { ...base, configured: false, error: '接続先プロバイダーが見つかりません。プロバイダー接続を確認するか、アシスタントを無効化してください。' };
  if (provider.keyError) return { ...base, error: provider.keyError };
  try { providerEndpoints(provider.provider, provider.baseUrl); }
  catch { return { ...base, error: 'プロバイダーの接続先URLが現在のポリシーで許可されていません。接続先URLを確認してください。' }; }
  const model = provider.models.find((m) => m.id === config.model);
  if (!model) return { ...base, error: '選択されたモデルがプロバイダーのモデル一覧に見つかりません。モデルを選び直すか、接続を確認してください。' };
  if (config.effort && !model.efforts.includes(config.effort)) return { ...base, error: '選択されたEffortはこのモデルでは利用できません。Effortを選び直してください。' };
  return { ...base, available: true };
}

function assistantViewFor(row: SettingsRow | null | undefined, extra: ProviderExtra, options: { adminKeyError?: string | null; keys?: KeyRow[] | null; keysTruncated?: boolean; gatewayError?: string | null; models?: ModelRow[] | null } = {}): AssistantView {
  if (extra.config?.route === 'provider') return providerAssistantView(extra);
  return legacyAssistantView(row, { ...options, effort: extra.config?.route === 'litellm' ? extra.config.effort : null });
}

const EMPTY_ASSISTANT = (): AssistantView => legacyAssistantView(null);


async function readConfig(db: Db, ctx: Ctx): Promise<{ row: SettingsRow | null; config: GatewayConfig | null; adminKeyError: string | null }> {
  return db.read(async (q) => {
    const row = (await q(`select ${AI_GATEWAY_SETTINGS_COLS}, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1`, [ctx.tenantId])).rows[0] as SettingsRow | undefined;
    if (!row) return { row: null, config: null, adminKeyError: null };
    let adminKey: string | null = null; let adminKeyError: string | null = null;
    if (row.admin_key_cipher) {
      try { adminKey = decryptSecret(row.admin_key_cipher); }
      catch (e) {
        if (e instanceof HttpError) adminKeyError = e.message;
        else {
          logServerError(newErrorId(), 'ai_gateway.decrypt_admin_key', e, { tenantId: ctx.tenantId });
          adminKeyError = '保存された管理者キーを復号できませんでした。管理者キーを再入力してください。';
        }
      }
    }
    const config: GatewayConfig = { baseUrl: row.base_url, adminKey, monthlyBudgetUsd: row.monthly_budget_usd === null ? null : Number(row.monthly_budget_usd) };
    return { row, config, adminKeyError };
  });
}

async function remoteFetch<T = unknown>(config: GatewayConfig, method: string, path: string, body?: unknown): Promise<T> {
  if (!config.adminKey) throw new HttpError(409, 'LiteLLMの管理者キーが設定されていません。');
  let baseUrl: string;
  try { baseUrl = normalizeBaseUrl(config.baseUrl); }
  catch { throw new HttpError(503, 'LiteLLMの接続先URLが現在のポリシーで許可されていません。接続設定を確認してください。'); }
  let response: { status: number; body: string };
  try {
    response = await safeRequest(baseUrl + path, {
      method,
      headers: { authorization: 'Bearer ' + config.adminKey, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      timeoutMs: remoteTimeoutMs(),
      maxBytes: MAX_REMOTE_BYTES,
      policy: { rejectRedirects: true },
    });
  } catch (e) {
    if (e instanceof UnsafeProviderHostError) throw new HttpError(503, 'LiteLLMの接続先ホストが許可されていません。パブリックなホストか、ROCK_AI_ALLOWED_HOSTS に許可したホストを指定してください。');
    if (e instanceof RedirectNotAllowedError) throw new HttpError(502, 'LiteLLMがリダイレクトを返しました。接続先URLを確認してください。');
    if (e instanceof ResponseTooLargeError) throw new HttpError(502, 'LiteLLMの応答が大きすぎます。');
    if ((e as { name?: string }).name === 'AbortError') throw new HttpError(504, 'LiteLLMへの接続がタイムアウトしました。');
    throw new HttpError(503, 'LiteLLMに接続できませんでした。接続先URLとネットワークを確認してください。');
  }
  if (response.status >= 300 && response.status < 400) throw new HttpError(502, 'LiteLLMがリダイレクトを返しました。接続先URLを確認してください。');
  if (response.status < 200 || response.status >= 300) {
    if (response.status === 401 || response.status === 403) throw new HttpError(502, 'LiteLLMの認証に失敗しました。管理者キーを確認してください。');
    if (response.status === 404) throw new HttpError(404, 'LiteLLMのAPIエンドポイントまたは対象リソースが見つかりません。接続先URLと対象を確認してください。');
    if (response.status === 429) throw new HttpError(429, 'LiteLLMのレート制限または予算上限に達しました。');
    if (response.status === 400 || response.status === 409 || response.status === 422) throw new HttpError(422, 'LiteLLMがリクエストを拒否しました。入力内容やキー名の重複を確認してください。');
    throw new HttpError(502, 'LiteLLMがエラーを返しました。', 'AI_GATEWAY_ERROR');
  }
  try { return (response.body ? JSON.parse(response.body) : {}) as T; } catch { throw new HttpError(502, 'LiteLLMの応答を読み取れませんでした。'); }
}

async function tryRun<T>(fn: () => Promise<T>): Promise<{ ok: true; data: T; ms: number } | { ok: false; error: string; ms: number }> {
  const started = Date.now();
  try { return { ok: true, data: await fn(), ms: Date.now() - started }; }
  catch (e) {
    if (e instanceof HttpError) return { ok: false, error: e.message, ms: Date.now() - started };
    logServerError(newErrorId(), 'ai_gateway.remote', e);
    return { ok: false, error: 'LiteLLMとの通信に失敗しました。', ms: Date.now() - started };
  }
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
  catch (e) { logServerError(newErrorId(), 'ai_gateway.audit', e, { action: entry.action, outcome: entry.outcome }); }
}

async function buildOverview(db: Db, ctx: Ctx) {
  const { row, config, adminKeyError } = await readConfig(db, ctx);
  const extra = await readProviderExtra(db, ctx);
  const policyGate = await evaluateExternalAiGate(db);
  const present = (view: AssistantView): AssistantView => {
    if (policyGate.allowed || !view.configured) return view;
    return { ...view, available: false, error: view.error ?? policyGate.message ?? '環境の外部送信ポリシーによりAIアシスタントは無効です。' };
  };
  const checkedAt = new Date().toISOString();
  const budgets = config?.monthlyBudgetUsd ?? null;
  if (!row || !config) {
    return { configured: false, settings: { baseUrl: '', hasAdminKey: false, adminKeyLast4: null, monthlyBudgetUsd: null, updatedAt: null, updatedBy: null }, connection: { connected: false, latencyMs: null, error: null, checkedAt }, models: [] as ModelRow[], keys: [] as KeyRow[], keysTruncated: false, keyLimit: KEY_PAGE_SIZE * MAX_KEY_PAGES, usage: emptyUsage(null), providers: extra.providers, assistant: present(assistantViewFor(null, extra)), errors: {} as Record<string, string> };
  }
  const settings = settingsView(row); const errors: Record<string, string> = {};
  if (adminKeyError) {
    return { configured: true, settings, connection: { connected: false, latencyMs: null, error: adminKeyError + ' 接続設定から管理者キーを再入力して保存してください。', checkedAt }, models: [], keys: [], keysTruncated: false, keyLimit: KEY_PAGE_SIZE * MAX_KEY_PAGES, usage: emptyUsage(budgets), providers: extra.providers, assistant: present(assistantViewFor(row, extra, { adminKeyError })), errors };
  }
  if (!config.adminKey) {
    return { configured: true, settings, connection: { connected: false, latencyMs: null, error: 'LiteLLMの管理者キーが設定されていません。', checkedAt }, models: [], keys: [], usage: emptyUsage(budgets), providers: extra.providers, assistant: present(assistantViewFor(row, extra)), errors };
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
    providers: extra.providers,
    assistant: present(assistantViewFor(row, extra, {
      keys: keysAttempt.ok ? keys : null, keysTruncated: keyList.truncated,
      models: modelsAttempt.ok ? modelsAttempt.data : null,
      gatewayError: keysAttempt.ok && modelsAttempt.ok ? null : 'gateway_unavailable',
    })),
  };
}

async function requireGateway(db: Db, ctx: Ctx): Promise<GatewayConfig> {
  const { row, config, adminKeyError } = await readConfig(db, ctx);
  if (!row || !config) throw new HttpError(409, '先にLiteLLMの接続設定を保存してください。');
  if (adminKeyError) throw new HttpError(503, '保存された管理者キーを復号できませんでした。接続設定から管理者キーを再入力して保存してください。', 'AI_CONFIG_UNAVAILABLE');
  if (!config.adminKey) throw new HttpError(409, 'LiteLLMの管理者キーを設定してください。');
  return config;
}

/**
 * Resolves the server-side runtime for Rock's read-only AI assistant. Regular users never receive key material or
 * upstream error details; admins get the detailed status in the AI gateway overview instead.
 */
export async function loadAssistantRuntime(db: Db, ctx: Ctx): Promise<{ ok: true; runtime: AssistantRuntime } | { ok: false; reason: 'not_configured' | 'unavailable' | 'policy_blocked'; message?: string }> {
  if (dealSummaryTrialEnabled()) {
    return { ok: false, reason: 'policy_blocked' as const, message: '要約試行環境では通常の AI アシスタント実送信を停止しています。' };
  }
  const gate = await evaluateExternalAiGate(db);
  if (!gate.allowed) return { ok: false, reason: 'policy_blocked' as const, message: gate.message ?? '環境の外部送信ポリシーによりAIアシスタントは無効です。' };
  return db.read(async (q) => {
    const cfg = (await q(`select ${AI_ASSISTANT_CONFIG_COLS} from rock.ai_assistant_config c where c.tenant_id = $1`, [ctx.tenantId])).rows[0] as AssistantConfigRow | undefined;
    if (cfg?.route === 'provider') {
      if (!cfg.provider_id || !cfg.model) return { ok: false, reason: 'unavailable' as const };
      const provider = (await q(`select ${AI_PROVIDER_COLS} from rock.ai_provider_connection p where p.tenant_id = $1 and p.id = $2`, [ctx.tenantId, cfg.provider_id])).rows[0] as ProviderRow | undefined;
      if (!provider) return { ok: false, reason: 'unavailable' as const };
      if (provider.purpose_scope === 'deal_summary_trial') {
        return { ok: false, reason: 'policy_blocked' as const, message: '要約試行専用のプロバイダー接続は通常のアシスタントでは利用できません。' };
      }
      try {
        const endpoints = providerEndpoints(provider.provider, provider.base_url);
        const apiKey = decryptSecret(provider.api_key_cipher, 'プロバイダーAPIキー');
        const model = parseProviderModels(provider.models, provider.provider).find((m) => m.id === cfg.model);
        if (!model) return { ok: false, reason: 'unavailable' as const };
        if (cfg.effort && !model.efforts.includes(cfg.effort)) return { ok: false, reason: 'unavailable' as const };
        return { ok: true as const, runtime: { kind: 'provider' as const, chatUrl: endpoints.chatUrl, apiKey, model: cfg.model, effort: cfg.effort, provider: provider.provider, providerId: provider.id, providerLabel: provider.label, useResponsesApi: provider.provider === 'openai' && model.efforts.length > 0 } };
      } catch { return { ok: false, reason: 'unavailable' as const }; }
    }
    const row = (await q(`select ${AI_GATEWAY_SETTINGS_COLS} from rock.ai_gateway_settings s where s.tenant_id = $1`, [ctx.tenantId])).rows[0] as SettingsRow | undefined;
    if (!row || !row.assistant_model || !hasAssistantKey(row)) return { ok: false, reason: 'not_configured' as const };
    if (!row.admin_key_cipher) return { ok: false, reason: 'unavailable' as const };
    try {
      const baseUrl = normalizeBaseUrl(row.base_url);
      decryptSecret(row.admin_key_cipher);
      const virtualKey = row.assistant_key_cipher ? decryptSecret(row.assistant_key_cipher, 'AIアシスタント用キー') : '';
      if (!virtualKey) return { ok: false, reason: 'unavailable' as const };
      const effort = cfg?.route === 'litellm' ? cfg.effort : null;
      return { ok: true as const, runtime: { kind: 'litellm' as const, chatUrl: baseUrl + '/v1/chat/completions', apiKey: virtualKey, model: row.assistant_model, effort } };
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

export function mountAiGateway(app: Hono<AppEnv>, db: Db, opts?: { httpRequest?: typeof safeRequest }): void {
  const modelHttpRequest = opts?.httpRequest ?? safeRequest;
  app.get('/ai-gateway', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.read');
    return c.json(await buildOverview(db, ctx));
  });

  // ADR-0006 environment-level controls. The emergency stop is stored in Rock and checked before each model call/MCP response.
  app.get('/ai-gateway/policy', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_policy.read');
    return c.json(await readAiPolicyStatus(db));
  });

  app.post('/ai-gateway/emergency-stop', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_policy.emergency_stop');
    await setEmergencyStop(db, ctx, true);
    return c.json(await readAiPolicyStatus(db));
  });

  app.post('/ai-gateway/emergency-resume', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_policy.emergency_resume');
    await setEmergencyStop(db, ctx, false);
    return c.json(await readAiPolicyStatus(db));
  });

  // ADR-0006: an administrator can enable/disable external AI transmission from the WebUI.
  // The first explicit true/false is persisted environment-wide and overrides the legacy env default for this switch;
  // enabling is refused in real/undeclared/expired environments and while emergency-stopped (audited).
  app.put('/ai-gateway/external-ai', async (c) => {
    const PUBLIC_CODES = new Set(['NOT_ADMIN', 'INVALID_VALUE', 'EXTERNAL_AI_NOT_ALLOWED', 'EMERGENCY_STOPPED']);
    try {
      const ctx = c.var.ctx;
      if (!ctx.isAdmin) {
        await recordDenied(db, ctx, 'ai_policy.external_ai_update', 'ai_gateway', '', { reason: 'NOT_ADMIN', operation: 'update' });
        const err = new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN');
        err.denialAudited = true;
        throw err;
      }
      const rawBody = await readJson(c);
      if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
        throw new HttpError(422, '外部AI送信の有効・無効は真偽値で指定してください。', 'INVALID_VALUE');
      }
      const record = rawBody as Record<string, unknown>;
      if (Object.keys(record).some((k) => k !== 'enabled') || typeof record.enabled !== 'boolean') {
        throw new HttpError(422, '外部AI送信の有効・無効は真偽値で指定してください。', 'INVALID_VALUE');
      }
      await setExternalAiEnabled(db, ctx, record.enabled);
      return c.json(await readAiPolicyStatus(db));
    } catch (e) {
      if (e instanceof HttpError) {
        const code = e.code && PUBLIC_CODES.has(e.code) ? e.code : defaultErrorCode(e.status);
        return jsonError(c, e.status, e.message, code, { errorId: e.errorId, cause: e, alreadyLogged: Boolean(e.errorId), preserveMessage: true });
      }
      throw e;
    }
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
      const savedRow = (await q(`select ${AI_GATEWAY_SETTINGS_COLS}, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1`, [ctx.tenantId])).rows[0] as SettingsRow;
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

  const readAssistantRow = (tenantId: string) => db.read(async (q) => (await q(`select ${AI_GATEWAY_SETTINGS_COLS}, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1`, [tenantId])).rows[0] as SettingsRow | undefined);
  const readAssistantConfig = (tenantId: string) => db.read(async (q) => ((await q(`select ${AI_ASSISTANT_CONFIG_COLS}, u.name as updated_by_name from rock.ai_assistant_config c left join rock.app_user u on u.id = c.updated_by where c.tenant_id = $1`, [tenantId])).rows[0] ?? null) as AssistantConfigRow | null);
  const requireProviderRow = (tenantId: string, rawId: string) => {
    if (!isUuid(rawId)) throw new HttpError(404, '接続先プロバイダーが見つかりません。');
    return db.read(async (q) => {
      const row = (await q(`select ${AI_PROVIDER_COLS} from rock.ai_provider_connection p where p.tenant_id = $1 and p.id = $2`, [tenantId, rawId])).rows[0] as ProviderRow | undefined;
      if (!row) throw new HttpError(404, '接続先プロバイダーが見つかりません。');
      return row;
    });
  };
  const readProviderViewById = async (tenantId: string, id: string): Promise<ProviderView> => {
    const extra = await readProviderExtra(db, { tenantId });
    const found = extra.providers.find((p) => p.id === id);
    if (!found) throw new HttpError(404, '接続先プロバイダーが見つかりません。');
    return found;
  };

  // Admin-gated model list fetch when the trial flag is active or the connection is trial-scoped.
  const guardTrialModelListFetch = async (
    ctx: Ctx,
    provider: ProviderKind,
    normalizedBase: string,
    purposeScope: ProviderScope,
    operation: string,
    targetId: string | null,
  ): Promise<void> => {
    if (!dealSummaryTrialEnabled() && purposeScope !== 'deal_summary_trial') return;
    // Trial-scoped connections always require the dedicated trial flag enabled.
    if (!dealSummaryTrialEnabled()) {
      throw new HttpError(403, '要約試行専用接続のモデル一覧取得には ROCK_DEAL_SUMMARY_TRIAL_ENABLED=true が必要です。', 'TRIAL_FLAG_DISABLED');
    }
    if (provider !== 'openai' || normalizedBase.replace(/\/+$/, '') !== 'https://api.openai.com/v1') {
      throw new HttpError(403, '要約試行では https://api.openai.com/v1/models 以外のモデル一覧取得は許可されていません。', 'AI_MODEL_LIST_BLOCKED');
    }
    await db.write(async (q) => {
      let envCtl;
      try {
        envCtl = await readRuntimeControlInTx(q, 'share');
      } catch {
        throw new HttpError(503, '環境制御行の読み取りまたはロックに失敗したためモデル一覧を取得できません。', 'ENV_CONTROL_MISSING');
      }
      if (!envCtl.exists) {
        throw new HttpError(503, '環境制御行が存在しないためモデル一覧を取得できません。', 'ENV_CONTROL_MISSING');
      }
      if (envCtl.runtimeStopped) {
        throw new HttpError(403, '緊急停止中のためモデル一覧を取得できません。', 'EMERGENCY_STOPPED');
      }
      const tsRow = (await q('select clock_timestamp() as ts')).rows[0] as { ts: Date | string };
      const dbNow = tsRow.ts instanceof Date ? tsRow.ts : new Date(tsRow.ts);
      const dbNowMs = dbNow.getTime();
      const policy = resolveDataPolicy(process.env, dbNow);
      const gate = externalAiGateForPolicy(policy, envCtl);
      if (!gate.allowed) {
        throw new HttpError(403, gate.message ?? '外部 AI 送信が無効のためモデル一覧を取得できません。', gate.reason);
      }
      const trialCtl = (await q(
        'select stage, stopped, started_at, expires_at from rock.deal_summary_trial_control where singleton = true and tenant_id = $1 for share',
        [ctx.tenantId],
      )).rows[0] as { stage?: string; stopped?: boolean; started_at?: string | Date | null; expires_at?: string | Date | null } | undefined;
      if (!trialCtl) {
        throw new HttpError(503, '試行制御行が存在しないためモデル一覧を取得できません。', 'TRIAL_CONTROL_MISSING');
      }
      if (trialCtl.stage !== '2' && trialCtl.stage !== '3') {
        throw new HttpError(403, '段階 2 以降でのみモデル一覧を取得できます。', 'TRIAL_STAGE_BLOCKED');
      }
      if (trialCtl.stopped) {
        throw new HttpError(403, '試行が停止中のためモデル一覧を取得できません。', 'TRIAL_STOPPED');
      }
      const synExpMs = policy.syntheticOnly ? Date.parse(policy.syntheticOnly.expiresAt) : NaN;
      const win = checkTrialWindow(trialCtl, dbNowMs, synExpMs);
      if (!win.ok) {
        throw new HttpError(403, win.message, win.code);
      }
      await recordAudit(q, ctx, {
        action: 'ai_gateway.provider_models_fetch_planned',
        objectType: 'ai_provider_connection',
        objectId: targetId ?? 'new',
        detail: { operation, provider, modelsUrl: 'https://api.openai.com/v1/models', purposeScope },
      });
    });
  };

  // ---- Direct AI provider connections (ChatGPT/OpenAI API, OpenCode, OpenCode Go, generic OpenAI-compatible) ----
  app.post('/ai-gateway/providers', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.provider_create');
    const b = only(await readJson(c), ['provider', 'label', 'baseUrl', 'apiKey', 'purposeScope', 'projectId']);
    if (typeof b.provider !== 'string' || !PROVIDER_KINDS.includes(b.provider as ProviderKind)) throw new HttpError(422, 'プロバイダー種別は openai / opencode / opencode_go / custom から選択してください。');
    const provider = b.provider as ProviderKind;
    let projectId: string | null = null;
    if (b.projectId !== undefined && b.projectId !== null && b.projectId !== '') {
      projectId = cleanString(b.projectId, 'プロジェクト識別子', 128);
    }
    let purposeScope: ProviderScope = 'general';
    if (b.purposeScope !== undefined) {
      if (b.purposeScope !== 'general' && b.purposeScope !== 'deal_summary_trial') {
        throw new HttpError(422, 'purposeScope は general または deal_summary_trial を指定してください。');
      }
      purposeScope = b.purposeScope;
    }
    if (dealSummaryTrialEnabled() && purposeScope === 'general') {
      purposeScope = 'deal_summary_trial';
    }
    let label = PROVIDER_DEFAULTS[provider].label;
    if (b.label !== undefined && b.label !== null && b.label !== '') {
      if (typeof b.label !== 'string') throw new HttpError(422, '接続名は文字列で入力してください。');
      label = b.label.trim();
      if (label.length < 1 || label.length > 60) throw new HttpError(422, '接続名は1〜60文字で入力してください。');
    }
    const rawBase = b.baseUrl === undefined || b.baseUrl === null || b.baseUrl === '' ? PROVIDER_DEFAULTS[provider].baseUrl : b.baseUrl;
    if (!rawBase) throw new HttpError(422, 'プロバイダーの接続先URLを入力してください。');
    const normalizedBase = normalizeProviderUrl(rawBase);
    const apiKey = validateProviderApiKey(b.apiKey);
    await guardTrialModelListFetch(ctx, provider, normalizedBase, purposeScope, 'create', null);
    const fetched = await providerFetchModels(provider, normalizedBase, apiKey, modelHttpRequest);
    const keyCipher = encryptSecret(apiKey); const last4 = apiKey.slice(-4);
    let providerId = '';
    try {
      providerId = await db.write(async (q) => {
        await q("select pg_advisory_xact_lock(hashtext('rock_ai_provider_limit:' || $1))", [ctx.tenantId]);
        const countRow = (await q('select count(*)::int as n from rock.ai_provider_connection where tenant_id = $1', [ctx.tenantId])).rows[0] as { n: number };
        if (countRow.n >= MAX_PROVIDERS) throw new HttpError(422, 'プロバイダー接続は最大' + MAX_PROVIDERS + '件まで登録できます。');
        const inserted = (await q('insert into rock.ai_provider_connection (tenant_id, provider, label, base_url, api_key_cipher, api_key_last4, models, models_fetched_at, purpose_scope, key_version, project_id, created_by, updated_by) values ($1,$2,$3,$4,$5,$6,$7::jsonb,now(),$8,1,$9,$10,$10) returning id', [ctx.tenantId, provider, label, fetched.baseUrl, keyCipher, last4, JSON.stringify(fetched.models), purposeScope, projectId, ctx.userId])).rows[0] as { id: string };
        await recordAudit(q, ctx, { action: 'ai_gateway.provider_created', objectType: 'ai_provider_connection', objectId: inserted.id, detail: { provider, label, baseUrl: fetched.baseUrl, keyLast4: last4, modelCount: fetched.models.length, purposeScope, projectId } });
        return inserted.id;
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new HttpError(422, '同じ名前のプロバイダー接続が既にあります。別の名前にしてください。');
      throw e;
    }
    return c.json({ provider: await readProviderViewById(ctx.tenantId, providerId) }, 201);
  });

  app.put('/ai-gateway/providers/:id', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.provider_update');
    const row = await requireProviderRow(ctx.tenantId, c.req.param('id'));
    const b = only(await readJson(c), ['label', 'baseUrl', 'apiKey', 'projectId']);
    if (Object.keys(b).length === 0) throw new HttpError(422, '更新する項目を指定してください。');
    let nextLabel: string | null = null;
    if (b.label !== undefined) {
      if (typeof b.label !== 'string') throw new HttpError(422, '接続名は文字列で入力してください。');
      nextLabel = b.label.trim(); if (nextLabel.length < 1 || nextLabel.length > 60) throw new HttpError(422, '接続名は1〜60文字で入力してください。');
    }
    let nextProjectId: string | null | undefined = undefined;
    if (b.projectId !== undefined) {
      nextProjectId = (b.projectId === null || b.projectId === '') ? null : cleanString(b.projectId, 'プロジェクト識別子', 128);
    }
    const projectChanged = nextProjectId !== undefined && nextProjectId !== row.project_id;
    let requestedBase: string | null = null;
    if (b.baseUrl !== undefined) requestedBase = normalizeProviderUrl(b.baseUrl);
    let newApiKey: string | null = null;
    if (b.apiKey !== undefined) newApiKey = validateProviderApiKey(b.apiKey);
    const baseChanged = requestedBase !== null && requestedBase !== row.base_url;
    // Never send an already-stored key to a new destination. Changing the destination requires entering the key again.
    if (baseChanged && !newApiKey) throw new HttpError(422, '接続先URLを変更する場合は、新しいAPIキーも入力してください。');
    const keyChanged = Boolean(newApiKey);
    let fetchedBaseUrl = row.base_url; let fetchedModels: ProviderModel[] | null = null;
    if (keyChanged) {
      await guardTrialModelListFetch(ctx, row.provider, requestedBase ?? row.base_url, row.purpose_scope, 'update', row.id);
      const fetched = await providerFetchModels(row.provider, requestedBase ?? row.base_url, newApiKey!, modelHttpRequest);
      fetchedBaseUrl = fetched.baseUrl; fetchedModels = fetched.models;
    }
    if (!keyChanged && nextLabel === null && !projectChanged) {
      // Nothing effective changed (for example the same canonical base URL was submitted without a new key).
      return c.json({ provider: await readProviderViewById(ctx.tenantId, row.id) });
    }
    try {
      await db.write(async (q) => {
        if (keyChanged) {
          // Only update columns owned by this request. Omitted label is preserved from the current row (COALESCE), so a concurrent label-only edit cannot lose a rotated key and vice versa.
          const result = await q('update rock.ai_provider_connection set label=coalesce($3,label), base_url=$4, api_key_cipher=$5, api_key_last4=$6, models=$7::jsonb, models_fetched_at=now(), key_version=key_version+1, project_id=case when $9::boolean then $10 else project_id end, updated_by=$8, updated_at=now() where tenant_id=$1 and id=$2 returning id, provider, label, base_url, models, key_version, project_id', [ctx.tenantId, row.id, nextLabel, fetchedBaseUrl, encryptSecret(newApiKey!), newApiKey!.slice(-4), JSON.stringify(fetchedModels), ctx.userId, nextProjectId !== undefined, nextProjectId ?? null]);
          const saved = result.rows[0] as { id: string; provider: ProviderKind; label: string; base_url: string; models: unknown; key_version: number; project_id: string | null } | undefined;
          if (!saved) throw new HttpError(404, '接続先プロバイダーが見つかりません。');
          // Auto-revoke any deal_summary trial permit bound to this connection on key/destination/project change.
          await q('update rock.deal_summary_trial_permit set stopped = true, updated_at = clock_timestamp() where tenant_id = $1 and connection_id = $2 and stopped = false', [ctx.tenantId, saved.id]);
          await recordAudit(q, ctx, { action: 'ai_gateway.provider_updated', objectType: 'ai_provider_connection', objectId: saved.id, detail: { provider: saved.provider, label: saved.label, baseUrl: saved.base_url, labelChanged: saved.label !== row.label, baseUrlChanged: saved.base_url !== row.base_url, keyChanged: true, projectChanged, keyVersion: Number(saved.key_version), modelCount: parseProviderModels(saved.models, saved.provider).length } });
          return;
        }
        const result = await q('update rock.ai_provider_connection set label=coalesce($3,label), project_id=case when $5::boolean then $6 else project_id end, updated_by=$4, updated_at=now() where tenant_id=$1 and id=$2 returning id, provider, label, base_url, models', [ctx.tenantId, row.id, nextLabel, ctx.userId, nextProjectId !== undefined, nextProjectId ?? null]);
        const saved = result.rows[0] as { id: string; provider: ProviderKind; label: string; base_url: string; models: unknown } | undefined;
        if (!saved) throw new HttpError(404, '接続先プロバイダーが見つかりません。');
        if (projectChanged) {
          await q('update rock.deal_summary_trial_permit set stopped = true, updated_at = clock_timestamp() where tenant_id = $1 and connection_id = $2 and stopped = false', [ctx.tenantId, saved.id]);
        }
        await recordAudit(q, ctx, { action: 'ai_gateway.provider_updated', objectType: 'ai_provider_connection', objectId: saved.id, detail: { provider: saved.provider, label: saved.label, baseUrl: saved.base_url, labelChanged: saved.label !== row.label, baseUrlChanged: false, keyChanged: false, projectChanged, modelCount: parseProviderModels(saved.models, saved.provider).length } });
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new HttpError(422, '同じ名前のプロバイダー接続が既にあります。別の名前にしてください。');
      throw e;
    }
    return c.json({ provider: await readProviderViewById(ctx.tenantId, row.id) });
  });

  app.post('/ai-gateway/providers/:id/refresh', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.provider_refresh');
    const row = await requireProviderRow(ctx.tenantId, c.req.param('id'));
    await guardTrialModelListFetch(ctx, row.provider, row.base_url, row.purpose_scope, 'refresh', row.id);
    let apiKey: string;
    try { apiKey = decryptSecret(row.api_key_cipher, 'プロバイダーAPIキー'); }
    catch { throw new HttpError(503, '保存されたAPIキーを復号できませんでした。APIキーを更新してください。'); }
    const fetched = await providerFetchModels(row.provider, row.base_url, apiKey, modelHttpRequest);
    await db.write(async (q) => {
      // Update only the model cache and only if the credential/destination snapshot used for the fetch is still current.
      const updated = await q('update rock.ai_provider_connection set models=$3::jsonb, models_fetched_at=now(), updated_by=$4, updated_at=now() where tenant_id=$1 and id=$2 and base_url=$5 and api_key_cipher=$6 returning id, provider, label', [ctx.tenantId, row.id, JSON.stringify(fetched.models), ctx.userId, row.base_url, row.api_key_cipher]);
      const saved = updated.rows[0] as { id: string; provider: ProviderKind; label: string } | undefined;
      if (!saved) {
        const exists = await q('select id from rock.ai_provider_connection where tenant_id=$1 and id=$2', [ctx.tenantId, row.id]);
        throw exists.rows[0] ? new HttpError(409, '接続設定が別の操作で変更されました。状態を更新してから再度お試しください。') : new HttpError(404, '接続先プロバイダーが見つかりません。');
      }
      await recordAudit(q, ctx, { action: 'ai_gateway.provider_models_refreshed', objectType: 'ai_provider_connection', objectId: saved.id, detail: { provider: saved.provider, label: saved.label, modelCount: fetched.models.length } });
    });
    return c.json({ provider: await readProviderViewById(ctx.tenantId, row.id) });
  });

  app.delete('/ai-gateway/providers/:id', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.provider_delete');
    const row = await requireProviderRow(ctx.tenantId, c.req.param('id'));
    const cfg = await readAssistantConfig(ctx.tenantId);
    if (cfg?.route === 'provider' && cfg.provider_id === row.id) throw new HttpError(409, 'AIアシスタントで使用中のプロバイダー接続は削除できません。別の接続へ変更するか、アシスタントを無効化してください。');
    try {
      await db.write(async (q) => {
        const deleted = await q('delete from rock.ai_provider_connection where tenant_id=$1 and id=$2 returning id, provider, label', [ctx.tenantId, row.id]);
        const saved = deleted.rows[0] as { id: string; provider: ProviderKind; label: string } | undefined;
        if (!saved) throw new HttpError(404, '接続先プロバイダーが見つかりません。');
        await recordAudit(q, ctx, { action: 'ai_gateway.provider_deleted', objectType: 'ai_provider_connection', objectId: saved.id, detail: { provider: saved.provider, label: saved.label } });
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23503') throw new HttpError(409, 'AIアシスタントで使用中のプロバイダー接続は削除できません。アシスタントを無効化してください。');
      throw e;
    }
    return c.json({ deleted: true });
  });

  // ---- Assistant settings (provider route or legacy LiteLLM virtual-key route) ----
  app.put('/ai-gateway/assistant', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.assistant_update');
    const b = only(await readJson(c), ['model', 'rotate', 'effort', 'route', 'providerId']);
    if (b.route !== undefined && b.route !== 'litellm' && b.route !== 'provider') throw new HttpError(422, 'routeは provider または litellm を指定してください。');
    const route: 'provider' | 'litellm' = b.route === 'provider' ? 'provider' : 'litellm';
    if (b.rotate !== undefined && typeof b.rotate !== 'boolean') throw new HttpError(422, 'rotateは真偽値で指定してください。');
    const rotate = b.rotate === true;
    const effort = parseEffort(b.effort);
    if (route === 'provider') {
      if (rotate) throw new HttpError(422, 'rotateはLiteLLM経路でのみ指定できます。');
      const providerId = typeof b.providerId === 'string' ? b.providerId.trim() : '';
      if (!isUuid(providerId)) throw new HttpError(422, 'プロバイダー接続を指定してください。');
      const model = cleanString(b.model, 'モデル', 128);
      // Early validation produces clear errors; the authoritative checks run again on the locked provider row inside the transaction below.
      const precheck = await requireProviderRow(ctx.tenantId, providerId);
      if (precheck.purpose_scope === 'deal_summary_trial') {
        throw new HttpError(403, '要約試行専用のプロバイダー接続は通常の AI アシスタントに設定できません。', 'TRIAL_CONNECTION_ISOLATED');
      }
      const preModels = parseProviderModels(precheck.models, precheck.provider);
      const preChosen = preModels.find((m) => m.id === model);
      if (!preChosen) throw new HttpError(422, '接続先プロバイダーのモデル一覧からモデルを選択してください。');
      if (effort && !preChosen.efforts.includes(effort)) throw new HttpError(422, '選択したEffortはこのモデルでは利用できません。');
      try { providerEndpoints(precheck.provider, precheck.base_url); decryptSecret(precheck.api_key_cipher, 'プロバイダーAPIキー'); }
      catch { throw new HttpError(503, '保存されたAPIキーまたは接続先URLを確認できません。プロバイダー接続のAPIキーを更新してください。'); }
      const legacySnapshot: { baseUrl: string | null; adminKey: string | null; previous: { tokenCipher: string | null; rawCipher: string | null; alias: string | null } | null } = { baseUrl: null, adminKey: null, previous: null };
      await db.write(async (q) => {
        const locked = (await q('select p.* from rock.ai_provider_connection p where p.tenant_id=$1 and p.id=$2 for share', [ctx.tenantId, providerId])).rows[0] as ProviderRow | undefined;
        if (!locked) throw new HttpError(404, '接続先プロバイダーが見つかりません。選び直してください。');
        if (locked.purpose_scope === 'deal_summary_trial') {
          throw new HttpError(403, '要約試行専用のプロバイダー接続は通常の AI アシスタントに設定できません。', 'TRIAL_CONNECTION_ISOLATED');
        }
        const lockedModels = parseProviderModels(locked.models, locked.provider);
        const lockedChosen = lockedModels.find((m) => m.id === model);
        if (!lockedChosen) throw new HttpError(422, '接続先プロバイダーのモデル一覧からモデルを選択してください。');
        if (effort && !lockedChosen.efforts.includes(effort)) throw new HttpError(422, '選択したEffortはこのモデルでは利用できません。');
        try { providerEndpoints(locked.provider, locked.base_url); decryptSecret(locked.api_key_cipher, 'プロバイダーAPIキー'); }
        catch { throw new HttpError(503, '保存されたAPIキーまたは接続先URLを確認できません。プロバイダー接続のAPIキーを更新してください。'); }
        const gw = (await q('select s.base_url, s.admin_key_cipher, s.assistant_key_cipher, s.assistant_key_token_cipher, s.assistant_key_alias from rock.ai_gateway_settings s where s.tenant_id=$1 for update', [ctx.tenantId])).rows[0] as { base_url: string; admin_key_cipher: string | null; assistant_key_cipher: string | null; assistant_key_token_cipher: string | null; assistant_key_alias: string | null } | undefined;
        if (gw && (gw.assistant_key_cipher || gw.assistant_key_token_cipher)) {
          legacySnapshot.previous = { tokenCipher: gw.assistant_key_token_cipher, rawCipher: gw.assistant_key_cipher, alias: gw.assistant_key_alias };
          try { legacySnapshot.baseUrl = normalizeBaseUrl(gw.base_url); legacySnapshot.adminKey = gw.admin_key_cipher ? decryptSecret(gw.admin_key_cipher) : null; } catch { legacySnapshot.adminKey = null; }
          await q('update rock.ai_gateway_settings set assistant_model=null, assistant_key_cipher=null, assistant_key_token_cipher=null, assistant_key_last4=null, assistant_key_alias=null, assistant_key_created_at=null, assistant_updated_by=$2, assistant_updated_at=now() where tenant_id=$1', [ctx.tenantId, ctx.userId]);
        }
        await q('insert into rock.ai_assistant_config (tenant_id, route, provider_id, model, effort, updated_by, updated_at) values ($1,$2,$3,$4,$5,$6,now()) on conflict (tenant_id) do update set route=excluded.route, provider_id=excluded.provider_id, model=excluded.model, effort=excluded.effort, updated_by=excluded.updated_by, updated_at=now()', [ctx.tenantId, 'provider', providerId, model, effort, ctx.userId]);
        await recordAudit(q, ctx, { action: 'ai_gateway.assistant_provider_saved', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { route: 'provider', providerId, provider: locked.provider, providerLabel: locked.label, model, effort } });
      });
      let legacyOldKeyRevoked: boolean | null = null;
      const previous = legacySnapshot.previous;
      if (previous && (previous.rawCipher || previous.tokenCipher)) {
        if (legacySnapshot.baseUrl && legacySnapshot.adminKey) {
          let oldToken: string | null = null; let oldRaw: string | null = null; let tokenOk = false; let rawOk = false;
          if (previous.tokenCipher) { try { oldToken = decryptSecret(previous.tokenCipher, 'AIアシスタント用キー'); tokenOk = true; } catch { tokenOk = false; } }
          if (previous.rawCipher) { try { oldRaw = decryptSecret(previous.rawCipher, 'AIアシスタント用キー'); rawOk = true; } catch { rawOk = false; } }
          if (tokenOk || rawOk) {
            try {
              const removed = await deleteGatewayKey({ baseUrl: legacySnapshot.baseUrl, adminKey: legacySnapshot.adminKey, monthlyBudgetUsd: null }, oldToken, oldRaw);
              legacyOldKeyRevoked = removed.ok;
              if (!removed.ok) await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { reason: 'provider_switch_old_key_delete_failed', alias: previous.alias } });
            } catch { legacyOldKeyRevoked = false; await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { reason: 'provider_switch_old_key_revoke_error', alias: previous.alias } }); }
          } else {
            legacyOldKeyRevoked = false;
            await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { reason: 'provider_switch_old_key_decrypt_failed', alias: previous.alias } });
          }
        } else { legacyOldKeyRevoked = false; await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { reason: 'legacy_gateway_unavailable_on_provider_switch' } }); }
      }
      // Re-read the effective state so the response is accurate even if another admin switched routes while the external revocation was in flight.
      const fresh = await readConfig(db, ctx);
      const extra = await readProviderExtra(db, ctx);
      return c.json({ assistant: assistantViewFor(fresh.row, extra), oldKeyRevoked: legacyOldKeyRevoked });
    }

    const model = cleanString(b.model, 'モデル', 128);
    const config = await requireGateway(db, ctx);
    const models = await loadModels(config);
    if (!models.some((m) => m.name === model)) throw new HttpError(422, 'LiteLLMに接続されているモデルから選択してください。');
    const current = await readAssistantRow(ctx.tenantId);
    if (current?.assistant_model === model && hasAssistantKey(current) && !rotate) {
      // Idempotent save only when the stored virtual key still exists and is active in LiteLLM.
      const keyList = await loadKeys(config);
      const activeKey = keyList.keys.find((k) => k.alias === current.assistant_key_alias);
      if (activeKey && activeKey.status === 'active') {
        const snapshot = { model: current.assistant_model, rawCipher: current.assistant_key_cipher, tokenCipher: current.assistant_key_token_cipher, alias: current.assistant_key_alias };
        const savedLegacyRow = await db.write(async (q) => {
          // Re-check on the locked settings row so a concurrent switch to the provider route cannot leave an inconsistent route/config pair.
          const locked = (await q('select s.*, (select u.name from rock.app_user u where u.id = s.updated_by) as updated_by_name, (select au.name from rock.app_user au where au.id = s.assistant_updated_by) as assistant_updated_by_name from rock.ai_gateway_settings s where s.tenant_id = $1 for update', [ctx.tenantId])).rows[0] as SettingsRow | undefined;
          if (!locked || !hasAssistantKey(locked) || locked.assistant_model !== snapshot.model || locked.assistant_key_cipher !== snapshot.rawCipher || locked.assistant_key_token_cipher !== snapshot.tokenCipher || locked.assistant_key_alias !== snapshot.alias) {
            throw new HttpError(409, 'AIアシスタントの設定が別の操作で更新されました。状態を更新してから再度お試しください。');
          }
          await q('insert into rock.ai_assistant_config (tenant_id, route, provider_id, model, effort, updated_by, updated_at) values ($1,$2,null,$3,$4,$5,now()) on conflict (tenant_id) do update set route=excluded.route, provider_id=null, model=excluded.model, effort=excluded.effort, updated_by=excluded.updated_by, updated_at=now()', [ctx.tenantId, 'litellm', model, effort, ctx.userId]);
          await recordAudit(q, ctx, { action: 'ai_gateway.assistant_config_updated', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { route: 'litellm', model, effort, keyRotated: false } });
          return locked;
        });
        const extra = await readProviderExtra(db, ctx);
        return c.json({ assistant: assistantViewFor(savedLegacyRow, extra, { models, keys: keyList.keys, keysTruncated: keyList.truncated }), oldKeyRevoked: null });
      }
      // Missing/blocked/expired key: fall through and issue a fresh key below.
    }
    const alias = 'rock-assistant-' + ctx.tenantId.slice(0, 8) + '-' + Date.now().toString(36) + '-' + randomBytes(3).toString('hex');
    const payload = { key_alias: alias, models: [model], metadata: { rock_assistant: true } };
    const hadOldKey = hasAssistantKey(current);
    await db.write((q) => recordAudit(q, ctx, { action: 'ai_gateway.assistant_key_create_requested', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { model, alias, rotate, effort, hadKey: hadOldKey } }));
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
        await q('insert into rock.ai_assistant_config (tenant_id, route, provider_id, model, effort, updated_by, updated_at) values ($1,$2,null,$3,$4,$5,now()) on conflict (tenant_id) do update set route=excluded.route, provider_id=null, model=excluded.model, effort=excluded.effort, updated_by=excluded.updated_by, updated_at=now()', [ctx.tenantId, 'litellm', model, effort, ctx.userId]);
        await recordAudit(q, ctx, { action: hadLockedKey ? 'ai_gateway.assistant_key_rotated' : 'ai_gateway.assistant_enabled', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { model, alias, effort, hadKey: hadLockedKey } });
        return { row: (await q(`select ${AI_GATEWAY_SETTINGS_COLS}, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1`, [ctx.tenantId])).rows[0] as SettingsRow, previous };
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
    return c.json({ assistant: legacyAssistantView(savedRow!, { effort }), oldKeyRevoked });
  });

  app.delete('/ai-gateway/assistant', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(db, ctx, 'ai_gateway.assistant_disable');
    const cfg = await readAssistantConfig(ctx.tenantId);
    if (cfg?.route === 'provider') {
      const snapshotMs = cfg.updated_at ? new Date(cfg.updated_at).getTime() : NaN;
      await db.write(async (q) => {
        const locked = (await q('select route, provider_id, model, effort, updated_at from rock.ai_assistant_config where tenant_id = $1 for update', [ctx.tenantId])).rows[0] as { route: string; provider_id: string | null; model: string | null; effort: string | null; updated_at: string | Date } | undefined;
        const lockedMs = locked?.updated_at ? new Date(locked.updated_at).getTime() : NaN;
        if (!locked || locked.route !== 'provider' || locked.provider_id !== cfg.provider_id || locked.model !== cfg.model || locked.effort !== cfg.effort || lockedMs !== snapshotMs) {
          throw new HttpError(409, 'AIアシスタントの設定が別の操作で更新されました。画面を更新してから再度お試しください。');
        }
        const deleted = await q("delete from rock.ai_assistant_config where tenant_id = $1 and route = 'provider' and provider_id = $2 and model = $3 and effort is not distinct from $4 returning tenant_id", [ctx.tenantId, locked.provider_id, locked.model, locked.effort]);
        if (!deleted.rows[0]) throw new HttpError(409, 'AIアシスタントの設定が別の操作で更新されました。画面を更新してから再度お試しください。');
        await recordAudit(q, ctx, { action: 'ai_gateway.assistant_provider_disabled', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { providerId: locked.provider_id, model: locked.model, effort: locked.effort } });
      });
      return c.json({ assistant: EMPTY_ASSISTANT() });
    }
    const current = await readAssistantRow(ctx.tenantId);
    const legacyEffort = cfg?.route === 'litellm' ? cfg.effort : null;
    if (!hasAssistantKey(current)) {
      if (cfg?.route === 'litellm') await db.write(async (q) => {
        await q('delete from rock.ai_assistant_config where tenant_id = $1 and route = $2', [ctx.tenantId, 'litellm']);
        await recordAudit(q, ctx, { action: 'ai_gateway.assistant_disabled', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { route: 'litellm', cleanupOnly: true } });
      });
      return c.json({ assistant: legacyAssistantView(current, { effort: legacyEffort }) });
    }
    const config = await requireGateway(db, ctx);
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
          return (await q(`select ${AI_GATEWAY_SETTINGS_COLS}, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1`, [ctx.tenantId])).rows[0] as SettingsRow;
        }
        if (locked.assistant_key_cipher !== snapshotRaw || locked.assistant_key_token_cipher !== snapshotToken || locked.assistant_key_alias !== alias) {
          throw new HttpError(409, 'AIアシスタントの設定が別の操作で更新されました。状態を更新して確認してください。');
        }
        await q('update rock.ai_gateway_settings set assistant_model = null, assistant_key_cipher = null, assistant_key_token_cipher = null, assistant_key_last4 = null, assistant_key_alias = null, assistant_key_created_at = null, assistant_updated_by = $2, assistant_updated_at = now() where tenant_id = $1', [ctx.tenantId, ctx.userId]);
        await q('delete from rock.ai_assistant_config where tenant_id = $1', [ctx.tenantId]);
        await recordAudit(q, ctx, { action: 'ai_gateway.assistant_disabled', objectType: 'ai_gateway_assistant', objectId: 'assistant', detail: { alias } });
        return (await q(`select ${AI_GATEWAY_SETTINGS_COLS}, u.name as updated_by_name, au.name as assistant_updated_by_name from rock.ai_gateway_settings s left join rock.app_user u on u.id = s.updated_by left join rock.app_user au on au.id = s.assistant_updated_by where s.tenant_id = $1`, [ctx.tenantId])).rows[0] as SettingsRow;
      });
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) throw e;
      await bestEffortAudit(db, ctx, { action: 'ai_gateway.assistant_key_revoke_failed', objectType: 'ai_gateway_assistant', objectId: 'assistant', outcome: 'failure', detail: { alias, reason: 'state_write_failed_after_delete' } });
      throw new HttpError(500, 'AIアシスタント用キーの失効はLiteLLM側で完了しましたが、設定の更新に失敗しました。');
    }
    return c.json({ assistant: legacyAssistantView(savedRow) });
  });
}
