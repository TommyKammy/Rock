import { type Context, Hono } from 'hono';
import type { Db } from '@rock/db';
import { type Ctx, HttpError, VISIBLE_DEALS } from '../access.ts';
import { check } from '../authz.ts';
import { f2RetrievalEnabled } from '../features.ts';
import type { AppEnv } from '../env.ts';
import { isUuid } from '../validation.ts';

// F2: authorized retrieval of meeting minutes (note_document) and activity memo bodies.
// Read-only foundation for future search/summaries. It is NOT wired to any LLM and has no write path.
// Access requires: tenant RLS -> row visibility -> AccessKit action/field check -> purpose allow-list.
export const DEAL_CONTEXT_PURPOSE = 'deal-context-read-v1';
export const DEAL_CONTEXT_ACTIVITY_KINDS = ['note', 'call', 'meeting', 'email'] as const;
export const DEAL_CONTEXT_EXCLUDED_HISTORY_KINDS = ['management_note', 'contact', 'custom'] as const;
const MAX_DOCUMENTS = 50;
const MAX_ACTIVITIES = 100;

type Row = Record<string, any>;

/** Extracts deterministic plain text from Nobita-style JSON blocks without evaluating or trusting document content. */
export function extractDocumentText(doc: unknown): string {
  const parts: string[] = [];
  const push = (s: string) => { const t = s.trim(); if (t) parts.push(t); };
  const visit = (value: unknown, depth: number): void => {
    if (depth > 24 || value === null || value === undefined) return;
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (typeof value !== 'object') return;
    const obj = value as Record<string, unknown>;
    if (typeof obj.text === 'string') push(obj.text);
    else if (Array.isArray(obj.text)) {
      for (const item of obj.text) {
        if (typeof item === 'string') push(item);
        else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).text === 'string') push(String((item as Record<string, unknown>).text));
      }
    } else if (obj.text && typeof obj.text === 'object' && typeof (obj.text as Record<string, unknown>).text === 'string') {
      push(String((obj.text as Record<string, unknown>).text));
    }
    for (const key of ['blocks', 'children', 'content', 'items', 'rows', 'cells', 'listItems']) {
      if (key in obj) visit(obj[key], depth + 1);
    }
  };
  visit(doc, 0);
  return parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export async function readDealContext(db: Db, ctx: Ctx, id: string) {
  if (!isUuid(id)) throw new HttpError(404, '商談が見つかりません。');
  return db.read(async (q) => {
    const raw = (await q(
      `with ${VISIBLE_DEALS} select id, name, account_name, owner_id, owner_name, stage, close_date::text as close_date,
         next_step, next_step_due_date::text as next_step_due_date, version, quiet_days, is_stalled, is_overdue, is_next_step_overdue
       from v where id = $3`,
      [ctx.tenantId, ctx.userId, id],
    )).rows[0] as Row | undefined;
    if (!raw) throw new HttpError(404, '商談が見つかりません。');
    const dealDecision = check(ctx, 'Deal', 'read', { ...raw, id: String(raw.id), version: Number(raw.version), tenant_id: ctx.tenantId });
    if (!dealDecision.allow) throw new HttpError(403, 'この商談を読む権限がありません。', 'NO_GRANT');
    const dealFields = new Set(dealDecision.fields);
    const deal = projectContextDeal(raw, dealFields);

    const noteDecision = check(ctx, 'NoteDocument', 'read');
    const docFields = noteDecision.fields;
    const documentRows = noteDecision.allow ? (await q(
      `select n.id, n.title, n.version, n.doc, n.updated_at from rock.note_document n
        where n.tenant_id = $1 and n.deal_id = $3 and n.archived_at is null
          and exists (select 1 from rock.deal d where d.id = n.deal_id and d.tenant_id = n.tenant_id and d.archived_at is null
            and d.owner_id in (select user_id from rock.visible_users($1, $2)))
        order by n.updated_at desc, n.id desc limit $4`,
      [ctx.tenantId, ctx.userId, id, MAX_DOCUMENTS + 1],
    )).rows as Row[] : [];
    const documentsTruncated = documentRows.length > MAX_DOCUMENTS;
    const documents = documentRows.slice(0, MAX_DOCUMENTS);

    const activityRows = (await q(
      `select e.id, e.kind, e.body, e.created_at from rock.deal_event e
         join rock.deal d on d.id = e.deal_id and d.tenant_id = e.tenant_id
        where e.tenant_id = $1 and e.deal_id = $3 and e.kind = any($4::text[]) and d.archived_at is null
          and d.owner_id in (select user_id from rock.visible_users($1, $2))
        order by e.created_at desc, e.id desc limit $5`,
      [ctx.tenantId, ctx.userId, id, [...DEAL_CONTEXT_ACTIVITY_KINDS], MAX_ACTIVITIES + 1],
    )).rows as Row[];
    const activitiesTruncated = activityRows.length > MAX_ACTIVITIES;
    const activities = activityRows.slice(0, MAX_ACTIVITIES);

    return {
      purpose: DEAL_CONTEXT_PURPOSE,
      generated_at: new Date().toISOString(),
      deal,
      documents: documents.map((d) => projectContextDocument(d, docFields)),
      activities: activities.map((a) => ({
        ref: 'deal_event:' + String(a.id), id: String(a.id), kind: String(a.kind), body: String(a.body ?? ''), created_at: new Date(a.created_at).toISOString(),
      })),
      truncated: { documents: documentsTruncated, activities: activitiesTruncated },
      policy: {
        purpose: DEAL_CONTEXT_PURPOSE,
        allowed_activity_kinds: [...DEAL_CONTEXT_ACTIVITY_KINDS],
        excluded_history_kinds: [...DEAL_CONTEXT_EXCLUDED_HISTORY_KINDS],
        max_documents: MAX_DOCUMENTS, max_activities: MAX_ACTIVITIES,
        includes_management_note: false, includes_change_history: false, includes_contact_or_custom_history: false,
        includes_llm: false, writes: false,
      },
    };
  });
}


/** Projection helper for F2 context deals: catalog fields obey AccessKit; host-derived flags/dates obey the purpose allow-list. */
export function projectContextDeal(raw: Row, allowedFields: Iterable<string>): Record<string, unknown> {
  const allowed = new Set(allowedFields);
  const deal: Record<string, unknown> = {
    id: raw.id, version: raw.version,
    quiet_days: raw.quiet_days, is_stalled: raw.is_stalled, is_overdue: raw.is_overdue, is_next_step_overdue: raw.is_next_step_overdue,
  };
  if (allowed.has('account_id')) deal.account_name = raw.account_name;
  if (allowed.has('owner_id')) { deal.owner_id = raw.owner_id; deal.owner_name = raw.owner_name; }
  for (const field of ['name', 'stage', 'close_date'] as const) if (allowed.has(field)) deal[field] = raw[field];
  if (allowed.has('next_step')) { deal.next_step = raw.next_step; deal.next_step_due_date = raw.next_step_due_date; }
  return deal;
}

/** Projection helper for F2 note documents: title obeys AccessKit; raw body and plain text obey the purpose allow-list. */
export function projectContextDocument(raw: Row, allowedFields: Iterable<string>): Record<string, unknown> {
  const allowed = new Set(allowedFields);
  return {
    ref: 'note_document:' + String(raw.id), id: String(raw.id), version: Number(raw.version),
    ...(allowed.has('title') ? { title: String(raw.title) } : {}),
    updated_at: new Date(raw.updated_at).toISOString(), doc: raw.doc, plain_text: extractDocumentText(raw.doc),
  };
}

export function mountRetrieval(app: Hono<AppEnv>, db: Db): void {
  app.get('/retrieval/deals/:id/context', async (c: Context) => {
    if (!f2RetrievalEnabled()) throw new HttpError(404, '見つかりません。');
    const id = c.req.param('id') ?? '';
    return c.json(await readDealContext(db, c.var.ctx, id));
  });
}
