// Phase C4: Opt-in Google Workspace (googleapis, Apache-2.0) and Microsoft 365 (@microsoft/microsoft-graph-client, MIT)
// email & calendar delta sync connector. Strict user ownership, AES-256-GCM token encryption, zero token leakage.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { Client } from '@microsoft/microsoft-graph-client';
import { google } from 'googleapis';
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, dealWritablePredicate } from '../access.ts';
import { assertAllowed } from '../authz.ts';
import { isProduction } from '../runtime-config.ts';
import { recordAudit } from '../audit.ts';
import { evaluateExternalSyncGate } from '../data-policy.ts';
import { readJson, requireId } from '../http.ts';
import { bool, oneOf, only, text, uuid } from '../validation.ts';

export type SyncProviderKind = 'google' | 'microsoft';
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
export type SyncProviderAdapter = {
  fetchDelta: (input: { accessToken: string; cursor: string | null; scopes: string[] }) => Promise<SyncFetchResult>;
  sendEmail: (input: SyncSendEmailInput) => Promise<{ messageId: string }>;
};

const PROVIDERS = ['google', 'microsoft'] as const;
const MAX_EMAIL_LEN = 254;
const MAX_SUBJECT_LEN = 200;
const MAX_BODY_LEN = 8000;
const MAX_SCOPES = 16;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONN_NOT_FOUND = '同期接続が見つかりません。';
const ACT_NOT_FOUND = '同期済みアクティビティが見つかりません。';

const CONN_COLS = 'id, user_id, provider, account_email, enabled, scopes, (token_encrypted is not null and token_encrypted <> \'\') as has_token, sync_cursor, last_synced_at, created_at, updated_at';
const ACT_COLS = 'id, connection_id, user_id, provider, external_id, kind, subject, snippet, participants_json, occurred_at, recorded_deal_id, recorded_event_id, recorded_at, created_at';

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

const MAX_SYNC_PAGES = 5;

const googleAdapter: SyncProviderAdapter = {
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
      const detail = await gmail.users.messages.get({ userId: 'me', id, format: 'metadata', metadataHeaders: ['Subject', 'From', 'To', 'Date'] });
      const headers = detail.data.payload?.headers ?? [];
      const header = (name: string) => headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';
      const rawDate = header('Date');
      const parsedDate = rawDate && !Number.isNaN(Date.parse(rawDate)) ? new Date(rawDate).toISOString() : new Date().toISOString();
      items.push({
        externalId: `gmail:${id}`,
        kind: 'email',
        subject: header('Subject').slice(0, MAX_SUBJECT_LEN),
        snippet: String(detail.data.snippet ?? '').slice(0, 1000),
        participants: [header('From'), header('To')].filter(Boolean).slice(0, 20),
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
          calItems.push({
            externalId: `gcal:${ev.id}`,
            kind: 'calendar',
            subject: String(ev.summary ?? '').slice(0, MAX_SUBJECT_LEN),
            snippet: String(ev.description ?? '').slice(0, 1000),
            participants: (ev.attendees ?? []).map((a) => String(a.email ?? '')).filter(Boolean).slice(0, 20),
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
      // Google Calendar returns 410 Gone when a syncToken expires or ACL changes; restart baseline cleanly.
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
        items.push({
          externalId: `m365mail:${m.id}`,
          kind: 'email',
          subject: String(m.subject ?? '').slice(0, MAX_SUBJECT_LEN),
          snippet: String(m.bodyPreview ?? '').slice(0, 1000),
          participants: [m.from?.emailAddress?.address].filter(Boolean).map(String).slice(0, 20),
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
        items.push({
          externalId: `m365cal:${ev.id}`,
          kind: 'calendar',
          subject: String(ev.subject ?? '').slice(0, MAX_SUBJECT_LEN),
          snippet: String(ev.bodyPreview ?? '').slice(0, 1000),
          participants: (ev.attendees ?? []).map((a: any) => String(a?.emailAddress?.address ?? '')).filter(Boolean).slice(0, 20),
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
    const client = Client.init({ authProvider: (done) => done(null, accessToken) });
    await client.api('/me/sendMail').post({
      message: {
        subject,
        body: { contentType: 'Text', content: body },
        toRecipients: [{ emailAddress: { address: to } }],
      },
      saveToSentItems: true,
    });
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
    provider: r.provider,
    accountEmail: r.account_email,
    enabled: Boolean(r.enabled),
    scopes: Array.isArray(r.scopes) ? r.scopes.map(String) : [],
    hasToken: Boolean(r.has_token),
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

export function mountExternalSync(app: Hono<AppEnv>, db: Db): void {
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
    const b = only(await readJson(c), ['provider', 'accountEmail', 'enabled', 'scopes', 'accessToken']);
    const provider = oneOf(b.provider, PROVIDERS, 'プロバイダー');
    const accountEmail = validateEmail(b.accountEmail, 'アカウントメール');
    const enabled = b.enabled === undefined ? false : bool(b.enabled, '有効');
    const scopes = validateScopes(b.scopes);
    const tokenPlain = b.accessToken === undefined || b.accessToken === null || b.accessToken === ''
      ? null
      : text(b.accessToken, 'アクセストークン', 4096, true);
    if (enabled && !tokenPlain) {
      throw new HttpError(409, '同期を有効にするにはアクセストークンの登録が必要です。', 'SYNC_NOT_ENABLED');
    }
    const tokenEncrypted = tokenPlain ? encryptToken(tokenPlain) : null;

    const saved = await db.write(async (q) => {
      const row = (await q(
        `insert into rock.external_sync_connection (tenant_id, user_id, provider, account_email, enabled, scopes, token_encrypted)
         values ($1, $2, $3, $4, $5, $6::text[], $7)
         on conflict (tenant_id, user_id, provider)
         do update set account_email = excluded.account_email, enabled = excluded.enabled, scopes = excluded.scopes,
           token_encrypted = coalesce(excluded.token_encrypted, rock.external_sync_connection.token_encrypted),
           updated_at = now()
         returning ${CONN_COLS}`,
        [ctx.tenantId, ctx.userId, provider, accountEmail, enabled, scopes, tokenEncrypted],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'sync.connection.upsert', objectType: 'external_sync_connection', objectId: row.id, detail: { provider, enabled, hasToken: Boolean(row.has_token) } });
      return connectionDto(row);
    });
    return c.json(saved, 201);
  });

  app.patch('/sync/connections/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), CONN_NOT_FOUND);
    const b = only(await readJson(c), ['accountEmail', 'enabled', 'scopes', 'accessToken']);

    const saved = await db.write(async (q) => {
      const cur = (await q(
        'select id, account_email, enabled, scopes, token_encrypted from rock.external_sync_connection where id = $1 and tenant_id = $2 and user_id = $3 for update',
        [id, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!cur) throw new HttpError(404, CONN_NOT_FOUND);
      const nextEmail = b.accountEmail === undefined ? String(cur.account_email) : validateEmail(b.accountEmail, 'アカウントメール');
      const nextEnabled = b.enabled === undefined ? Boolean(cur.enabled) : bool(b.enabled, '有効');
      const nextScopes = b.scopes === undefined ? (Array.isArray(cur.scopes) ? cur.scopes : []) : validateScopes(b.scopes);
      const nextTokenEncrypted = b.accessToken === undefined
        ? cur.token_encrypted
        : (b.accessToken === null || b.accessToken === '' ? null : encryptToken(text(b.accessToken, 'アクセストークン', 4096, true)));
      if (nextEnabled && !nextTokenEncrypted) {
        throw new HttpError(409, '同期を有効にするにはアクセストークンの登録が必要です。', 'SYNC_NOT_ENABLED');
      }
      const updated = (await q(
        `update rock.external_sync_connection
            set account_email = $2, enabled = $3, scopes = $4::text[], token_encrypted = $5, updated_at = now()
          where id = $1 and tenant_id = $6 and user_id = $7
          returning ${CONN_COLS}`,
        [id, nextEmail, nextEnabled, nextScopes, nextTokenEncrypted, ctx.tenantId, ctx.userId],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'sync.connection.update', objectType: 'external_sync_connection', objectId: id, detail: { enabled: nextEnabled, hasToken: Boolean(updated.has_token) } });
      return connectionDto(updated);
    });
    return c.json(saved);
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
      'select id, provider, enabled, scopes, token_encrypted, sync_cursor from rock.external_sync_connection where id = $1 and tenant_id = $2 and user_id = $3',
      [id, ctx.tenantId, ctx.userId],
    )).rows[0]);
    if (!conn) throw new HttpError(404, CONN_NOT_FOUND);
    if (!conn.enabled || !conn.token_encrypted) {
      throw new HttpError(409, '同期接続が有効になっていないか、トークンが未登録です。', 'SYNC_NOT_ENABLED');
    }
    const accessToken = decryptToken(String(conn.token_encrypted));
    const provider = conn.provider as SyncProviderKind;
    const syncGate = await evaluateExternalSyncGate(db, ctx.tenantId, {
      isTestAdapter: Boolean(testAdapterOverride?.[provider]),
    });
    if (!syncGate.allowed) {
      throw new HttpError(403, syncGate.message ?? '外部メール/予定同期は現在無効です。', syncGate.reason === 'emergency_stopped' ? 'EMERGENCY_STOPPED' : 'EXTERNAL_SYNC_DISABLED');
    }
    const res = await getAdapter(provider).fetchDelta({
      accessToken,
      cursor: conn.sync_cursor ? String(conn.sync_cursor) : null,
      scopes: Array.isArray(conn.scopes) ? conn.scopes.map(String) : [],
    });

    const summary = await db.write(async (q) => {
      let inserted = 0;
      let updated = 0;
      let deleted = 0;
      for (const item of res.items) {
        if (!item.externalId || (item.kind !== 'email' && item.kind !== 'calendar')) continue;
        const extId = String(item.externalId).slice(0, 255);
        if (item.deleted) {
          // Delete only unrecorded activities; preserve CRM audit trail on recorded items.
          const del = await q(
            'delete from rock.synced_activity where tenant_id = $1 and connection_id = $2 and external_id = $3 and recorded_deal_id is null',
            [ctx.tenantId, id, extId],
          );
          if (del.rowCount) deleted += 1;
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
            ctx.tenantId,
            id,
            ctx.userId,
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
        'update rock.external_sync_connection set sync_cursor = $2, last_synced_at = now(), updated_at = now() where id = $1 and tenant_id = $3 and user_id = $4',
        [id, res.nextCursor, ctx.tenantId, ctx.userId],
      );
      await recordAudit(q, ctx, { action: 'sync.run', objectType: 'external_sync_connection', objectId: id, detail: { provider, fetched: res.items.length, inserted, updated, deleted } });
      return { fetched: res.items.length, inserted, updated, deleted, nextCursor: res.nextCursor };
    });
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
        'select id, provider, account_email, enabled, token_encrypted from rock.external_sync_connection where id = $1 and tenant_id = $2 and user_id = $3',
        [connectionId, ctx.tenantId, ctx.userId],
      )).rows[0];
    });
    if (!conn) throw new HttpError(404, CONN_NOT_FOUND);
    if (!conn.enabled || !conn.token_encrypted) {
      throw new HttpError(409, '同期接続が有効になっていないか、トークンが未登録です。', 'SYNC_NOT_ENABLED');
    }

    const accessToken = decryptToken(String(conn.token_encrypted));
    const provider = conn.provider as SyncProviderKind;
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
    const sent = await getAdapter(provider).sendEmail({
      to,
      subject,
      body,
      accessToken,
      fromEmail: String(conn.account_email),
    });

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
        await recordAudit(q, ctx, { action: 'sync.email.send', objectType: 'external_sync_connection', objectId: connectionId, detail: { provider, dealId, hasMessageId: Boolean(sent.messageId) } });
      });
      recorded = true;
    } catch {
      // Do not return 500 after external SMTP/API send already succeeded (prevents blind duplicate resend).
      recorded = false;
    }
    return c.json({ ok: true, provider, messageId: sent.messageId, recorded });
  });
}
