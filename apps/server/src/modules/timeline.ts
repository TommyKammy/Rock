// Deal activity feed API for TimelineKit v1 (core/element 0.5.1).
//
// Routes (mounted under /api by app.ts):
//   GET  /deals/:id/timeline/context
//   GET  /deals/:id/timeline?limit=&cursor=&eventType=...
//   POST /deals/:id/timeline/comments
//   GET  /deals/:id/timeline/submissions/:submissionId
//
// Contract decisions (kept here so the provider contract and the server agree):
// - Listing order is (created_at DESC, id DESC). The cursor is an HMAC-signed,
//   opaque keyset token binding tenant, viewer, deal scope, normalized eventType
//   filter, TTL (15 minutes), viewId, accessVersion, and the exact
//   (lastEventId, lastCreatedAt with microseconds) of the last *returned* row.
//   A cursor is rejected when it is tampered with, expired, or replayed under
//   another tenant/viewer/scope/filter/ACL version.
// - Page limit defaults to 20 and is capped at 100 (TimelineKit's page maximum).
// - Only fields the caller may read via AccessKit are projected as events;
//   hidden field events (e.g. management_note for a rep) are removed in SQL
//   before ordering/limit/cursor so they never leak or consume page slots.
// - Posting creates deal_event kind 'note' as the authenticated ctx.userId,
//   touches the deal (stalled deals clear), and records audit/outbox
//   'activity.logged' in the same transaction. Submission IDs are idempotent
//   per (tenant, actor, deal): the audit row stores only a SHA-256 fingerprint
//   and receipt, never the body text.
// - Cursor signing uses ROCK_TIMELINE_CURSOR_SECRET when configured. Without it,
//   each process generates an ephemeral random secret (old cursors fail closed
//   with 410 after a restart); production should set a stable shared secret.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { HttpError, READABLE_DEAL_PREDICATE, dealForUpdate, type Ctx } from '../access.ts';
import { emitEvent, recordAudit, writeWithDeniedAudit } from '../audit.ts';
import { assertAllowed, check } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { jsonError } from '../error-response.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const IDENTIFIER = /^[^\u0000-\u001f\u007f]+$/u;

const ERR_NOT_FOUND = '商談が見つかりません。';
const ERR_READ = 'この商談の履歴を表示する権限がありません。';
const ERR_CURSOR = '続きの履歴を読み込めませんでした。最新の履歴を読み直してください。';
const ERR_QUERY = '履歴の条件が正しくありません。';
const ERR_BODY = '投稿の形式が正しくありません。';
const ERR_SCOPE = '投稿の対象が正しくありません。';
const ERR_IDEMPOTENCY = '同じ投稿 ID で異なる内容は送信できません。';

/** Page size defaults (documented in the timeline report / module header). */
export const TIMELINE_DEFAULT_LIMIT = 20;
export const TIMELINE_MAX_LIMIT = 100;
/** Cursor lifetime and comment limits (UTF-8 bytes after LF normalization). */
const CURSOR_TTL_SECONDS = 15 * 60;
const MAX_COMMENT_BYTES = 6000;
const MAX_FILTER_TYPES = 100;
const MAX_CURSOR_LENGTH = 8192;
const CAPABILITIES = Object.freeze({ commentAudiences: Object.freeze(['internal']), maxCommentBytes: MAX_COMMENT_BYTES });

type ScopeDto = { tenantId: string; subject: { type: 'deal'; id: string } };

// Field-history events are only visible when AccessKit allows reading the field.
// Mirrors usecases.ts EVENT_FIELD; hidden events are removed in SQL.
const EVENT_FIELD: Record<string, string> = {
  name: 'name', stage: 'stage', amount: 'amount', close_date: 'close_date', next_step: 'next_step',
  owner: 'owner_id', contact: 'primary_contact_id', lost_reason: 'lost_reason', management_note: 'management_note',
};

const STAGE_LABEL: Record<string, string> = {
  contact: '初回接触', discovery: 'ヒアリング', proposal: '提案', negotiation: '交渉', won: '受注', lost: '失注',
};

const CHANGE_META: Record<string, { label: string; summary: string }> = {
  stage: { label: 'ステージ', summary: 'ステージを変更しました' },
  amount: { label: '金額', summary: '金額を変更しました' },
  close_date: { label: '完了予定日', summary: '完了予定日を変更しました' },
  next_step: { label: '次の一手', summary: '次の一手を変更しました' },
  owner: { label: '担当者', summary: '担当者を変更しました' },
  name: { label: '商談名', summary: '商談名を変更しました' },
  contact: { label: '主な担当者', summary: '主な担当者を変更しました' },
  lost_reason: { label: '失注理由', summary: '失注理由を変更しました' },
  management_note: { label: '上長メモ', summary: '上長メモを変更しました' },
  custom: { label: 'カスタム項目', summary: 'カスタム項目を変更しました' },
};

const ACTIVITY_META: Record<string, { eventType: string; summary: string }> = {
  call: { eventType: 'rock.call', summary: '電話を記録しました' },
  meeting: { eventType: 'rock.meeting', summary: '面談を記録しました' },
  email: { eventType: 'rock.email', summary: 'メールを記録しました' },
  task: { eventType: 'rock.task', summary: 'タスクを完了しました' },
  quote: { eventType: 'rock.quote', summary: '見積を更新しました' },
  document: { eventType: 'rock.document', summary: '資料を更新しました' },
  ai_draft: { eventType: 'rock.ai_draft', summary: 'AI下書きを確定しました' },
};

const KIND_TO_EVENT_TYPE: Record<string, string> = {
  created: 'record.created',
  note: 'comment.created',
  ...Object.fromEntries(Object.entries(ACTIVITY_META).map(([kind, meta]) => [kind, meta.eventType])),
  ...Object.fromEntries(Object.keys(CHANGE_META).map((kind) => [kind, 'record.fieldsChanged'])),
};

const EVENT_TYPE_TO_KINDS = new Map<string, string[]>();
for (const [kind, eventType] of Object.entries(KIND_TO_EVENT_TYPE)) {
  const kinds = EVENT_TYPE_TO_KINDS.get(eventType) ?? [];
  kinds.push(kind);
  EVENT_TYPE_TO_KINDS.set(eventType, kinds);
}

type DisplayValue = { state: 'absent' } | { state: 'value'; value: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameKeys(object: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(object);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(object, key));
}

function isIdentifier(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= max && IDENTIFIER.test(value) && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Path deal ids: malformed ids are indistinguishable from invisible/missing deals. */
function requireDealId(value: string): string {
  if (!UUID.test(value)) throw new HttpError(404, ERR_NOT_FOUND);
  return value.toLowerCase();
}

function yen(value: string): string {
  const number = Number(value);
  if (!Number.isFinite(number)) return value;
  const oku = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 2 });
  const man = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 1 });
  if (Math.abs(number) >= 1e8) return oku.format(number / 1e8) + '億円';
  if (Math.abs(number) >= 1e4 || number === 0) return man.format(number / 1e4) + '万円';
  return new Intl.NumberFormat('ja-JP').format(number) + '円';
}

function displayValue(kind: string, raw: unknown): DisplayValue {
  if (raw === null || raw === undefined) return { state: 'absent' };
  const text = String(raw);
  if (text === '') return { state: 'absent' };
  if (kind === 'stage') return { state: 'value', value: STAGE_LABEL[text] ?? text };
  if (kind === 'amount') return { state: 'value', value: yen(text) };
  if (kind === 'close_date') return { state: 'value', value: text.replaceAll('-', '/') };
  if (kind === 'custom' && text.startsWith('{')) {
    // Custom field changes are stored as canonical JSON snapshots. Show a compact human-readable summary, not raw JSON braces.
    const parsed = parseCustomSnapshot(text);
    if (parsed) {
      const entries = Object.entries(parsed);
      if (!entries.length) return { state: 'absent' };
      const shown = entries.slice(0, CUSTOM_DISPLAY_MAX_ITEMS);
      const parts = shown.map(([key, value]) => `${key}: ${shortCustomValue(value)}`);
      if (entries.length > shown.length) parts.push(`他${entries.length - shown.length}件`);
      return { state: 'value', value: parts.join(' / ') };
    }
  }
  return { state: 'value', value: text };
}

// TimelineKit validates the whole page against a per-entry budget (64KiB). Custom field snapshots can be much larger,
// so the projection shows only changed keys, caps their number, and truncates each value.
const CUSTOM_DISPLAY_MAX_ITEMS = 20;
const CUSTOM_DISPLAY_VALUE_CHARS = 200;

function parseCustomSnapshot(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function shortCustomValue(value: unknown): string {
  const text = value === true ? 'はい' : value === false ? 'いいえ' : typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  const chars = Array.from(text);
  return chars.length > CUSTOM_DISPLAY_VALUE_CHARS ? chars.slice(0, CUSTOM_DISPLAY_VALUE_CHARS).join('') + '…' : text;
}

/** Returns only keys whose values changed between two custom-field snapshots (null when either is not a JSON object). */
function customDelta(oldRaw: unknown, newRaw: unknown): { before: DisplayValue; after: DisplayValue } | null {
  const beforeObj = parseCustomSnapshot(oldRaw);
  const afterObj = parseCustomSnapshot(newRaw);
  if (!beforeObj || !afterObj) return null;
  const keys = [...new Set([...Object.keys(beforeObj), ...Object.keys(afterObj)])]
    .filter((key) => !Object.is(beforeObj[key], afterObj[key]) && JSON.stringify(beforeObj[key]) !== JSON.stringify(afterObj[key]));
  if (!keys.length) return null;
  const shown = keys.slice(0, CUSTOM_DISPLAY_MAX_ITEMS);
  const more = keys.length - shown.length;
  const format = (obj: Record<string, unknown>) => {
    const parts = shown.map((key) => `${key}: ${Object.hasOwn(obj, key) ? shortCustomValue(obj[key]) : '（なし）'}`);
    if (more > 0) parts.push(`他${more}件`);
    return parts.join(' / ');
  };
  const beforeText = format(beforeObj);
  const afterText = format(afterObj);
  return {
    before: beforeText ? { state: 'value', value: beforeText } : { state: 'absent' },
    after: afterText ? { state: 'value', value: afterText } : { state: 'absent' },
  };
}

/** Projects one deal_event row into a TimelineKit v1 Entry (already authorized). */
function toEntry(row: Record<string, any>, scope: ScopeDto): Record<string, any> {
  const kind = String(row.kind);
  const id = String(row.id);
  const base: Record<string, any> = {
    schemaVersion: 1,
    id: 'evt_' + id,
    scope,
    projectionVersion: 1,
    family: 'activity',
    eventType: 'rock.other',
    recordedAt: String(row.recorded_at),
    audience: 'participants',
    actor: { kind: 'user', label: String(row.actor) },
    summary: '活動を記録しました',
    source: { name: 'rock-deal-event', eventId: id },
    contentState: 'visible',
  };
  if (kind === 'note') {
    return {
      ...base, family: 'comment', eventType: 'comment.created', audience: 'internal', summary: 'メモを追加しました',
      content: { kind: 'comment', body: { format: 'plain', text: String(row.body ?? '') } },
    };
  }
  if (kind === 'created') {
    return { ...base, eventType: 'record.created', summary: '商談を作成しました', content: { kind: 'activity' } };
  }
  const activity = ACTIVITY_META[kind];
  if (activity) {
    const text = String(row.body ?? '');
    return {
      ...base, eventType: activity.eventType, summary: activity.summary,
      content: text === '' ? { kind: 'activity' } : { kind: 'activity', body: { format: 'plain', text } },
    };
  }
  const change = CHANGE_META[kind];
  if (change) {
    let before = displayValue(kind, row.resolved_old !== undefined ? row.resolved_old : row.old_value);
    let after = displayValue(kind, row.resolved_new !== undefined ? row.resolved_new : row.new_value);
    if (kind === 'custom') {
      const delta = customDelta(row.resolved_old !== undefined ? row.resolved_old : row.old_value, row.resolved_new !== undefined ? row.resolved_new : row.new_value);
      if (delta) { before = delta.before; after = delta.after; }
    }
    const summary = kind === 'stage' && before.state === 'value' && after.state === 'value'
      ? 'ステージを「' + before.value + '」から「' + after.value + '」に変更しました'
      : change.summary;
    return {
      ...base, family: 'change', eventType: 'record.fieldsChanged', summary,
      content: { kind: 'change', changes: [{ fieldId: kind, label: change.label, before, after }] },
    };
  }
  const fallbackBody = String(row.body ?? '');
  return {
    ...base, eventType: 'rock.other', summary: '活動を記録しました',
    content: fallbackBody === '' ? { kind: 'activity' } : { kind: 'activity', body: { format: 'plain', text: fallbackBody } },
  };
}

// ---- signed keyset cursor --------------------------------------------------

type CursorPayload = {
  v: 1;
  tenantId: string;
  viewerId: string;
  subjectType: 'deal';
  dealId: string;
  eventTypes: string[];
  expiresAt: number;
  viewId: string;
  accessVersion: string;
  lastEventId: string;
  lastCreatedAt: string;
};

type CursorBinding = {
  tenantId: string;
  viewerId: string;
  dealId: string;
  eventTypes: string[];
  accessVersion: string;
};

class CursorError extends Error {}

const EPHEMERAL_CURSOR_SECRET = randomBytes(32).toString('base64url');

function cursorSecret(): string {
  return process.env.ROCK_TIMELINE_CURSOR_SECRET || EPHEMERAL_CURSOR_SECRET;
}

function signature(body: string): Buffer {
  return createHmac('sha256', cursorSecret()).update('rock-timeline-cursor.v1.' + body).digest();
}

function signCursor(payload: CursorPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return 'v1.' + body + '.' + signature(body).toString('base64url');
}

function readCursor(token: string, expected: CursorBinding): CursorPayload | null {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_CURSOR_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  const body = parts[1]!;
  const sig = parts[2]!;
  if (!/^[A-Za-z0-9_-]+$/u.test(body) || !/^[A-Za-z0-9_-]+$/u.test(sig)) return null;
  let actual: Buffer;
  try {
    actual = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  const wanted = signature(body);
  if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const expectedKeys = ['v', 'tenantId', 'viewerId', 'subjectType', 'dealId', 'eventTypes', 'expiresAt', 'viewId', 'accessVersion', 'lastEventId', 'lastCreatedAt'];
  if (!sameKeys(parsed, expectedKeys)) return null;
  const p = parsed;
  if (p.v !== 1 || p.tenantId !== expected.tenantId || p.viewerId !== expected.viewerId || p.subjectType !== 'deal' || p.dealId !== expected.dealId || p.accessVersion !== expected.accessVersion) return null;
  if (!Array.isArray(p.eventTypes) || p.eventTypes.length !== expected.eventTypes.length || !p.eventTypes.every((value, index) => value === expected.eventTypes[index])) return null;
  if (typeof p.expiresAt !== 'number' || !Number.isFinite(p.expiresAt) || p.expiresAt <= Math.floor(Date.now() / 1000)) return null;
  if (typeof p.viewId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/u.test(p.viewId)) return null;
  if (typeof p.lastEventId !== 'string' || !/^[0-9]{1,20}$/u.test(p.lastEventId)) return null;
  if (typeof p.lastCreatedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(p.lastCreatedAt)) return null;
  return p as unknown as CursorPayload;
}

function accessVersionFor(ctx: Ctx, readable: ReadonlySet<string>): string {
  const roles = [...(ctx.roles ?? ['rep'])].sort();
  const fields = [...readable].sort();
  return 'av1_' + createHash('sha256').update(JSON.stringify({ tenantId: ctx.tenantId, userId: ctx.userId, roles, fields })).digest('base64url').slice(0, 24);
}

// ---- shared authorization/read helpers ------------------------------------

type DealRow = { id: string; version: number; tenant_id: string };

/** Layer 2 (visible deal) then layer 1 (AccessKit Deal.read). Invisible/missing share 404. */
async function loadReadableDeal(q: Q, ctx: Ctx, id: string): Promise<{ deal: DealRow; readable: Set<string> }> {
  const row = (await q(
    `select d.id, d.version, d.tenant_id from rock.deal d
      where d.id = $3 and d.tenant_id = $1 and d.archived_at is null
        and ${READABLE_DEAL_PREDICATE}`,
    [ctx.tenantId, ctx.userId, id],
  )).rows[0] as DealRow | undefined;
  if (!row) throw new HttpError(404, ERR_NOT_FOUND);
  const decision = check(ctx, 'Deal', 'read', { id: row.id, version: row.version, tenant_id: row.tenant_id });
  if (!decision.allow) throw new HttpError(403, ERR_READ);
  return { deal: row, readable: new Set(decision.fields) };
}

function scopeOf(ctx: Ctx, dealId: string): ScopeDto {
  return { tenantId: ctx.tenantId, subject: { type: 'deal', id: dealId } };
}

function capabilities() {
  return { commentAudiences: [...CAPABILITIES.commentAudiences], maxCommentBytes: CAPABILITIES.maxCommentBytes };
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return TIMELINE_DEFAULT_LIMIT;
  if (!/^\d+$/u.test(raw)) throw new HttpError(422, ERR_QUERY);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > TIMELINE_MAX_LIMIT) throw new HttpError(422, ERR_QUERY);
  return value;
}

function parseEventTypes(queries: string[]): string[] {
  if (queries.length > MAX_FILTER_TYPES) throw new HttpError(422, ERR_QUERY);
  for (const value of queries) {
    if (!isIdentifier(value, 256) || value.trim() !== value) throw new HttpError(422, ERR_QUERY);
  }
  return [...new Set(queries)].sort();
}

// ---- submission idempotency (audit detail is the durable receipt) ----------

type StoredSubmission = { fingerprint: string; entryId: string; committedAt: string };
type AuditDetail = Record<string, any>;

async function findSubmission(q: Q, ctx: Ctx, dealId: string, submissionId: string): Promise<StoredSubmission | null> {
  const row = (await q(
    `select detail from rock.audit_event
      where tenant_id = $1 and action = 'activity.logged' and object_type = 'deal' and object_id = $2
        and outcome = 'success' and actor_id = $3 and detail->>'submissionId' = $4
      order by id asc limit 1`,
    [ctx.tenantId, dealId, ctx.userId, submissionId],
  )).rows[0] as { detail?: AuditDetail } | undefined;
  const detail = row?.detail;
  if (!detail || typeof detail !== 'object') return null;
  if (typeof detail.fingerprint !== 'string' || typeof detail.entryId !== 'string' || typeof detail.committedAt !== 'string') return null;
  return { fingerprint: detail.fingerprint, entryId: detail.entryId, committedAt: detail.committedAt };
}

function postFingerprint(ctx: Ctx, dealId: string, audience: string, text: string): string {
  return createHash('sha256').update(JSON.stringify({
    tenantId: ctx.tenantId, actorId: ctx.userId, dealId, audience, format: 'plain', text,
  })).digest('hex');
}

function parseSubmissionInput(raw: unknown, ctx: Ctx, dealId: string): { submissionId: string; audience: 'internal'; text: string } {
  if (!isPlainObject(raw) || !sameKeys(raw, ['scope', 'submissionId', 'audience', 'body'])) throw new HttpError(422, ERR_BODY);
  const scope = raw.scope;
  if (!isPlainObject(scope) || !sameKeys(scope, ['tenantId', 'subject'])) throw new HttpError(422, ERR_SCOPE);
  const subject = scope.subject;
  if (!isPlainObject(subject) || !sameKeys(subject, ['type', 'id'])) throw new HttpError(422, ERR_SCOPE);
  if (typeof scope.tenantId !== 'string' || scope.tenantId !== ctx.tenantId || subject.type !== 'deal' ||
      typeof subject.id !== 'string' || subject.id.toLowerCase() !== dealId) {
    throw new HttpError(422, ERR_SCOPE);
  }
  if (!isIdentifier(raw.submissionId, 256)) throw new HttpError(422, ERR_BODY);
  // Only the internal audience is offered by capabilities, and deal_event has no audience column.
  if (raw.audience !== 'internal') throw new HttpError(422, ERR_BODY);
  const body = raw.body;
  if (!isPlainObject(body) || !sameKeys(body, ['format', 'text']) || body.format !== 'plain' || typeof body.text !== 'string') {
    throw new HttpError(422, ERR_BODY);
  }
  const text = body.text.replace(/\r\n?/gu, '\n');
  return { submissionId: raw.submissionId, audience: 'internal', text };
}

// ---- Hono mount -------------------------------------------------------------

export function mountTimeline(app: Hono<AppEnv>, db: Db): void {
  app.get('/deals/:id/timeline/context', async (c) => {
    const dealId = requireDealId(c.req.param('id'));
    const ctx = c.var.ctx;
    const result = await db.read(async (q) => {
      const { deal } = await loadReadableDeal(q, ctx, dealId);
      return { scope: scopeOf(ctx, deal.id), viewerKey: ctx.userId, capabilities: capabilities() };
    });
    return c.json(result);
  });

  app.get('/deals/:id/timeline', async (c) => {
    const dealId = requireDealId(c.req.param('id'));
    const ctx = c.var.ctx;
    const limit = parseLimit(c.req.query('limit'));
    const eventTypes = parseEventTypes(c.req.queries('eventType') ?? []);
    const cursorRaw = c.req.query('cursor');
    if (cursorRaw !== undefined && (cursorRaw.length === 0 || cursorRaw.length > MAX_CURSOR_LENGTH)) {
      return jsonError(c, 410, ERR_CURSOR, 'CURSOR_INVALID');
    }
    try {
      const page = await db.read(async (q) => {
        const { deal, readable } = await loadReadableDeal(q, ctx, dealId);
        const scope = scopeOf(ctx, deal.id);
        const accessVersion = accessVersionFor(ctx, readable);
        const cursor = cursorRaw === undefined ? null : readCursor(cursorRaw, {
          tenantId: ctx.tenantId, viewerId: ctx.userId, dealId: deal.id, eventTypes, accessVersion,
        });
        if (cursorRaw !== undefined && cursor === null) throw new CursorError();

        const viewId = cursor?.viewId ?? 'tv_' + randomBytes(12).toString('base64url');
        // Field-level filter: hide events for Deal fields the caller may not read.
        const deniedKinds = Object.keys(EVENT_FIELD).filter((kind) => !readable.has(EVENT_FIELD[kind]!));

        let selectedKinds: string[] | null = null;
        if (eventTypes.length > 0) {
          const kinds = new Set<string>();
          for (const eventType of eventTypes) {
            for (const kind of EVENT_TYPE_TO_KINDS.get(eventType) ?? []) kinds.add(kind);
          }
          selectedKinds = [...kinds];
          if (selectedKinds.length === 0) {
            return { scope, viewId, accessVersion, entries: [], nextCursor: null, capabilities: capabilities() };
          }
        }

        const params: unknown[] = [ctx.tenantId, deal.id];
        let where = 'e.tenant_id = $1 and e.deal_id = $2';
        if (selectedKinds !== null) {
          params.push(selectedKinds);
          where += ` and e.kind = ANY($${params.length}::text[])`;
        }
        if (deniedKinds.length > 0) {
          params.push(deniedKinds);
          where += ` and not (e.kind = ANY($${params.length}::text[]))`;
        }
        if (cursor !== null) {
          params.push(cursor.lastCreatedAt, cursor.lastEventId);
          const ts = params.length - 1;
          const id = params.length;
          // Keyset on the exact DB timestamp (microseconds) + event id tie-breaker.
          where += ` and (e.created_at < $${ts}::timestamptz or (e.created_at = $${ts}::timestamptz and e.id < $${id}::bigint))`;
        }

        const rows = (await q(
          `select e.id, e.kind, e.body, e.old_value, e.new_value, u.name as actor,
              to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
              to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as recorded_at,
              case when e.kind = 'owner' then coalesce((select au.name from rock.app_user au where au.id::text = e.old_value and au.tenant_id = e.tenant_id), e.old_value) else e.old_value end as resolved_old,
              case when e.kind = 'owner' then coalesce((select au.name from rock.app_user au where au.id::text = e.new_value and au.tenant_id = e.tenant_id), e.new_value) else e.new_value end as resolved_new
            from rock.deal_event e
            join rock.app_user u on u.id = e.actor_id and u.tenant_id = e.tenant_id
            where ${where}
            order by e.created_at desc, e.id desc
            limit ${limit + 1}`,
          params,
        )).rows as Record<string, any>[];

        const hasMore = rows.length > limit;
        const pageRows = rows.slice(0, limit);
        const entries = pageRows.map((row) => toEntry(row, scope));
        const last = pageRows[pageRows.length - 1];
        const nextCursor = hasMore && last
          ? signCursor({
              v: 1,
              tenantId: ctx.tenantId,
              viewerId: ctx.userId,
              subjectType: 'deal',
              dealId: deal.id,
              eventTypes,
              expiresAt: Math.floor(Date.now() / 1000) + CURSOR_TTL_SECONDS,
              viewId,
              accessVersion,
              lastEventId: String(last.id),
              lastCreatedAt: String(last.cursor_at),
            })
          : null;
        return { scope, viewId, accessVersion, entries, nextCursor, capabilities: capabilities() };
      });
      return c.json(page, 200, { 'cache-control': 'no-store' });
    } catch (e) {
      if (e instanceof CursorError) return jsonError(c, 410, ERR_CURSOR, 'CURSOR_INVALID', { headers: { 'cache-control': 'no-store' } });
      throw e;
    }
  });

  app.post('/deals/:id/timeline/comments', async (c) => {
    const dealId = requireDealId(c.req.param('id'));
    const ctx = c.var.ctx;
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new HttpError(422, ERR_BODY);
    }
    const input = parseSubmissionInput(raw, ctx, dealId);
    if (input.text.trim().length === 0) {
      return c.json({ status: 'rejected', code: 'INVALID_BODY', message: '本文を入力してください。' }, 200, { 'cache-control': 'no-store' });
    }
    if (Buffer.byteLength(input.text, 'utf8') > MAX_COMMENT_BYTES) {
      return c.json({ status: 'rejected', code: 'INVALID_BODY', message: '本文が長すぎます。' }, 200, { 'cache-control': 'no-store' });
    }
    const scope = scopeOf(ctx, dealId);
    const fingerprint = postFingerprint(ctx, dealId, input.audience, input.text);
    const status = await writeWithDeniedAudit(db, ctx, { action: 'activity.logged', objectType: 'deal', objectId: dealId }, async (q) => {
      const cur = await dealForUpdate(q, ctx, dealId);
      assertAllowed(ctx, 'Deal', 'update', cur);
      // The deal row lock serializes same-deal submissions, so a replay sees the prior commit.
      const existing = await findSubmission(q, ctx, dealId, input.submissionId);
      if (existing !== null) {
        if (existing.fingerprint !== fingerprint) throw new HttpError(409, ERR_IDEMPOTENCY);
        return {
          status: 'committed' as const,
          receipt: { submissionId: input.submissionId, scope, entryId: existing.entryId, committedAt: existing.committedAt, projection: 'ready' as const },
        };
      }
      const inserted = (await q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body)
         values ($1, $2, $3, 'note', $4)
         returning id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as committed_at`,
        [ctx.tenantId, dealId, ctx.userId, input.text],
      )).rows[0] as { id: number | string; committed_at: string };
      await q('update rock.deal set touched_at = now() where id = $1', [dealId]);
      const entryId = 'evt_' + String(inserted.id);
      const committedAt = String(inserted.committed_at);
      await recordAudit(q, ctx, {
        action: 'activity.logged', objectType: 'deal', objectId: dealId,
        detail: { kind: 'note', submissionId: input.submissionId, audience: input.audience, actorId: ctx.userId, entryId, fingerprint, committedAt },
      });
      await emitEvent(q, ctx, { type: 'activity.logged', aggregateType: 'deal', aggregateId: dealId, payload: { kind: 'note', entryId, submissionId: input.submissionId } });
      return {
        status: 'committed' as const,
        receipt: { submissionId: input.submissionId, scope, entryId, committedAt, projection: 'ready' as const },
      };
    });
    return c.json(status, 200, { 'cache-control': 'no-store' });
  });

  app.get('/deals/:id/timeline/events/:eventId', async (c) => {
    const dealId = requireDealId(c.req.param('id'));
    const rawEventId = c.req.param('eventId');
    if (!/^[0-9]{1,20}$/u.test(rawEventId)) throw new HttpError(404, '活動が見つかりません。');
    const ctx = c.var.ctx;
    const entry = await db.read(async (q) => {
      const { deal, readable } = await loadReadableDeal(q, ctx, dealId);
      const deniedKinds = Object.keys(EVENT_FIELD).filter((kind) => !readable.has(EVENT_FIELD[kind]!));
      const row = (await q(
        `select e.id, e.kind, e.body, e.old_value, e.new_value, e.created_at,
                coalesce(u.name, 'システム') as actor,
                to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as recorded_at
           from rock.deal_event e
           left join rock.app_user u on u.id = e.actor_id
          where e.tenant_id = $1 and e.deal_id = $2 and e.id = $3::bigint
            and not (e.kind = any($4::text[]))`,
        [ctx.tenantId, deal.id, rawEventId, deniedKinds],
      )).rows[0] as Record<string, any> | undefined;
      if (!row) throw new HttpError(404, '活動が見つかりません。');
      return toEntry(row, scopeOf(ctx, deal.id));
    });
    return c.json({ entry }, 200, { 'cache-control': 'no-store' });
  });

  app.get('/deals/:id/timeline/submissions/:submissionId', async (c) => {
    const dealId = requireDealId(c.req.param('id'));
    const ctx = c.var.ctx;
    const submissionId = c.req.param('submissionId');
    if (!isIdentifier(submissionId, 256)) throw new HttpError(422, ERR_BODY);
    const result = await db.read(async (q) => {
      const { deal } = await loadReadableDeal(q, ctx, dealId);
      const scope = scopeOf(ctx, deal.id);
      const existing = await findSubmission(q, ctx, deal.id, submissionId);
      if (existing === null) return { status: 'unknown' as const };
      return {
        status: 'committed' as const,
        receipt: { submissionId, scope, entryId: existing.entryId, committedAt: existing.committedAt, projection: 'ready' as const },
      };
    });
    return c.json(result, 200, { 'cache-control': 'no-store' });
  });
}
