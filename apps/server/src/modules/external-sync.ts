// Phase C4 + Step 1b-1: Opt-in Google Workspace (googleapis, Apache-2.0) and Microsoft 365
// (@microsoft/microsoft-graph-client, MIT) email & calendar delta sync connector.
// Features: OAuth 2.0 PKCE start/callback, automatic token refresh & 401 recovery, explicit revoke,
// AES-256-GCM token encryption, known-contact/account-domain filtering, scheduled polling, zero token leakage.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { Client } from '@microsoft/microsoft-graph-client';
import { google } from 'googleapis';
import type { Hono } from 'hono';
import { type Db, type Q, runWithTenant } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, dealWritablePredicate } from '../access.ts';
import { assertAllowed } from '../authz.ts';
import { isProduction } from '../runtime-config.ts';
import { recordAudit } from '../audit.ts';
import { evaluateExternalSyncGate } from '../data-policy.ts';
import { safeRequest } from '../ai-safe-http.ts';
import { logServerError, newErrorId } from '../error-response.ts';
import { readJson, requireId } from '../http.ts';
import { bool, oneOf, only, text, uuid } from '../validation.ts';

export type SyncProviderKind = 'google' | 'microsoft';
export type SyncConnectionStatus = 'disconnected' | 'connected' | 'needs_reauth' | 'error';
export type SyncCursorState = {
  mail?: string | null;
  mailHistoryPageToken?: string | null;
  mailBaselinePageToken?: string | null;
  mailBaselineHistoryId?: string | null;
  calendar?: string | null;
  calendarPageToken?: string | null;
};
export type SyncActivityItem = {
  externalId: string;
  kind: 'email' | 'calendar';
  subject: string;
  snippet: string;
  participants: string[];
  occurredAt: string;
  deleted?: boolean;
};
export type SyncFetchResult = {
  items: SyncActivityItem[];
  nextCursor: string | null;
};
export type SyncSendEmailInput = {
  to: string;
  subject: string;
  body: string;
  accessToken: string;
  fromEmail: string;
};
export type SyncOAuthExchangeResult = {
  accessToken: string;
  refreshToken?: string | null;
  expiresInSec?: number | null;
  accountEmail: string;
  providerAccountId?: string | null;
  scopes?: string[];
};
export type SyncOAuthRefreshResult = {
  accessToken: string;
  refreshToken?: string | null;
  expiresInSec?: number | null;
};
export type SyncProviderAdapter = {
  fetchDelta: (input: { accessToken: string; cursor: string | null; scopes: string[] }) => Promise<SyncFetchResult>;
  sendEmail: (input: SyncSendEmailInput) => Promise<{ messageId: string }>;
  exchangeCode?: (input: { code: string; codeVerifier: string; redirectUri: string }) => Promise<SyncOAuthExchangeResult>;
  refreshAccessToken?: (input: { refreshToken: string }) => Promise<SyncOAuthRefreshResult>;
  revokeToken?: (input: { token: string }) => Promise<void>;
};

const PROVIDERS = ['google', 'microsoft'] as const;
const MAX_EMAIL_LEN = 254;
const MAX_SUBJECT_LEN = 200;
const MAX_BODY_LEN = 8000;
const MAX_SCOPES = 16;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_EXTRACT_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const CONN_NOT_FOUND = '同期接続が見つかりません。';
const ACT_NOT_FOUND = '同期済みアクティビティが見つかりません。';
const OAUTH_STATE_TTL_MINUTES = 10;
const TOKEN_REFRESH_LEEWAY_MS = 60_000;

const CONN_COLS = [
  'id',
  'user_id',
  'provider',
  'provider_account_id',
  'account_email',
  'enabled',
  'scopes',
  "(token_encrypted is not null and token_encrypted <> '') as has_token",
  "(refresh_token_encrypted is not null and refresh_token_encrypted <> '') as has_refresh_token",
  'token_expires_at',
  'connection_epoch',
  'status',
  'last_error_code',
  'last_error_at',
  'known_contacts_only',
  'sync_cursor',
  'last_synced_at',
  'created_at',
  'updated_at',
].join(', ');
const ACT_COLS = 'id, connection_id, user_id, provider, external_id, kind, subject, snippet, participants_json, occurred_at, recorded_deal_id, recorded_event_id, recorded_at, created_at';

const DEFAULT_OAUTH_SCOPES: Record<SyncProviderKind, string[]> = {
  google: [
    'openid',
    'email',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/calendar.readonly',
  ],
  microsoft: [
    'openid',
    'email',
    'offline_access',
    'Mail.Read',
    'Mail.Send',
    'Calendars.Read',
    'User.Read',
  ],
};

let cachedKey: { raw: string; key: Buffer } | null = null;
function syncEncryptionKey(): Buffer {
  const raw = (process.env.ROCK_SYNC_ENCRYPTION_KEY ?? process.env.ROCK_AI_ENCRYPTION_KEY)?.trim();
  if (raw) {
    if (raw.length < 16) {
      throw new HttpError(503, '同期トークン暗号化キーは16文字以上にしてください。', 'SYNC_ENCRYPTION_KEY_MISSING');
    }
    if (cachedKey?.raw === raw) return cachedKey.key;
    const key = scryptSync(raw, 'rock-external-sync-v1', 32);
    cachedKey = { raw, key };
    return key;
  }
  if (isProduction()) {
    throw new HttpError(503, '同期トークン暗号化キー（ROCK_SYNC_ENCRYPTION_KEY）が設定されていません。', 'SYNC_ENCRYPTION_KEY_MISSING');
  }
  const fallback = 'rock-local-development-sync-key';
  if (cachedKey?.raw === fallback) return cachedKey.key;
  const key = scryptSync(fallback, 'rock-external-sync-v1', 32);
  cachedKey = { raw: fallback, key };
  return key;
}

function encryptToken(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', syncEncryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
}

function decryptToken(blob: string): string {
  try {
    const [version, iv, tag, ct] = blob.split('.');
    if (version !== 'v1' || !iv || !tag || !ct) throw new Error('bad format');
    const decipher = createDecipheriv('aes-256-gcm', syncEncryptionKey(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8');
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(503, '保存された同期トークンを復号できませんでした。暗号化キーを確認してください。', 'SYNC_TOKEN_DECRYPT_FAILED');
  }
}

function validateEmail(raw: unknown, label: string): string {
  const v = text(raw, label, MAX_EMAIL_LEN, true).trim();
  if (!EMAIL_RE.test(v)) throw new HttpError(422, `${label}の形式が正しくありません。`, 'VALIDATION_ERROR');
  return v;
}

function validateScopes(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SCOPES) {
    throw new HttpError(422, `scopes は最大${MAX_SCOPES}件の配列で指定してください。`, 'VALIDATION_ERROR');
  }
  return raw.map((s) => text(s, 'scope', 160, true));
}

function parseOptionalIsoDate(raw: unknown, label: string): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === '') return null;
  const s = text(raw, label, 64, true);
  const ts = Date.parse(s);
  if (!Number.isFinite(ts)) {
    throw new HttpError(422, `${label}の日時形式が正しくありません。`, 'VALIDATION_ERROR');
  }
  return new Date(ts).toISOString();
}

function encodeMimeHeader(value: string): string {
  const safe = value.replace(/[\r\n]+/g, ' ').trim();
  return `=?UTF-8?B?${Buffer.from(safe, 'utf8').toString('base64')}?=`;
}

function parseCursorState(raw: string | null | undefined): SyncCursorState {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {
        mail: typeof parsed.mail === 'string' ? parsed.mail : null,
        mailHistoryPageToken: typeof parsed.mailHistoryPageToken === 'string' ? parsed.mailHistoryPageToken : null,
        mailBaselinePageToken: typeof parsed.mailBaselinePageToken === 'string' ? parsed.mailBaselinePageToken : null,
        mailBaselineHistoryId: typeof parsed.mailBaselineHistoryId === 'string' ? parsed.mailBaselineHistoryId : null,
        calendar: typeof parsed.calendar === 'string' ? parsed.calendar : null,
        calendarPageToken: typeof parsed.calendarPageToken === 'string' ? parsed.calendarPageToken : null,
      };
    }
  } catch {
    // Legacy opaque cursor string falls back cleanly to a fresh structured sync.
  }
  return {};
}

function serializeCursorState(state: SyncCursorState): string | null {
  const out: SyncCursorState = {};
  if (state.mail) out.mail = state.mail;
  if (state.mailHistoryPageToken) out.mailHistoryPageToken = state.mailHistoryPageToken;
  if (state.mailBaselinePageToken) out.mailBaselinePageToken = state.mailBaselinePageToken;
  if (state.mailBaselineHistoryId) out.mailBaselineHistoryId = state.mailBaselineHistoryId;
  if (state.calendar) out.calendar = state.calendar;
  if (state.calendarPageToken) out.calendarPageToken = state.calendarPageToken;
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

function isSafeGraphUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'graph.microsoft.com';
  } catch {
    return false;
  }
}

type OAuthEnvConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tenant: string;
};

function readOAuthConfig(provider: SyncProviderKind, options: { allowPlaceholderForTest?: boolean } = {}): OAuthEnvConfig {
  if (provider === 'google') {
    const clientId = process.env.ROCK_GOOGLE_OAUTH_CLIENT_ID?.trim() ?? '';
    const clientSecret = process.env.ROCK_GOOGLE_OAUTH_CLIENT_SECRET?.trim() ?? '';
    const redirectUri = process.env.ROCK_GOOGLE_OAUTH_REDIRECT_URI?.trim() ?? '';
    if (clientId && clientSecret && redirectUri) {
      return { clientId, clientSecret, redirectUri, tenant: '' };
    }
    if (options.allowPlaceholderForTest) {
      return { clientId: 'test-google-client', clientSecret: 'test-google-secret', redirectUri: 'http://127.0.0.1:8790/sync/callback', tenant: '' };
    }
    throw new HttpError(503, 'Google OAuth 設定が不足しているため連携を開始できません。', 'SYNC_OAUTH_NOT_CONFIGURED');
  }
  const clientId = process.env.ROCK_MICROSOFT_OAUTH_CLIENT_ID?.trim() ?? '';
  const clientSecret = process.env.ROCK_MICROSOFT_OAUTH_CLIENT_SECRET?.trim() ?? '';
  const redirectUri = process.env.ROCK_MICROSOFT_OAUTH_REDIRECT_URI?.trim() ?? '';
  const rawTenant = process.env.ROCK_MICROSOFT_OAUTH_TENANT?.trim() || 'common';
  const tenant = /^[a-zA-Z0-9._-]+$/.test(rawTenant) ? rawTenant : 'common';
  if (clientId && clientSecret && redirectUri) {
    return { clientId, clientSecret, redirectUri, tenant };
  }
  if (options.allowPlaceholderForTest) {
    return { clientId: 'test-ms-client', clientSecret: 'test-ms-secret', redirectUri: 'http://127.0.0.1:8790/sync/callback', tenant };
  }
  throw new HttpError(503, 'Microsoft OAuth 設定が不足しているため連携を開始できません。', 'SYNC_OAUTH_NOT_CONFIGURED');
}

function buildAuthorizeUrl(provider: SyncProviderKind, cfg: OAuthEnvConfig, state: string, codeChallenge: string): string {
  const scopes = DEFAULT_OAUTH_SCOPES[provider];
  if (provider === 'google') {
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', cfg.clientId);
    url.searchParams.set('redirect_uri', cfg.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', scopes.join(' '));
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }
  const url = new URL(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/authorize`);
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('response_mode', 'query');
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function oauthSafePolicy() {
  // Always enforce public-IP validation and reject redirects for fixed OAuth/Graph provider hosts.
  return {
    allowExplicitLoopback: false,
    rejectRedirects: true,
    allowedHosts: [] as string[],
  };
}

class PermanentRefreshError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentRefreshError';
  }
}

class DefiniteSendRejectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DefiniteSendRejectionError';
  }
}

function isUnauthorizedProviderError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const status = Number(e.statusCode ?? e.status ?? e.response?.status ?? e.code);
  return status === 401;
}

function normalizeDomainFromWebsite(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    return host || null;
  } catch {
    return null;
  }
}

function extractEmails(participants: readonly string[]): string[] {
  const found = new Set<string>();
  for (const raw of participants) {
    const matches = String(raw ?? '').match(EMAIL_EXTRACT_RE);
    if (!matches) continue;
    for (const m of matches) {
      found.add(m.toLowerCase());
    }
  }
  return [...found];
}

async function loadKnownRecipientSets(q: Q, tenantId: string): Promise<{ emails: Set<string>; domains: Set<string> }> {
  const contactRows = (await q(
    "select lower(email) as email from rock.contact where tenant_id = $1 and anonymized_at is null and email <> ''",
    [tenantId],
  )).rows;
  const accountRows = (await q(
    "select website from rock.account where tenant_id = $1 and archived_at is null and website <> ''",
    [tenantId],
  )).rows;
  const emails = new Set<string>();
  for (const r of contactRows) {
    const e = String(r.email ?? '').trim().toLowerCase();
    if (e) emails.add(e);
  }
  const domains = new Set<string>();
  for (const r of accountRows) {
    const d = normalizeDomainFromWebsite(String(r.website ?? ''));
    if (d) domains.add(d);
  }
  return { emails, domains };
}

function isKnownActivity(item: SyncActivityItem, selfEmail: string, known: { emails: Set<string>; domains: Set<string> }): boolean {
  if (item.deleted) return true;
  const selfLower = selfEmail.trim().toLowerCase();
  const emails = extractEmails(item.participants).filter((e) => e !== selfLower);
  if (!emails.length) return false;
  for (const email of emails) {
    if (known.emails.has(email)) return true;
    const at = email.lastIndexOf('@');
    if (at >= 0) {
      const domain = email.slice(at + 1).toLowerCase().replace(/^www\./, '');
      if (known.domains.has(domain)) return true;
    }
  }
  return false;
}

const MAX_SYNC_PAGES = 5;

const googleAdapter: SyncProviderAdapter = {
  async exchangeCode({ code, codeVerifier, redirectUri }) {
    const cfg = readOAuthConfig('google');
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const res = await safeRequest('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
      policy: oauthSafePolicy(),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new HttpError(400, 'Google OAuth トークン交換に失敗しました。', 'OAUTH_EXCHANGE_FAILED');
    }
    const tokenJson = JSON.parse(res.body) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
    if (!tokenJson.access_token) {
      throw new HttpError(400, 'Google OAuth アクセストークンを取得できませんでした。', 'OAUTH_EXCHANGE_FAILED');
    }
    const userRes = await safeRequest('https://www.googleapis.com/oauth2/v2/userinfo', {
      method: 'GET',
      headers: { authorization: `Bearer ${tokenJson.access_token}` },
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
      policy: oauthSafePolicy(),
    });
    if (userRes.status < 200 || userRes.status >= 300) {
      throw new HttpError(400, 'Google アカウント情報を取得できませんでした。', 'OAUTH_EXCHANGE_FAILED');
    }
    const userJson = JSON.parse(userRes.body) as { id?: string; email?: string };
    const accountEmail = validateEmail(userJson.email, 'アカウントメール');
    return {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token ?? null,
      expiresInSec: typeof tokenJson.expires_in === 'number' ? tokenJson.expires_in : null,
      accountEmail,
      providerAccountId: typeof userJson.id === 'string' && userJson.id.trim() ? userJson.id.trim() : accountEmail.toLowerCase(),
      scopes: typeof tokenJson.scope === 'string' ? tokenJson.scope.split(/\s+/).filter(Boolean).slice(0, MAX_SCOPES) : DEFAULT_OAUTH_SCOPES.google,
    };
  },
  async refreshAccessToken({ refreshToken }) {
    const cfg = readOAuthConfig('google');
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
    });
    const res = await safeRequest('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
      policy: oauthSafePolicy(),
    });
    if (res.status < 200 || res.status >= 300) {
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        throw new PermanentRefreshError(`Google token refresh rejected: HTTP ${res.status}`);
      }
      throw new Error(`Google token refresh failed: HTTP ${res.status}`);
    }
    const json = JSON.parse(res.body) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!json.access_token) throw new PermanentRefreshError('Google token refresh missing access_token');
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? null,
      expiresInSec: typeof json.expires_in === 'number' ? json.expires_in : null,
    };
  },
  async revokeToken({ token }) {
    const body = new URLSearchParams({ token });
    const res = await safeRequest('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: 10_000,
      maxBytes: 16 * 1024,
      policy: oauthSafePolicy(),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Google token revoke failed: HTTP ${res.status}`);
    }
  },
  async fetchDelta({ accessToken, cursor }) {
    const auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: accessToken });
    const state = parseCursorState(cursor);
    const nextState: SyncCursorState = { ...state };
    const items: SyncActivityItem[] = [];

    // 1. Gmail: independent historyId cursor with pagination.
    const gmail = google.gmail({ version: 'v1', auth });
    const msgIds = new Set<string>();
    const deletedMsgIds = new Set<string>();
    let latestHistoryId: string | null = state.mail ?? null;
    let mailComplete = false;

    if (state.mail && !state.mailBaselinePageToken) {
      let pageToken: string | undefined = state.mailHistoryPageToken ?? undefined;
      try {
        for (let page = 0; page < MAX_SYNC_PAGES; page += 1) {
          const hist = await gmail.users.history.list({
            userId: 'me',
            startHistoryId: state.mail,
            historyTypes: ['messageAdded', 'messageDeleted'],
            maxResults: 50,
            pageToken,
          });
          for (const h of hist.data.history ?? []) {
            for (const added of h.messagesAdded ?? []) {
              if (added.message?.id) msgIds.add(added.message.id);
            }
            for (const deleted of h.messagesDeleted ?? []) {
              if (deleted.message?.id) deletedMsgIds.add(deleted.message.id);
            }
          }
          if (hist.data.historyId) latestHistoryId = hist.data.historyId;
          pageToken = hist.data.nextPageToken ?? undefined;
          if (!pageToken) {
            mailComplete = true;
            nextState.mailHistoryPageToken = null;
            break;
          }
        }
        if (!mailComplete && pageToken) {
          nextState.mailHistoryPageToken = pageToken;
        }
      } catch (e: any) {
        // Gmail returns 404 when historyId is too old; fall back to fresh baseline listing.
        if (Number(e?.code ?? e?.response?.status) !== 404) throw e;
        nextState.mail = null;
        nextState.mailHistoryPageToken = null;
        nextState.mailBaselinePageToken = null;
        nextState.mailBaselineHistoryId = null;
      }
    }

    if (!state.mail || !nextState.mail || state.mailBaselinePageToken) {
      let pageToken: string | undefined = state.mailBaselinePageToken ?? undefined;
      if (!nextState.mailBaselineHistoryId) {
        const profile = await gmail.users.getProfile({ userId: 'me' });
        if (profile.data.historyId) nextState.mailBaselineHistoryId = String(profile.data.historyId);
      }
      for (let page = 0; page < MAX_SYNC_PAGES; page += 1) {
        const msgList = await gmail.users.messages.list({ userId: 'me', maxResults: 50, pageToken });
        for (const m of msgList.data.messages ?? []) {
          if (m.id) msgIds.add(m.id);
        }
        pageToken = msgList.data.nextPageToken ?? undefined;
        if (!pageToken) {
          latestHistoryId = nextState.mailBaselineHistoryId ?? latestHistoryId;
          mailComplete = true;
          nextState.mailBaselinePageToken = null;
          nextState.mailBaselineHistoryId = null;
          break;
        }
      }
      if (!mailComplete && pageToken) {
        nextState.mailBaselinePageToken = pageToken;
      }
    }

    for (const id of msgIds) {
      if (deletedMsgIds.has(id)) continue;
      const detail = await gmail.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: ['Subject', 'From', 'To', 'Cc', 'Date'] });
      const headers = detail.data.payload?.headers ?? [];
      const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';
      const rawDate = header('Date');
      const parsedDate = rawDate && !Number.isNaN(Date.parse(rawDate)) ? new Date(rawDate).toISOString() : new Date().toISOString();
      items.push({
        externalId: `gmail:${id}`,
        kind: 'email',
        subject: header('Subject').slice(0, MAX_SUBJECT_LEN),
        snippet: String(detail.data.snippet ?? '').slice(0, 1000),
        participants: [header('From'), header('To'), header('Cc')].filter(Boolean).slice(0, 20),
        occurredAt: parsedDate,
      });
    }
    for (const id of deletedMsgIds) {
      items.push({ externalId: `gmail:${id}`, kind: 'email', subject: '', snippet: '', participants: [], occurredAt: new Date().toISOString(), deleted: true });
    }
    if (mailComplete && latestHistoryId) nextState.mail = latestHistoryId;

    // 2. Calendar: independent syncToken cursor with resumable nextPageToken iteration and HTTP 410 full-sync recovery.
    const cal = google.calendar({ version: 'v3', auth });
    const runCalendarSync = async (syncToken: string | undefined, startPageToken: string | undefined) => {
      const calItems: SyncActivityItem[] = [];
      let pageTok: string | undefined = startPageToken;
      let nextTok: string | null = null;
      for (let page = 0; page < MAX_SYNC_PAGES; page += 1) {
        const evList = await cal.events.list({
          calendarId: 'primary',
          maxResults: 50,
          singleEvents: true,
          syncToken,
          pageToken: pageTok,
        });
        for (const ev of evList.data.items ?? []) {
          if (!ev.id) continue;
          if (ev.status === 'cancelled') {
            calItems.push({ externalId: `gcal:${ev.id}`, kind: 'calendar', subject: '', snippet: '', participants: [], occurredAt: new Date().toISOString(), deleted: true });
            continue;
          }
          const when = ev.start?.dateTime ?? ev.start?.date;
          const parsedWhen = when && !Number.isNaN(Date.parse(when)) ? new Date(when).toISOString() : new Date().toISOString();
          const rawParticipants = [
            ev.organizer?.email,
            ...(ev.attendees ?? []).map((a) => a.email),
          ].filter(Boolean).map((v) => String(v).trim()).filter(Boolean);
          calItems.push({
            externalId: `gcal:${ev.id}`,
            kind: 'calendar',
            subject: String(ev.summary ?? '').slice(0, MAX_SUBJECT_LEN),
            snippet: String(ev.description ?? '').slice(0, 1000),
            participants: [...new Set(rawParticipants)].slice(0, 20),
            occurredAt: parsedWhen,
          });
        }
        if (evList.data.nextSyncToken) {
          nextTok = evList.data.nextSyncToken;
          pageTok = undefined;
          break;
        }
        pageTok = evList.data.nextPageToken ?? undefined;
        if (!pageTok) break;
      }
      return { calItems, nextTok, remainingPageToken: pageTok ?? null };
    };

    let calResult: { calItems: SyncActivityItem[]; nextTok: string | null; remainingPageToken: string | null };
    try {
      calResult = await runCalendarSync(state.calendar ?? undefined, state.calendarPageToken ?? undefined);
    } catch (e: any) {
      if (!state.calendar || Number(e?.code ?? e?.response?.status) !== 410) throw e;
      nextState.calendar = null;
      nextState.calendarPageToken = null;
      calResult = await runCalendarSync(undefined, undefined);
    }
    items.push(...calResult.calItems);
    if (calResult.nextTok) {
      nextState.calendar = calResult.nextTok;
      nextState.calendarPageToken = null;
    } else if (calResult.remainingPageToken) {
      nextState.calendarPageToken = calResult.remainingPageToken;
    } else {
      nextState.calendarPageToken = null;
    }

    return { items, nextCursor: serializeCursorState(nextState) };
  },
  async sendEmail({ to, subject, body, accessToken, fromEmail }) {
    const auth = new google.auth.OAuth2();
    auth.setCredentials({ access_token: accessToken });
    const gmail = google.gmail({ version: 'v1', auth });
    const safeFrom = fromEmail.replace(/[\r\n]+/g, '');
    const safeTo = to.replace(/[\r\n]+/g, '');
    const mime = [
      `From: ${safeFrom}`,
      `To: ${safeTo}`,
      `Subject: ${encodeMimeHeader(subject)}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      body,
    ].join('\r\n');
    const raw = Buffer.from(mime, 'utf8').toString('base64url');
    const res = await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
    return { messageId: String(res.data.id ?? '') };
  },
};

const microsoftAdapter: SyncProviderAdapter = {
  async exchangeCode({ code, codeVerifier, redirectUri }) {
    const cfg = readOAuthConfig('microsoft');
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      scope: DEFAULT_OAUTH_SCOPES.microsoft.join(' '),
    });
    const res = await safeRequest(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
      policy: oauthSafePolicy(),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new HttpError(400, 'Microsoft OAuth トークン交換に失敗しました。', 'OAUTH_EXCHANGE_FAILED');
    }
    const tokenJson = JSON.parse(res.body) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string };
    if (!tokenJson.access_token) {
      throw new HttpError(400, 'Microsoft OAuth アクセストークンを取得できませんでした。', 'OAUTH_EXCHANGE_FAILED');
    }
    const meRes = await safeRequest('https://graph.microsoft.com/v1.0/me', {
      method: 'GET',
      headers: { authorization: `Bearer ${tokenJson.access_token}` },
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
      policy: oauthSafePolicy(),
    });
    if (meRes.status < 200 || meRes.status >= 300) {
      throw new HttpError(400, 'Microsoft アカウント情報を取得できませんでした。', 'OAUTH_EXCHANGE_FAILED');
    }
    const meJson = JSON.parse(meRes.body) as { id?: string; mail?: string; userPrincipalName?: string };
    const accountEmail = validateEmail(meJson.mail || meJson.userPrincipalName, 'アカウントメール');
    return {
      accessToken: tokenJson.access_token,
      refreshToken: tokenJson.refresh_token ?? null,
      expiresInSec: typeof tokenJson.expires_in === 'number' ? tokenJson.expires_in : null,
      accountEmail,
      providerAccountId: typeof meJson.id === 'string' && meJson.id.trim() ? meJson.id.trim() : accountEmail.toLowerCase(),
      scopes: typeof tokenJson.scope === 'string' ? tokenJson.scope.split(/\s+/).filter(Boolean).slice(0, MAX_SCOPES) : DEFAULT_OAUTH_SCOPES.microsoft,
    };
  },
  async refreshAccessToken({ refreshToken }) {
    const cfg = readOAuthConfig('microsoft');
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      scope: DEFAULT_OAUTH_SCOPES.microsoft.join(' '),
    });
    const res = await safeRequest(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
      policy: oauthSafePolicy(),
    });
    if (res.status < 200 || res.status >= 300) {
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        throw new PermanentRefreshError(`Microsoft token refresh rejected: HTTP ${res.status}`);
      }
      throw new Error(`Microsoft token refresh failed: HTTP ${res.status}`);
    }
    const json = JSON.parse(res.body) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!json.access_token) throw new PermanentRefreshError('Microsoft token refresh missing access_token');
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? null,
      expiresInSec: typeof json.expires_in === 'number' ? json.expires_in : null,
    };
  },
  async fetchDelta({ accessToken, cursor }) {
    const client = Client.init({ authProvider: (done) => done(null, accessToken) });
    const state = parseCursorState(cursor);
    const nextState: SyncCursorState = { ...state };
    const items: SyncActivityItem[] = [];

    // 1. Mail: explicit inbox folder delta with independent deltaLink/nextLink.
    let mailUrl: string | null = state.mail && isSafeGraphUrl(state.mail) ? state.mail : '/me/mailFolders/inbox/messages/delta';
    for (let page = 0; page < MAX_SYNC_PAGES && mailUrl; page += 1) {
      const mailRes = await client.api(mailUrl).top(50).get() as { value?: any[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string };
      for (const m of mailRes.value ?? []) {
        if (!m?.id) continue;
        if (m['@removed']) {
          items.push({ externalId: `m365mail:${m.id}`, kind: 'email', subject: '', snippet: '', participants: [], occurredAt: new Date().toISOString(), deleted: true });
          continue;
        }
        const rawParticipants = [
          m.from?.emailAddress?.address,
          ...(Array.isArray(m.toRecipients) ? m.toRecipients.map((r: any) => r?.emailAddress?.address) : []),
          ...(Array.isArray(m.ccRecipients) ? m.ccRecipients.map((r: any) => r?.emailAddress?.address) : []),
        ].filter(Boolean).map((v) => String(v).trim()).filter(Boolean);
        items.push({
          externalId: `m365mail:${m.id}`,
          kind: 'email',
          subject: String(m.subject ?? '').slice(0, MAX_SUBJECT_LEN),
          snippet: String(m.bodyPreview ?? '').slice(0, 1000),
          participants: [...new Set(rawParticipants)].slice(0, 20),
          occurredAt: m.receivedDateTime && !Number.isNaN(Date.parse(String(m.receivedDateTime))) ? new Date(String(m.receivedDateTime)).toISOString() : new Date().toISOString(),
        });
      }
      if (mailRes['@odata.deltaLink'] && isSafeGraphUrl(mailRes['@odata.deltaLink'])) {
        nextState.mail = mailRes['@odata.deltaLink'];
        mailUrl = null;
      } else if (mailRes['@odata.nextLink'] && isSafeGraphUrl(mailRes['@odata.nextLink'])) {
        mailUrl = mailRes['@odata.nextLink'];
        nextState.mail = mailUrl;
      } else {
        mailUrl = null;
      }
    }

    // 2. Calendar: explicit startDateTime/endDateTime on initial calendarView/delta + independent deltaLink.
    let calUrl: string | null;
    if (state.calendar && isSafeGraphUrl(state.calendar)) {
      calUrl = state.calendar;
    } else {
      const now = Date.now();
      const startIso = new Date(now - 30 * 86400_000).toISOString();
      const endIso = new Date(now + 90 * 86400_000).toISOString();
      calUrl = `/me/calendarView/delta?startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}`;
    }
    for (let page = 0; page < MAX_SYNC_PAGES && calUrl; page += 1) {
      const calRes = await client.api(calUrl).top(50).get() as { value?: any[]; '@odata.nextLink'?: string; '@odata.deltaLink'?: string };
      for (const ev of calRes.value ?? []) {
        if (!ev?.id) continue;
        if (ev['@removed'] || ev.isCancelled) {
          items.push({ externalId: `m365cal:${ev.id}`, kind: 'calendar', subject: '', snippet: '', participants: [], occurredAt: new Date().toISOString(), deleted: true });
          continue;
        }
        const start = ev.start?.dateTime;
        const rawParticipants = [
          ev.organizer?.emailAddress?.address,
          ...(Array.isArray(ev.attendees) ? ev.attendees.map((a: any) => a?.emailAddress?.address) : []),
        ].filter(Boolean).map((v) => String(v).trim()).filter(Boolean);
        items.push({
          externalId: `m365cal:${ev.id}`,
          kind: 'calendar',
          subject: String(ev.subject ?? '').slice(0, MAX_SUBJECT_LEN),
          snippet: String(ev.bodyPreview ?? '').slice(0, 1000),
          participants: [...new Set(rawParticipants)].slice(0, 20),
          occurredAt: start && !Number.isNaN(Date.parse(String(start))) ? new Date(String(start)).toISOString() : new Date().toISOString(),
        });
      }
      if (calRes['@odata.deltaLink'] && isSafeGraphUrl(calRes['@odata.deltaLink'])) {
        nextState.calendar = calRes['@odata.deltaLink'];
        calUrl = null;
      } else if (calRes['@odata.nextLink'] && isSafeGraphUrl(calRes['@odata.nextLink'])) {
        calUrl = calRes['@odata.nextLink'];
        nextState.calendar = calUrl;
      } else {
        calUrl = null;
      }
    }

    return { items, nextCursor: serializeCursorState(nextState) };
  },
  async sendEmail({ to, subject, body, accessToken }) {
    // Use safeRequest directly instead of Graph SDK's default RetryHandler middleware so POST /sendMail
    // is NEVER automatically retried on 429/503/504 (prevents duplicate customer emails).
    const res = await safeRequest('https://graph.microsoft.com/v1.0/me/sendMail', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        message: {
          subject,
          body: { contentType: 'Text', content: body },
          toRecipients: [{ emailAddress: { address: to } }],
        },
        saveToSentItems: true,
      }),
      timeoutMs: 15_000,
      maxBytes: 64 * 1024,
      policy: oauthSafePolicy(),
    });
    if (res.status === 401) {
      const err: any = new Error('Unauthorized');
      err.status = 401;
      throw err;
    }
    if (res.status >= 400 && res.status < 500) {
      throw new DefiniteSendRejectionError(`Graph sendMail rejected: HTTP ${res.status}`);
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Graph sendMail ambiguous status: HTTP ${res.status}`);
    }
    return { messageId: `m365-${Date.now()}` };
  },
};

const defaultAdapters: Record<SyncProviderKind, SyncProviderAdapter> = {
  google: googleAdapter,
  microsoft: microsoftAdapter,
};
let testAdapterOverride: Partial<Record<SyncProviderKind, SyncProviderAdapter>> | null = null;

/** Test seam for deterministic external sync tests without contacting Google/Microsoft APIs. */
export function setSyncProviderForTest(override: Partial<Record<SyncProviderKind, SyncProviderAdapter>> | null): void {
  if (isProduction()) throw new Error('setSyncProviderForTest is forbidden in production');
  testAdapterOverride = override;
}

function getAdapter(provider: SyncProviderKind): SyncProviderAdapter {
  return testAdapterOverride?.[provider] ?? defaultAdapters[provider];
}

function connectionDto(r: Record<string, any>) {
  return {
    id: r.id,
    userId: r.user_id,
    provider: r.provider as SyncProviderKind,
    providerAccountId: r.provider_account_id ?? null,
    accountEmail: r.account_email,
    enabled: Boolean(r.enabled),
    scopes: Array.isArray(r.scopes) ? r.scopes.map(String) : [],
    hasToken: Boolean(r.has_token),
    hasRefreshToken: Boolean(r.has_refresh_token),
    tokenExpiresAt: r.token_expires_at ?? null,
    connectionEpoch: Number(r.connection_epoch ?? 1),
    status: String(r.status ?? 'disconnected') as SyncConnectionStatus,
    lastErrorCode: r.last_error_code ?? null,
    lastErrorAt: r.last_error_at ?? null,
    knownContactsOnly: r.known_contacts_only !== false,
    syncCursor: r.sync_cursor ?? null,
    lastSyncedAt: r.last_synced_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function activityDto(r: Record<string, any>) {
  return {
    id: r.id,
    connectionId: r.connection_id,
    provider: r.provider,
    externalId: r.external_id,
    kind: r.kind,
    subject: String(r.subject ?? ''),
    snippet: String(r.snippet ?? ''),
    participants: Array.isArray(r.participants_json) ? r.participants_json.map(String) : [],
    occurredAt: r.occurred_at,
    recordedDealId: r.recorded_deal_id ?? null,
    recordedEventId: r.recorded_event_id == null ? null : Number(r.recorded_event_id),
    recordedAt: r.recorded_at ?? null,
    createdAt: r.created_at,
  };
}

type ConnectionTokenRow = {
  id: string;
  user_id: string;
  provider: SyncProviderKind;
  provider_account_id: string | null;
  account_email: string;
  enabled: boolean;
  scopes: string[];
  token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  token_expires_at: string | Date | null;
  connection_epoch: number;
  status: SyncConnectionStatus;
  known_contacts_only: boolean;
  sync_cursor: string | null;
};

type RefreshOutcome = { accessToken: string; refreshTokenEncrypted: string | null };
const inFlightRefreshes = new Map<string, Promise<RefreshOutcome>>();

function isTokenStillFresh(tokenEncrypted: string | null, tokenExpiresAt: string | Date | null): boolean {
  if (!tokenEncrypted || !tokenExpiresAt) return false;
  const expiresMs = Date.parse(String(tokenExpiresAt));
  return Number.isFinite(expiresMs) && expiresMs > Date.now() + TOKEN_REFRESH_LEEWAY_MS;
}

async function markNeedsReauth(
  db: Db,
  auditCtx: { tenantId: string; userId: string; name?: string; isAdmin?: boolean },
  connId: string,
  provider: SyncProviderKind,
  expectedEpoch: number,
  expectedRefreshEncrypted: string | null,
): Promise<void> {
  await db.write(async (q) => {
    const r = await q(
      `update rock.external_sync_connection
          set enabled = false,
              status = 'needs_reauth',
              last_error_code = 'TOKEN_EXPIRED_REAUTH_REQUIRED',
              last_error_at = now(),
              updated_at = now()
        where id = $1 and tenant_id = $2 and user_id = $3
          and connection_epoch = $4
          and refresh_token_encrypted is not distinct from $5`,
      [connId, auditCtx.tenantId, auditCtx.userId, expectedEpoch, expectedRefreshEncrypted],
    );
    if (!r.rowCount) return;
    await recordAudit(q, auditCtx as any, {
      action: 'sync.token.reauth_required',
      objectType: 'external_sync_connection',
      objectId: connId,
      outcome: 'failure',
      detail: { provider, errorCode: 'TOKEN_EXPIRED_REAUTH_REQUIRED' },
    });
  });
}

async function readLatestConnectionCreds(
  db: Db,
  auditCtx: { tenantId: string; userId: string },
  connId: string,
): Promise<{
  enabled: boolean;
  token_encrypted: string | null;
  refresh_token_encrypted: string | null;
  token_expires_at: string | Date | null;
  connection_epoch: number;
} | null> {
  return db.read(async (q) => (await q(
    `select enabled, token_encrypted, refresh_token_encrypted, token_expires_at, connection_epoch
       from rock.external_sync_connection
      where id = $1 and tenant_id = $2 and user_id = $3`,
    [connId, auditCtx.tenantId, auditCtx.userId],
  )).rows[0] ?? null);
}

async function performTokenRefreshInner(
  db: Db,
  auditCtx: { tenantId: string; userId: string; name?: string; isAdmin?: boolean },
  conn: ConnectionTokenRow,
  options: { forceOn401?: boolean } = {},
): Promise<RefreshOutcome> {
  const expectedEpoch = Number(conn.connection_epoch ?? 1);
  // Re-read credentials before calling the provider so concurrent refreshes reuse freshly rotated tokens.
  const latest = await readLatestConnectionCreds(db, auditCtx, conn.id);
  if (!latest || !latest.enabled || Number(latest.connection_epoch ?? 1) !== expectedEpoch) {
    throw new HttpError(409, '同期接続の状態が変更されたため処理を中断しました。再読み込みしてください。', 'SYNC_STATE_CHANGED');
  }
  const currentRefreshEnc = latest.refresh_token_encrypted ? String(latest.refresh_token_encrypted) : null;
  const tokenAlreadyReplaced = Boolean(latest.token_encrypted && latest.token_encrypted !== conn.token_encrypted);
  if (latest.token_encrypted && (tokenAlreadyReplaced || (!options.forceOn401 && isTokenStillFresh(latest.token_encrypted, latest.token_expires_at)))) {
    return { accessToken: decryptToken(String(latest.token_encrypted)), refreshTokenEncrypted: currentRefreshEnc };
  }

  const adapter = getAdapter(conn.provider);
  if (!currentRefreshEnc || !adapter.refreshAccessToken) {
    await markNeedsReauth(db, auditCtx, conn.id, conn.provider, expectedEpoch, currentRefreshEnc);
    throw new HttpError(401, '同期トークンの有効期限が切れました。再認証してください。', 'TOKEN_EXPIRED_REAUTH_REQUIRED');
  }
  let refreshPlain: string;
  try {
    refreshPlain = decryptToken(currentRefreshEnc);
  } catch {
    await markNeedsReauth(db, auditCtx, conn.id, conn.provider, expectedEpoch, currentRefreshEnc);
    throw new HttpError(401, '保存された更新トークンを復号できませんでした。再認証してください。', 'TOKEN_EXPIRED_REAUTH_REQUIRED');
  }
  let refreshed: SyncOAuthRefreshResult;
  try {
    refreshed = await adapter.refreshAccessToken({ refreshToken: refreshPlain });
  } catch (err) {
    if (err instanceof PermanentRefreshError || (err instanceof Error && /invalid_grant|unauthorized/i.test(err.message))) {
      // Re-check DB in case another process rotated the refresh token while we were in flight.
      const after = await readLatestConnectionCreds(db, auditCtx, conn.id);
      if (
        after
        && after.enabled
        && Number(after.connection_epoch ?? 1) === expectedEpoch
        && after.token_encrypted
        && (after.refresh_token_encrypted !== currentRefreshEnc || isTokenStillFresh(after.token_encrypted, after.token_expires_at))
      ) {
        return {
          accessToken: decryptToken(String(after.token_encrypted)),
          refreshTokenEncrypted: after.refresh_token_encrypted ? String(after.refresh_token_encrypted) : null,
        };
      }
      await markNeedsReauth(db, auditCtx, conn.id, conn.provider, expectedEpoch, currentRefreshEnc);
      throw new HttpError(401, 'トークンの自動更新に失敗しました。再認証してください。', 'TOKEN_EXPIRED_REAUTH_REQUIRED');
    }
    throw new HttpError(502, 'トークンの一時的な更新エラーが発生しました。時間をおいて再試行してください。', 'SYNC_REFRESH_TRANSIENT');
  }
  const nextExpiresAt = typeof refreshed.expiresInSec === 'number' && Number.isFinite(refreshed.expiresInSec) && refreshed.expiresInSec > 0
    ? new Date(Date.now() + refreshed.expiresInSec * 1000).toISOString()
    : null;
  const nextTokenEnc = encryptToken(refreshed.accessToken);
  const nextRefreshEnc = refreshed.refreshToken ? encryptToken(refreshed.refreshToken) : currentRefreshEnc;
  const persisted = await db.write(async (q) => {
    const r = await q(
      `update rock.external_sync_connection
          set token_encrypted = $2,
              refresh_token_encrypted = $3,
              token_expires_at = $4::timestamptz,
              status = 'connected',
              last_error_code = null,
              last_error_at = null,
              next_retry_at = null,
              updated_at = now()
        where id = $1 and tenant_id = $5 and user_id = $6
          and connection_epoch = $7
          and enabled = true
          and refresh_token_encrypted is not distinct from $8`,
      [conn.id, nextTokenEnc, nextRefreshEnc, nextExpiresAt, auditCtx.tenantId, auditCtx.userId, expectedEpoch, currentRefreshEnc],
    );
    if (!r.rowCount) return false;
    await recordAudit(q, auditCtx as any, {
      action: 'sync.token.refreshed',
      objectType: 'external_sync_connection',
      objectId: conn.id,
      detail: { provider: conn.provider },
    });
    return true;
  });
  if (!persisted) {
    const after = await readLatestConnectionCreds(db, auditCtx, conn.id);
    if (
      after
      && after.enabled
      && Number(after.connection_epoch ?? 1) === expectedEpoch
      && after.token_encrypted
      && (after.refresh_token_encrypted !== currentRefreshEnc || isTokenStillFresh(after.token_encrypted, after.token_expires_at))
    ) {
      return {
        accessToken: decryptToken(String(after.token_encrypted)),
        refreshTokenEncrypted: after.refresh_token_encrypted ? String(after.refresh_token_encrypted) : null,
      };
    }
    throw new HttpError(409, '同期接続の状態が変更されたため処理を中断しました。再読み込みしてください。', 'SYNC_STATE_CHANGED');
  }
  return { accessToken: refreshed.accessToken, refreshTokenEncrypted: nextRefreshEnc };
}

async function performTokenRefresh(
  db: Db,
  auditCtx: { tenantId: string; userId: string; name?: string; isAdmin?: boolean },
  conn: ConnectionTokenRow,
  options: { forceOn401?: boolean } = {},
): Promise<RefreshOutcome> {
  const key = `${auditCtx.tenantId}:${conn.id}`;
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;
  const promise = performTokenRefreshInner(db, auditCtx, conn, options).finally(() => {
    if (inFlightRefreshes.get(key) === promise) {
      inFlightRefreshes.delete(key);
    }
  });
  inFlightRefreshes.set(key, promise);
  return promise;
}

async function ensureValidAccessToken(
  db: Db,
  auditCtx: { tenantId: string; userId: string; name?: string; isAdmin?: boolean },
  conn: ConnectionTokenRow,
): Promise<{ accessToken: string; refreshTokenEncrypted: string | null; refreshed: boolean }> {
  const expiresMs = conn.token_expires_at ? Date.parse(String(conn.token_expires_at)) : null;
  const expiringSoon = expiresMs !== null && Number.isFinite(expiresMs) && expiresMs <= Date.now() + TOKEN_REFRESH_LEEWAY_MS;
  if (expiringSoon) {
    const out = await performTokenRefresh(db, auditCtx, conn);
    return { ...out, refreshed: true };
  }
  if (!conn.token_encrypted) {
    throw new HttpError(409, '同期接続が有効になっていないか、トークンが未登録です。', 'SYNC_NOT_ENABLED');
  }
  return {
    accessToken: decryptToken(String(conn.token_encrypted)),
    refreshTokenEncrypted: conn.refresh_token_encrypted ? String(conn.refresh_token_encrypted) : null,
    refreshed: false,
  };
}

async function withTokenRefresh<T>(
  db: Db,
  auditCtx: { tenantId: string; userId: string; name?: string; isAdmin?: boolean },
  conn: ConnectionTokenRow,
  fn: (accessToken: string) => Promise<T>,
): Promise<T> {
  const initial = await ensureValidAccessToken(db, auditCtx, conn);
  try {
    return await fn(initial.accessToken);
  } catch (err) {
    if (!isUnauthorizedProviderError(err)) throw err;
    const expectedEpoch = Number(conn.connection_epoch ?? 1);
    if (initial.refreshed) {
      await markNeedsReauth(db, auditCtx, conn.id, conn.provider, expectedEpoch, initial.refreshTokenEncrypted);
      throw new HttpError(401, '同期トークンの有効期限が切れました。再認証してください。', 'TOKEN_EXPIRED_REAUTH_REQUIRED');
    }
    const next = await performTokenRefresh(db, auditCtx, conn, { forceOn401: true });
    try {
      return await fn(next.accessToken);
    } catch (retryErr) {
      if (isUnauthorizedProviderError(retryErr)) {
        await markNeedsReauth(db, auditCtx, conn.id, conn.provider, expectedEpoch, next.refreshTokenEncrypted);
        throw new HttpError(401, '同期トークンの有効期限が切れました。再認証してください。', 'TOKEN_EXPIRED_REAUTH_REQUIRED');
      }
      throw retryErr;
    }
  }
}

async function executeSyncForConnection(
  db: Db,
  auditCtx: { tenantId: string; userId: string; name?: string; isAdmin?: boolean },
  conn: ConnectionTokenRow,
): Promise<{ fetched: number; inserted: number; updated: number; deleted: number; skippedUnknown: number; nextCursor: string | null }> {
  const provider = conn.provider;
  const expectedEpoch = Number(conn.connection_epoch ?? 1);
  const res = await withTokenRefresh(db, auditCtx, conn, (accessToken) =>
    getAdapter(provider).fetchDelta({
      accessToken,
      cursor: conn.sync_cursor ? String(conn.sync_cursor) : null,
      scopes: Array.isArray(conn.scopes) ? conn.scopes.map(String) : [],
    }),
  );

  return db.write(async (q) => {
    // Re-check connection epoch & enabled state under row lock before persisting fetched items or cursor.
    const locked = (await q(
      `select id, account_email, known_contacts_only
         from rock.external_sync_connection
        where id = $1 and tenant_id = $2 and user_id = $3 and connection_epoch = $4 and enabled = true
        for update`,
      [conn.id, auditCtx.tenantId, auditCtx.userId, expectedEpoch],
    )).rows[0];
    if (!locked) {
      throw new HttpError(409, '同期接続の状態が変更されたため結果を破棄しました。', 'SYNC_STATE_CHANGED');
    }
    const knownOnly = locked.known_contacts_only !== false;
    const known = knownOnly ? await loadKnownRecipientSets(q, auditCtx.tenantId) : null;
    let inserted = 0;
    let updated = 0;
    let deleted = 0;
    let skippedUnknown = 0;
    for (const item of res.items) {
      if (!item.externalId || (item.kind !== 'email' && item.kind !== 'calendar')) continue;
      const extId = String(item.externalId).slice(0, 255);
      if (item.deleted) {
        const del = await q(
          'delete from rock.synced_activity where tenant_id = $1 and connection_id = $2 and external_id = $3 and recorded_deal_id is null',
          [auditCtx.tenantId, conn.id, extId],
        );
        if (del.rowCount) deleted += 1;
        continue;
      }
      if (known && !isKnownActivity(item, String(locked.account_email), known)) {
        skippedUnknown += 1;
        continue;
      }
      const occurredAt = !Number.isNaN(Date.parse(item.occurredAt)) ? new Date(item.occurredAt).toISOString() : new Date().toISOString();
      const r = await q(
        `insert into rock.synced_activity (tenant_id, connection_id, user_id, provider, external_id, kind, subject, snippet, participants_json, occurred_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamptz)
         on conflict (tenant_id, connection_id, external_id) do update
           set subject = excluded.subject,
               snippet = excluded.snippet,
               participants_json = excluded.participants_json,
               occurred_at = excluded.occurred_at
         where (rock.synced_activity.subject, rock.synced_activity.snippet, rock.synced_activity.participants_json, rock.synced_activity.occurred_at)
               is distinct from (excluded.subject, excluded.snippet, excluded.participants_json, excluded.occurred_at)
         returning (xmax = 0) as is_insert`,
        [
          auditCtx.tenantId,
          conn.id,
          auditCtx.userId,
          provider,
          extId,
          item.kind,
          String(item.subject ?? '').slice(0, MAX_SUBJECT_LEN),
          String(item.snippet ?? '').slice(0, 1000),
          JSON.stringify((item.participants ?? []).slice(0, 20).map((p) => String(p).slice(0, 254))),
          occurredAt,
        ],
      );
      if (r.rowCount) {
        if (r.rows[0]?.is_insert) inserted += 1;
        else updated += 1;
      }
    }
    await q(
      `update rock.external_sync_connection
          set sync_cursor = $2,
              status = 'connected',
              last_error_code = null,
              last_error_at = null,
              next_retry_at = null,
              last_synced_at = now(),
              updated_at = now()
        where id = $1 and tenant_id = $3 and user_id = $4 and connection_epoch = $5`,
      [conn.id, res.nextCursor, auditCtx.tenantId, auditCtx.userId, expectedEpoch],
    );
    await recordAudit(q, auditCtx as any, {
      action: 'sync.run',
      objectType: 'external_sync_connection',
      objectId: conn.id,
      detail: { provider, fetched: res.items.length, inserted, updated, deleted, skippedUnknown },
    });
    return { fetched: res.items.length, inserted, updated, deleted, skippedUnknown, nextCursor: res.nextCursor };
  });
}

/**
 * Periodically polls active external sync connections across all tenants where the egress gate permits sync.
 * Skips deactivated users, applies backoff on errors to prevent head-of-line starvation, and isolates failures per connection.
 */
export async function processScheduledExternalSyncs(
  db: Db,
  options: { limitPerTenant?: number } = {},
): Promise<{ tenants: number; synced: number; reauthRequired: number; errors: number }> {
  const limit = Math.min(Math.max(Math.trunc(options.limitPerTenant ?? 20), 1), 100);
  const tenants = (await db.read((q) => q('select id from rock.tenant order by id'))).rows.map((r) => String(r.id));
  let synced = 0;
  let reauthRequired = 0;
  let errors = 0;

  for (const tenantId of tenants) {
    try {
      await runWithTenant(tenantId, async () => {
        const hasTestAdapter = Boolean(testAdapterOverride?.google || testAdapterOverride?.microsoft);
        const gate = await evaluateExternalSyncGate(db, tenantId, { isTestAdapter: hasTestAdapter });
        if (!gate.allowed) return;

        const conns = (await db.read((q) => q(
          `select c.id, c.user_id, c.provider, c.provider_account_id, c.account_email, c.enabled, c.scopes,
                  c.token_encrypted, c.refresh_token_encrypted, c.token_expires_at, c.connection_epoch,
                  c.status, c.known_contacts_only, c.sync_cursor
             from rock.external_sync_connection c
             join rock.app_user u on u.id = c.user_id and u.tenant_id = c.tenant_id
            where c.tenant_id = $1
              and u.active = true
              and c.enabled = true
              and c.token_encrypted is not null
              and c.status <> 'needs_reauth'
              and (c.next_retry_at is null or c.next_retry_at <= now())
              and (c.last_synced_at is null or c.last_synced_at < now() - interval '5 minutes')
            order by coalesce(c.last_synced_at, to_timestamp(0)) asc, c.id asc
            limit $2`,
          [tenantId, limit],
        ))).rows as ConnectionTokenRow[];

        for (const conn of conns) {
          const providerGate = await evaluateExternalSyncGate(db, tenantId, {
            isTestAdapter: Boolean(testAdapterOverride?.[conn.provider]),
          });
          if (!providerGate.allowed) continue;
          const auditCtx = { tenantId, userId: String(conn.user_id), name: 'sync-worker', isAdmin: false };
          try {
            await executeSyncForConnection(db, auditCtx, conn);
            synced += 1;
          } catch (err) {
            if (err instanceof HttpError && err.code === 'TOKEN_EXPIRED_REAUTH_REQUIRED') {
              reauthRequired += 1;
              continue;
            }
            if (err instanceof HttpError && err.code === 'SYNC_STATE_CHANGED') {
              continue;
            }
            errors += 1;
            await db.write(async (q) => {
              const r = await q(
                `update rock.external_sync_connection
                    set status = 'error',
                        last_error_code = 'SYNC_FAILED',
                        last_error_at = now(),
                        next_retry_at = now() + interval '15 minutes',
                        updated_at = now()
                  where id = $1 and tenant_id = $2 and user_id = $3 and connection_epoch = $4`,
                [conn.id, tenantId, conn.user_id, Number(conn.connection_epoch ?? 1)],
              );
              if (!r.rowCount) return;
              await recordAudit(q, auditCtx as any, {
                action: 'sync.run.failed',
                objectType: 'external_sync_connection',
                objectId: conn.id,
                outcome: 'failure',
                detail: { provider: conn.provider, errorCode: 'SYNC_FAILED' },
              });
            }).catch((auditErr) => logServerError(newErrorId(), 'sync.worker.audit', auditErr, { tenantId, connId: conn.id }));
          }
        }
      });
    } catch (e) {
      errors += 1;
      logServerError(newErrorId(), 'sync.worker.tenant', e, { tenantId });
    }
  }
  return { tenants: tenants.length, synced, reauthRequired, errors };
}

export function mountExternalSync(app: Hono<AppEnv>, db: Db): void {
  app.post('/sync/oauth/:provider/start', async (c) => {
    const ctx = c.var.ctx;
    const provider = oneOf(c.req.param('provider'), PROVIDERS, 'プロバイダー');
    const syncGate = await evaluateExternalSyncGate(db, ctx.tenantId, {
      isTestAdapter: Boolean(testAdapterOverride?.[provider]),
    });
    if (!syncGate.allowed) {
      throw new HttpError(403, syncGate.message ?? '外部メール/予定同期は現在無効です。', syncGate.reason === 'emergency_stopped' ? 'EMERGENCY_STOPPED' : 'EXTERNAL_SYNC_DISABLED');
    }
    const cfg = readOAuthConfig(provider, { allowPlaceholderForTest: Boolean(testAdapterOverride?.[provider]?.exchangeCode) });
    const state = randomBytes(24).toString('base64url');
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MINUTES * 60_000).toISOString();

    await db.write(async (q) => {
      await q('delete from rock.external_sync_oauth_state where tenant_id = $1 and expires_at <= now()', [ctx.tenantId]);
      await q(
        `insert into rock.external_sync_oauth_state (state, tenant_id, user_id, provider, code_verifier_encrypted, redirect_uri, expires_at)
         values ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
        [state, ctx.tenantId, ctx.userId, provider, encryptToken(codeVerifier), cfg.redirectUri, expiresAt],
      );
      await recordAudit(q, ctx, { action: 'sync.oauth.start', objectType: 'external_sync_connection', detail: { provider } });
    });

    return c.json({
      provider,
      authorizeUrl: buildAuthorizeUrl(provider, cfg, state, codeChallenge),
      state,
      expiresAt,
    });
  });

  app.post('/sync/oauth/:provider/callback', async (c) => {
    const ctx = c.var.ctx;
    const provider = oneOf(c.req.param('provider'), PROVIDERS, 'プロバイダー');
    const b = only(await readJson(c), ['code', 'state']);
    const code = text(b.code, '認可コード', 4096, true);
    const state = text(b.state, 'state', 256, true);

    const stateRow = await db.write(async (q) => {
      const r = await q(
        `delete from rock.external_sync_oauth_state
          where state = $1 and tenant_id = $2 and user_id = $3 and provider = $4 and expires_at > now()
          returning code_verifier_encrypted, redirect_uri`,
        [state, ctx.tenantId, ctx.userId, provider],
      );
      return r.rows[0] ?? null;
    });
    if (!stateRow) {
      throw new HttpError(400, 'OAuth state が無効または期限切れです。もう一度連携を開始してください。', 'OAUTH_STATE_INVALID');
    }

    const codeVerifier = decryptToken(String(stateRow.code_verifier_encrypted));
    const syncGate = await evaluateExternalSyncGate(db, ctx.tenantId, {
      isTestAdapter: Boolean(testAdapterOverride?.[provider]),
    });
    if (!syncGate.allowed) {
      throw new HttpError(403, syncGate.message ?? '外部メール/予定同期は現在無効です。', syncGate.reason === 'emergency_stopped' ? 'EMERGENCY_STOPPED' : 'EXTERNAL_SYNC_DISABLED');
    }
    const adapter = getAdapter(provider);
    if (!adapter.exchangeCode) {
      throw new HttpError(503, 'このプロバイダーの OAuth 交換は利用できません。', 'SYNC_OAUTH_NOT_CONFIGURED');
    }
    const exchanged = await adapter.exchangeCode({
      code,
      codeVerifier,
      redirectUri: String(stateRow.redirect_uri),
    });

    const tokenEncrypted = encryptToken(exchanged.accessToken);
    const refreshEncrypted = exchanged.refreshToken ? encryptToken(exchanged.refreshToken) : null;
    const tokenExpiresAt = typeof exchanged.expiresInSec === 'number' && Number.isFinite(exchanged.expiresInSec) && exchanged.expiresInSec > 0
      ? new Date(Date.now() + exchanged.expiresInSec * 1000).toISOString()
      : null;
    const scopes = Array.isArray(exchanged.scopes) ? exchanged.scopes.slice(0, MAX_SCOPES) : DEFAULT_OAUTH_SCOPES[provider];
    const providerAccountId = (exchanged.providerAccountId ?? exchanged.accountEmail).trim().toLowerCase().slice(0, 255);

    const saved = await db.write(async (q) => {
      const existing = (await q(
        'select id, provider_account_id, account_email, refresh_token_encrypted, sync_cursor, last_synced_at, known_contacts_only from rock.external_sync_connection where tenant_id = $1 and user_id = $2 and provider = $3 for update',
        [ctx.tenantId, ctx.userId, provider],
      )).rows[0];
      const existingIdentity = existing ? String(existing.provider_account_id || existing.account_email || '').trim().toLowerCase() : null;
      const accountChanged = Boolean(existing && existingIdentity && existingIdentity !== providerAccountId);

      if (accountChanged && existing) {
        // Clear unrecorded activities from the previous external account so mailboxes are never mixed.
        await q(
          'delete from rock.synced_activity where tenant_id = $1 and connection_id = $2 and recorded_deal_id is null',
          [ctx.tenantId, existing.id],
        );
      }

      const row = (await q(
        `insert into rock.external_sync_connection
           (tenant_id, user_id, provider, provider_account_id, account_email, enabled, scopes, token_encrypted, refresh_token_encrypted, token_expires_at, connection_epoch, next_retry_at, status, last_error_code, last_error_at, known_contacts_only)
         values ($1, $2, $3, $4, $5, true, $6::text[], $7, $8, $9::timestamptz, 1, null, 'connected', null, null, true)
         on conflict (tenant_id, user_id, provider)
         do update set provider_account_id = excluded.provider_account_id,
                       account_email = excluded.account_email,
                       enabled = true,
                       scopes = excluded.scopes,
                       token_encrypted = excluded.token_encrypted,
                       refresh_token_encrypted = case when $10 then excluded.refresh_token_encrypted else coalesce(excluded.refresh_token_encrypted, rock.external_sync_connection.refresh_token_encrypted) end,
                       token_expires_at = excluded.token_expires_at,
                       connection_epoch = rock.external_sync_connection.connection_epoch + 1,
                       next_retry_at = null,
                       sync_cursor = case when $10 then null else rock.external_sync_connection.sync_cursor end,
                       last_synced_at = case when $10 then null else rock.external_sync_connection.last_synced_at end,
                       known_contacts_only = case when $10 then true else rock.external_sync_connection.known_contacts_only end,
                       status = 'connected',
                       last_error_code = null,
                       last_error_at = null,
                       updated_at = now()
         returning ${CONN_COLS}`,
        [ctx.tenantId, ctx.userId, provider, providerAccountId, exchanged.accountEmail, scopes, tokenEncrypted, refreshEncrypted, tokenExpiresAt, accountChanged],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'sync.oauth.connected',
        objectType: 'external_sync_connection',
        objectId: row.id,
        detail: { provider, hasRefreshToken: Boolean(row.has_refresh_token), accountChanged },
      });
      return connectionDto(row);
    });
    return c.json(saved);
  });

  app.get('/sync/connections', async (c) => {
    const ctx = c.var.ctx;
    const items = await db.read(async (q) => (await q(
      `select ${CONN_COLS} from rock.external_sync_connection where tenant_id = $1 and user_id = $2 order by provider asc`,
      [ctx.tenantId, ctx.userId],
    )).rows.map((r) => connectionDto(r)));
    return c.json({ items });
  });

  app.post('/sync/connections', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['provider', 'accountEmail', 'enabled', 'scopes', 'accessToken', 'refreshToken', 'tokenExpiresAt', 'knownContactsOnly']);
    const provider = oneOf(b.provider, PROVIDERS, 'プロバイダー');
    const accountEmail = validateEmail(b.accountEmail, 'アカウントメール');
    const enabled = b.enabled === undefined ? false : bool(b.enabled, '有効');
    const scopes = validateScopes(b.scopes);
    const knownContactsOnly = b.knownContactsOnly === undefined ? true : bool(b.knownContactsOnly, '既知の取引先・担当者のみ');
    const tokenPlain = b.accessToken === undefined || b.accessToken === null || b.accessToken === ''
      ? null
      : text(b.accessToken, 'アクセストークン', 4096, true);
    const refreshPlain = b.refreshToken === undefined || b.refreshToken === null || b.refreshToken === ''
      ? null
      : text(b.refreshToken, 'リフレッシュトークン', 4096, true);
    if (isProduction() && (tokenPlain || refreshPlain)) {
      throw new HttpError(403, '本番環境では手動トークン登録は禁止されています。OAuth 連携を使用してください。', 'MANUAL_TOKEN_FORBIDDEN_IN_PROD');
    }
    const tokenExpiresAt = parseOptionalIsoDate(b.tokenExpiresAt, 'トークン有効期限') ?? null;
    if (enabled && !tokenPlain) {
      throw new HttpError(409, '同期を有効にするにはアクセストークンの登録が必要です。', 'SYNC_NOT_ENABLED');
    }
    const tokenEncrypted = tokenPlain ? encryptToken(tokenPlain) : null;
    const refreshEncrypted = refreshPlain ? encryptToken(refreshPlain) : null;
    const status: SyncConnectionStatus = enabled && tokenEncrypted ? 'connected' : 'disconnected';

    const saved = await db.write(async (q) => {
      const row = (await q(
        `insert into rock.external_sync_connection
           (tenant_id, user_id, provider, account_email, enabled, scopes, token_encrypted, refresh_token_encrypted, token_expires_at, status, last_error_code, last_error_at, known_contacts_only)
         values ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9::timestamptz, $10, null, null, $11)
         on conflict (tenant_id, user_id, provider)
         do update set account_email = excluded.account_email,
                       enabled = excluded.enabled,
                       scopes = excluded.scopes,
                       token_encrypted = coalesce(excluded.token_encrypted, rock.external_sync_connection.token_encrypted),
                       refresh_token_encrypted = coalesce(excluded.refresh_token_encrypted, rock.external_sync_connection.refresh_token_encrypted),
                       token_expires_at = coalesce(excluded.token_expires_at, rock.external_sync_connection.token_expires_at),
                       status = excluded.status,
                       known_contacts_only = excluded.known_contacts_only,
                       updated_at = now()
         returning ${CONN_COLS}`,
        [ctx.tenantId, ctx.userId, provider, accountEmail, enabled, scopes, tokenEncrypted, refreshEncrypted, tokenExpiresAt, status, knownContactsOnly],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'sync.connection.upsert', objectType: 'external_sync_connection', objectId: row.id, detail: { provider, enabled, hasToken: Boolean(row.has_token), knownContactsOnly } });
      return connectionDto(row);
    });
    return c.json(saved, 201);
  });

  app.patch('/sync/connections/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), CONN_NOT_FOUND);
    const b = only(await readJson(c), ['accountEmail', 'enabled', 'scopes', 'accessToken', 'refreshToken', 'tokenExpiresAt', 'knownContactsOnly']);
    const hasManualToken = (typeof b.accessToken === 'string' && b.accessToken.length > 0)
      || (typeof b.refreshToken === 'string' && b.refreshToken.length > 0);
    if (isProduction() && hasManualToken) {
      throw new HttpError(403, '本番環境では手動トークン登録は禁止されています。OAuth 連携を使用してください。', 'MANUAL_TOKEN_FORBIDDEN_IN_PROD');
    }

    const saved = await db.write(async (q) => {
      const cur = (await q(
        `select id, account_email, enabled, scopes, token_encrypted, refresh_token_encrypted, token_expires_at, status, known_contacts_only
           from rock.external_sync_connection
          where id = $1 and tenant_id = $2 and user_id = $3
          for update`,
        [id, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!cur) throw new HttpError(404, CONN_NOT_FOUND);
      const nextEmail = b.accountEmail === undefined ? String(cur.account_email) : validateEmail(b.accountEmail, 'アカウントメール');
      const nextEnabled = b.enabled === undefined ? Boolean(cur.enabled) : bool(b.enabled, '有効');
      const nextScopes = b.scopes === undefined ? (Array.isArray(cur.scopes) ? cur.scopes : []) : validateScopes(b.scopes);
      const nextKnownOnly = b.knownContactsOnly === undefined ? cur.known_contacts_only !== false : bool(b.knownContactsOnly, '既知の取引先・担当者のみ');
      const widenedFilter = cur.known_contacts_only !== false && nextKnownOnly === false;
      const nextTokenEncrypted = b.accessToken === undefined
        ? cur.token_encrypted
        : (b.accessToken === null || b.accessToken === '' ? null : encryptToken(text(b.accessToken, 'アクセストークン', 4096, true)));
      const nextRefreshEncrypted = b.refreshToken === undefined
        ? cur.refresh_token_encrypted
        : (b.refreshToken === null || b.refreshToken === '' ? null : encryptToken(text(b.refreshToken, 'リフレッシュトークン', 4096, true)));
      const parsedExpiry = parseOptionalIsoDate(b.tokenExpiresAt, 'トークン有効期限');
      const nextExpiresAt = parsedExpiry === undefined ? cur.token_expires_at : parsedExpiry;
      if (nextEnabled && !nextTokenEncrypted) {
        throw new HttpError(409, '同期を有効にするにはアクセストークンの登録が必要です。', 'SYNC_NOT_ENABLED');
      }
      const nextStatus: SyncConnectionStatus = !nextTokenEncrypted
        ? 'disconnected'
        : nextEnabled
          ? 'connected'
          : (cur.status === 'needs_reauth' ? 'needs_reauth' : 'disconnected');
      const updated = (await q(
        `update rock.external_sync_connection
            set account_email = $2,
                enabled = $3,
                scopes = $4::text[],
                token_encrypted = $5,
                refresh_token_encrypted = $6,
                token_expires_at = $7::timestamptz,
                connection_epoch = connection_epoch + 1,
                next_retry_at = null,
                status = $8,
                known_contacts_only = $9,
                sync_cursor = case when $12 then null else sync_cursor end,
                last_error_code = case when $8 = 'connected' then null else last_error_code end,
                last_error_at = case when $8 = 'connected' then null else last_error_at end,
                updated_at = now()
          where id = $1 and tenant_id = $10 and user_id = $11
          returning ${CONN_COLS}`,
        [id, nextEmail, nextEnabled, nextScopes, nextTokenEncrypted, nextRefreshEncrypted, nextExpiresAt, nextStatus, nextKnownOnly, ctx.tenantId, ctx.userId, widenedFilter],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'sync.connection.update', objectType: 'external_sync_connection', objectId: id, detail: { enabled: nextEnabled, hasToken: Boolean(updated.has_token), knownContactsOnly: nextKnownOnly, cursorReset: widenedFilter } });
      return connectionDto(updated);
    });
    return c.json(saved);
  });

  app.post('/sync/connections/:id/revoke', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), CONN_NOT_FOUND);
    const conn = await db.read(async (q) => (await q(
      'select id, provider, token_encrypted, refresh_token_encrypted, connection_epoch from rock.external_sync_connection where id = $1 and tenant_id = $2 and user_id = $3',
      [id, ctx.tenantId, ctx.userId],
    )).rows[0]);
    if (!conn) throw new HttpError(404, CONN_NOT_FOUND);
    const expectedEpoch = Number(conn.connection_epoch ?? 1);

    const provider = conn.provider as SyncProviderKind;
    const adapter = getAdapter(provider);
    let upstreamRevoked = false;
    if (adapter.revokeToken) {
      const targetBlob = conn.refresh_token_encrypted || conn.token_encrypted;
      if (targetBlob) {
        const gate = await evaluateExternalSyncGate(db, ctx.tenantId, {
          isTestAdapter: Boolean(testAdapterOverride?.[provider]),
        });
        if (gate.allowed) {
          try {
            const plain = decryptToken(String(targetBlob));
            await adapter.revokeToken({ token: plain });
            upstreamRevoked = true;
          } catch (err) {
            // Proceed with local token purge even if upstream revocation fails (fail-safe disconnect).
            logServerError(newErrorId(), 'sync.revoke.upstream', err, { connId: id, provider });
          }
        }
      }
    }

    const revoked = await db.write(async (q) => {
      const r = (await q(
        `update rock.external_sync_connection
            set token_encrypted = null,
                refresh_token_encrypted = null,
                token_expires_at = null,
                connection_epoch = connection_epoch + 1,
                next_retry_at = null,
                enabled = false,
                status = 'disconnected',
                last_error_code = null,
                last_error_at = null,
                updated_at = now()
          where id = $1 and tenant_id = $2 and user_id = $3 and connection_epoch = $4
          returning ${CONN_COLS}`,
        [id, ctx.tenantId, ctx.userId, expectedEpoch],
      )).rows[0];
      if (!r) {
        const exists = (await q(
          'select 1 from rock.external_sync_connection where id = $1 and tenant_id = $2 and user_id = $3',
          [id, ctx.tenantId, ctx.userId],
        )).rowCount;
        if (exists) {
          throw new HttpError(409, '同期接続の状態が変更されたため解除を中断しました。再読み込みしてください。', 'SYNC_STATE_CHANGED');
        }
        throw new HttpError(404, CONN_NOT_FOUND);
      }
      await recordAudit(q, ctx, { action: 'sync.connection.revoke', objectType: 'external_sync_connection', objectId: id, detail: { provider, upstreamRevoked } });
      return r;
    });
    return c.json({ ...connectionDto(revoked), upstreamRevoked });
  });

  app.delete('/sync/connections/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), CONN_NOT_FOUND);
    await db.write(async (q) => {
      const r = await q('delete from rock.external_sync_connection where id = $1 and tenant_id = $2 and user_id = $3 returning id', [id, ctx.tenantId, ctx.userId]);
      if (!r.rowCount) throw new HttpError(404, CONN_NOT_FOUND);
      await recordAudit(q, ctx, { action: 'sync.connection.delete', objectType: 'external_sync_connection', objectId: id });
    });
    return c.json({ ok: true });
  });

  app.post('/sync/connections/:id/run', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), CONN_NOT_FOUND);
    const conn = await db.read(async (q) => (await q(
      `select id, user_id, provider, provider_account_id, account_email, enabled, scopes,
              token_encrypted, refresh_token_encrypted, token_expires_at, connection_epoch,
              status, known_contacts_only, sync_cursor
         from rock.external_sync_connection
        where id = $1 and tenant_id = $2 and user_id = $3`,
      [id, ctx.tenantId, ctx.userId],
    )).rows[0]) as ConnectionTokenRow | undefined;
    if (!conn) throw new HttpError(404, CONN_NOT_FOUND);
    if (!conn.enabled || !conn.token_encrypted) {
      throw new HttpError(409, '同期接続が有効になっていないか、トークンが未登録です。', 'SYNC_NOT_ENABLED');
    }
    const syncGate = await evaluateExternalSyncGate(db, ctx.tenantId, {
      isTestAdapter: Boolean(testAdapterOverride?.[conn.provider]),
    });
    if (!syncGate.allowed) {
      throw new HttpError(403, syncGate.message ?? '外部メール/予定同期は現在無効です。', syncGate.reason === 'emergency_stopped' ? 'EMERGENCY_STOPPED' : 'EXTERNAL_SYNC_DISABLED');
    }
    const summary = await executeSyncForConnection(db, ctx, conn);
    return c.json(summary);
  });

  app.get('/sync/activities', async (c) => {
    const ctx = c.var.ctx;
    const recorded = c.req.query('recorded');
    const items = await db.read(async (q) => {
      const conds = ['tenant_id = $1', 'user_id = $2'];
      if (recorded === '1') conds.push('recorded_deal_id is not null');
      if (recorded === '0') conds.push('recorded_deal_id is null');
      return (await q(
        `select ${ACT_COLS} from rock.synced_activity where ${conds.join(' and ')} order by occurred_at desc, id desc limit 100`,
        [ctx.tenantId, ctx.userId],
      )).rows.map((r) => activityDto(r));
    });
    return c.json({ items });
  });

  app.post('/sync/activities/:id/record', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), ACT_NOT_FOUND);
    const b = only(await readJson(c), ['dealId']);
    const dealId = uuid(b.dealId, '商談');

    const saved = await db.write(async (q) => {
      const act = (await q(
        'select id, kind, subject, snippet, provider, occurred_at, recorded_deal_id from rock.synced_activity where id = $1 and tenant_id = $2 and user_id = $3 for update',
        [id, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!act) throw new HttpError(404, ACT_NOT_FOUND);
      if (act.recorded_deal_id) {
        throw new HttpError(409, 'このアクティビティは既に商談へ記録済みです。', 'ALREADY_RECORDED');
      }
      const deal = (await q(
        `select id, owner_id, version from rock.deal
          where id = $1 and tenant_id = $2 and archived_at is null
            and ${dealWritablePredicate('rock.deal', '$2', '$3')}
          for update`,
        [dealId, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!deal) throw new HttpError(404, '商談が見つかりません。');
      assertAllowed(ctx, 'Deal', 'update', { id: String(deal.id), version: Number(deal.version) });

      const evKind = act.kind === 'calendar' ? 'meeting' : 'email';
      const body = [String(act.subject ?? ''), String(act.snippet ?? '')].filter(Boolean).join('\n').slice(0, 1000) || '(件名なし)';
      const evRow = (await q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body)
         values ($1, $2, $3, $4, $5)
         returning id`,
        [ctx.tenantId, dealId, ctx.userId, evKind, body],
      )).rows[0];
      await q(
        `update rock.deal
            set touched_at = now(),
                updated_at = now(),
                last_contact_at = greatest(coalesce(last_contact_at, '-infinity'::timestamptz), least(now(), $3::timestamptz))
          where id = $1 and tenant_id = $2`,
        [dealId, ctx.tenantId, act.occurred_at],
      );
      const updated = (await q(
        `update rock.synced_activity
            set recorded_deal_id = $2, recorded_event_id = $3, recorded_at = now()
          where id = $1 and tenant_id = $4 and user_id = $5 and recorded_deal_id is null
          returning ${ACT_COLS}`,
        [id, dealId, evRow.id, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!updated) throw new HttpError(409, 'このアクティビティは既に商談へ記録済みです。', 'ALREADY_RECORDED');
      await recordAudit(q, ctx, { action: 'sync.activity.record', objectType: 'deal', objectId: dealId, detail: { activityId: id, kind: evKind, provider: act.provider } });
      return activityDto(updated);
    });
    return c.json(saved);
  });

  app.post('/sync/send-email', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['connectionId', 'to', 'subject', 'body', 'dealId']);
    const connectionId = uuid(b.connectionId, '同期接続');
    const to = validateEmail(b.to, '宛先メールアドレス');
    const subject = text(b.subject, '件名', MAX_SUBJECT_LEN, true);
    const body = text(b.body, '本文', MAX_BODY_LEN, true);
    const dealId = b.dealId === undefined || b.dealId === null || b.dealId === '' ? null : uuid(b.dealId, '商談');

    const conn = await db.read(async (q) => {
      if (dealId) {
        const deal = (await q(
          `select id, owner_id, version from rock.deal
            where id = $1 and tenant_id = $2 and archived_at is null
              and ${dealWritablePredicate('rock.deal', '$2', '$3')}`,
          [dealId, ctx.tenantId, ctx.userId],
        )).rows[0];
        if (!deal) throw new HttpError(404, '商談が見つかりません。');
        assertAllowed(ctx, 'Deal', 'update', { id: String(deal.id), version: Number(deal.version) });
      }
      return (await q(
        `select id, user_id, provider, provider_account_id, account_email, enabled, scopes,
                token_encrypted, refresh_token_encrypted, token_expires_at, connection_epoch,
                status, known_contacts_only, sync_cursor
           from rock.external_sync_connection
          where id = $1 and tenant_id = $2 and user_id = $3`,
        [connectionId, ctx.tenantId, ctx.userId],
      )).rows[0];
    }) as ConnectionTokenRow | undefined;
    if (!conn) throw new HttpError(404, CONN_NOT_FOUND);
    if (!conn.enabled || !conn.token_encrypted) {
      throw new HttpError(409, '同期接続が有効になっていないか、トークンが未登録です。', 'SYNC_NOT_ENABLED');
    }

    const provider = conn.provider;
    const syncGate = await evaluateExternalSyncGate(db, ctx.tenantId, {
      isTestAdapter: Boolean(testAdapterOverride?.[provider]),
    });
    if (!syncGate.allowed) {
      throw new HttpError(403, syncGate.message ?? '外部メール送信は現在無効です。', syncGate.reason === 'emergency_stopped' ? 'EMERGENCY_STOPPED' : 'EXTERNAL_SYNC_DISABLED');
    }
    // Fail-closed pre-send audit before invoking external mail API.
    try {
      await db.write((q) => recordAudit(q, ctx, {
        action: 'sync.email.pre_send',
        objectType: 'external_sync_connection',
        objectId: connectionId,
        detail: { provider, hasDeal: Boolean(dealId) },
      }));
    } catch {
      throw new HttpError(503, '事前監査ログを記録できないためメール送信を停止しました。', 'AUDIT_WRITE_FAILED');
    }

    let sent: { messageId: string };
    try {
      sent = await withTokenRefresh(db, ctx, conn, (accessToken) =>
        getAdapter(provider).sendEmail({
          to,
          subject,
          body,
          accessToken,
          fromEmail: String(conn.account_email),
        }),
      );
    } catch (err) {
      if (err instanceof HttpError && (err.code === 'TOKEN_EXPIRED_REAUTH_REQUIRED' || err.code === 'SYNC_STATE_CHANGED' || err.code === 'SYNC_REFRESH_TRANSIENT')) throw err;
      const isDefiniteRejection = err instanceof DefiniteSendRejectionError;
      const errorCode = isDefiniteRejection ? 'EMAIL_SEND_FAILED' : 'EMAIL_SEND_UNKNOWN';
      await db.write(async (q) => {
        await q(
          `update rock.external_sync_connection
              set last_error_code = $4,
                  last_error_at = now(),
                  updated_at = now()
            where id = $1 and tenant_id = $2 and user_id = $3 and connection_epoch = $5`,
          [connectionId, ctx.tenantId, ctx.userId, errorCode, Number(conn.connection_epoch ?? 1)],
        );
        await recordAudit(q, ctx, {
          action: 'sync.email.send_failed',
          objectType: 'external_sync_connection',
          objectId: connectionId,
          outcome: 'failure',
          detail: { provider, dealId, errorCode },
        });
      }).catch(() => undefined);
      if (isDefiniteRejection) {
        throw new HttpError(502, '外部メール送信に失敗しました。接続状態を確認のうえ再試行してください。', 'EMAIL_SEND_FAILED');
      }
      throw new HttpError(502, 'メール送信の結果を確認できませんでした。重複送信を避けるため送信済みフォルダーを確認してください。', 'EMAIL_SEND_UNKNOWN');
    }

    let recorded = false;
    try {
      await db.write(async (q) => {
        if (dealId) {
          await q(
            `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body)
             values ($1, $2, $3, 'email', $4)`,
            [ctx.tenantId, dealId, ctx.userId, `送信メール: ${subject}`.slice(0, 500)],
          );
          await q(
            `update rock.deal
                set touched_at = now(),
                    updated_at = now(),
                    last_contact_at = greatest(coalesce(last_contact_at, '-infinity'::timestamptz), now())
              where id = $1 and tenant_id = $2`,
            [dealId, ctx.tenantId],
          );
        }
        await q(
          `update rock.external_sync_connection
              set last_error_code = null,
                  last_error_at = null,
                  updated_at = now()
            where id = $1 and tenant_id = $2 and user_id = $3 and last_error_code in ('EMAIL_SEND_FAILED', 'EMAIL_SEND_UNKNOWN')`,
          [connectionId, ctx.tenantId, ctx.userId],
        );
        await recordAudit(q, ctx, { action: 'sync.email.send', objectType: 'external_sync_connection', objectId: connectionId, detail: { provider, dealId, hasMessageId: Boolean(sent.messageId) } });
      });
      recorded = true;
    } catch {
      // Do not return 500 after external SMTP/API send already succeeded (prevents blind duplicate resend).
      recorded = false;
    }
    if (!recorded) {
      return c.json({
        ok: true,
        provider,
        messageId: sent.messageId,
        recorded: false,
        warning: 'メール送信は成功しましたが、商談履歴への記録に失敗しました。重複送信を避けるため手動で記録してください。',
      });
    }
    return c.json({ ok: true, provider, messageId: sent.messageId, recorded: true });
  });
}
