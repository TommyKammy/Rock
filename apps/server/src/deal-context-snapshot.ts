// Shared deterministic deal-context snapshot and SHA-256 fingerprint calculation.
// Reused by both the AI worker submission API and human draft review/revision/apply flows
// so both sides always evaluate the exact same material (excluding next_step and next_step_due_date).
import type { Q } from '@rock/db';
import { canonicalJson, sha256Hex } from './proposal-rules.ts';
import { DEAL_CONTEXT_ACTIVITY_KINDS, extractDocumentText } from './modules/retrieval.ts';

export { DEAL_CONTEXT_ACTIVITY_KINDS, extractDocumentText };

export const AGENT_V1_CONTEXT_MAX_DOCS = 50;
export const AGENT_V1_CONTEXT_MAX_ACTIVITIES = 100;

function isoDateOnly(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

export type ContextSnapshot = {
  deal: {
    id: string;
    name: string;
    accountId: string;
    stage: string;
    closeDate: string;
    nextStep: string;
    nextStepDueDate: string | null;
    ownerId: string;
    version: number;
    lastContactAtText: string | null;
  };
  fingerprint: string;
  returnedDocs: Array<{ ref: string; id: string; version: number }>;
  returnedActivities: Array<{ ref: string; id: number; bodySha256: string }>;
  docPayloads: Array<{ ref: string; id: string; version: number; updatedAt: string; text: string }>;
  activityPayloads: Array<{ ref: string; id: number; kind: string; createdAt: string; body: string }>;
  docsTruncated: boolean;
  activitiesTruncated: boolean;
};

/**
 * Reads the locked deal, ALL documents (including archived for fingerprint),
 * ALL 4-kind activities, and the latest owner-change event ID with DB microsecond precision.
 * Computes the deterministic SHA-256 fingerprint WITHOUT next_step or next_step_due_date.
 */
export async function computeDealContextSnapshot(q: Q, tenantId: string, dealId: string): Promise<ContextSnapshot | null> {
  const deal = (await q(
    `select d.id, d.name, d.account_id, d.stage, d.close_date::text as close_date,
            d.next_step, d.next_step_due_date::text as next_step_due_date,
            d.owner_id, d.version,
            case when d.last_contact_at is null then null
                 else to_char(d.last_contact_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
            end as last_contact_at_us
       from rock.deal d
      where d.tenant_id = $1 and d.id = $2 and d.archived_at is null`,
    [tenantId, dealId],
  )).rows[0];
  if (!deal) return null;

  const lastOwnerRow = (await q(
    `select max(id)::text as last_id
       from rock.deal_event
      where tenant_id = $1 and deal_id = $2 and kind = 'owner'`,
    [tenantId, dealId],
  )).rows[0];
  const lastOwnerEventId = lastOwnerRow?.last_id ? String(lastOwnerRow.last_id) : null;

  // Fetch ALL documents (archived included) in deterministic id order for the fingerprint.
  const allDocs = (await q(
    `select n.id, n.version, n.doc, n.archived_at,
            to_char(n.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at_us
       from rock.note_document n
      where n.tenant_id = $1 and n.deal_id = $2
      order by n.id asc`,
    [tenantId, dealId],
  )).rows as Array<Record<string, any>>;

  // Fetch ALL 4-kind activities in deterministic id order for the fingerprint.
  const allActivities = (await q(
    `select e.id::text as id_text, e.kind, e.body,
            to_char(e.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at_us
       from rock.deal_event e
      where e.tenant_id = $1 and e.deal_id = $2 and e.kind = any($3::text[])
      order by e.id asc`,
    [tenantId, dealId, [...DEAL_CONTEXT_ACTIVITY_KINDS]],
  )).rows as Array<Record<string, any>>;

  const fingerprintMaterial = {
    v: 1,
    deal: {
      name: String(deal.name ?? ''),
      accountId: String(deal.account_id),
      stage: String(deal.stage),
      closeDate: isoDateOnly(deal.close_date) ?? '',
      ownerId: String(deal.owner_id),
      lastContactAt: deal.last_contact_at_us ? String(deal.last_contact_at_us) : null,
    },
    lastOwnerEventId,
    documents: allDocs.map((d) => ({
      id: String(d.id),
      version: Number(d.version),
      archived: d.archived_at !== null && d.archived_at !== undefined,
    })),
    activities: allActivities.map((a) => ({
      id: String(a.id_text),
      bodySha256: sha256Hex(String(a.body ?? '')),
    })),
  };
  const fingerprint = sha256Hex(canonicalJson(fingerprintMaterial));

  // Unarchived docs ordered newest-first for return (capped at 50).
  const activeDocs = allDocs
    .filter((d) => d.archived_at === null || d.archived_at === undefined)
    .sort((a, b) => {
      const cmp = String(b.updated_at_us).localeCompare(String(a.updated_at_us));
      return cmp !== 0 ? cmp : String(b.id).localeCompare(String(a.id));
    });
  const docsTruncated = activeDocs.length > AGENT_V1_CONTEXT_MAX_DOCS;
  const slicedDocs = activeDocs.slice(0, AGENT_V1_CONTEXT_MAX_DOCS);

  // Activities ordered newest-first for return (capped at 100).
  const newestActivities = [...allActivities].sort((a, b) => {
    const cmp = String(b.created_at_us).localeCompare(String(a.created_at_us));
    if (cmp !== 0) return cmp;
    return BigInt(b.id_text) > BigInt(a.id_text) ? 1 : BigInt(b.id_text) < BigInt(a.id_text) ? -1 : 0;
  });
  const activitiesTruncated = newestActivities.length > AGENT_V1_CONTEXT_MAX_ACTIVITIES;
  const slicedActivities = newestActivities.slice(0, AGENT_V1_CONTEXT_MAX_ACTIVITIES);

  return {
    deal: {
      id: String(deal.id),
      name: String(deal.name ?? ''),
      accountId: String(deal.account_id),
      stage: String(deal.stage),
      closeDate: isoDateOnly(deal.close_date) ?? '',
      nextStep: String(deal.next_step ?? ''),
      nextStepDueDate: isoDateOnly(deal.next_step_due_date),
      ownerId: String(deal.owner_id),
      version: Number(deal.version),
      lastContactAtText: deal.last_contact_at_us ? String(deal.last_contact_at_us) : null,
    },
    fingerprint,
    returnedDocs: slicedDocs.map((d) => ({
      ref: `note_document:${String(d.id)}`,
      id: String(d.id),
      version: Number(d.version),
    })),
    returnedActivities: slicedActivities.map((a) => ({
      ref: `deal_event:${String(a.id_text)}`,
      id: Number(a.id_text),
      bodySha256: sha256Hex(String(a.body ?? '')),
    })),
    docPayloads: slicedDocs.map((d) => ({
      ref: `note_document:${String(d.id)}`,
      id: String(d.id),
      version: Number(d.version),
      updatedAt: String(d.updated_at_us),
      text: extractDocumentText(d.doc),
    })),
    activityPayloads: slicedActivities.map((a) => ({
      ref: `deal_event:${String(a.id_text)}`,
      id: Number(a.id_text),
      kind: String(a.kind),
      createdAt: String(a.created_at_us),
      body: String(a.body ?? ''),
    })),
    docsTruncated,
    activitiesTruncated,
  };
}
