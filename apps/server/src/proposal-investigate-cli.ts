// ADR-0007 D26/D34 (WP6): host-local read-only investigation CLI. Values go to stdout only.
// The viewing audit is committed in its own transaction BEFORE any proposal payload is read.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb, runWithTenant } from '@rock/db';
import { recordAudit } from './audit.ts';
import { DEAL_CONTEXT_ACTIVITY_KINDS } from './deal-context-snapshot.ts';
import { validateAgentEvidence } from './agent-drafts.ts';
import { isRealDay } from './proposal-rules.ts';
import { isUuid } from './validation.ts';

// ADR 2.10: output is limited to proposal/base values, the apply record, the two target deal fields' current values,
// related history IDs/kinds and audit IDs. Amounts, management notes, contacts, full history values and other deal columns are never selected.
export type InvestigationResult = {
  db: string; tenantId: string; requestedBy: string; approvalRef: string; targetId: string;
  expiresAt: string; viewedAt: string; viewingAuditId: number | null; auditAction: 'ai_proposal.investigation_viewed';
  proposal: Record<string, unknown>;
  applyRecord: Record<string, unknown> | null;
  currentValues: { next_step: string; next_step_due_date: string | null } | null;
  createdTaskId: string | null;
  historyEvents: { id: number; kind: string }[];
  auditEventIds: number[];
  aiWorkerId?: string | null;
  aiWorkerName?: string | null;
  generator?: Record<string, unknown> | null;
  evidenceRefs?: Array<{ ref: string; kind: string; id: string; cited: boolean; version?: number }> | null;
  evidenceVisible?: boolean | null;
};

const ISO_ZONE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const INV_RE = /^PO-INV-(\d{4})(\d{2})(\d{2})-(\d{2})$/;
const MAX_INVESTIGATION_MS = 72 * 3600 * 1000;

function parseArgs(args: string[]): { tenantId: string; requestedBy: string; approvalRef: string; targetId: string; expiresAtRaw: string; approvalDay: string } {
  let tenantId = ''; let requestedBy = ''; let approvalRef = ''; let targetId = ''; let expiresAtRaw = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!; if (a === '--') continue;
    const eq = a.indexOf('='); const key = eq >= 0 ? a.slice(0, eq) : a;
    const read = (): string => { if (eq >= 0) return a.slice(eq + 1); const next = args[++i]; if (!next) throw new Error(`${key} の値を指定してください。`); return next; };
    if (key === '--tenant-id') tenantId = read();
    else if (key === '--requested-by' || key === '--applicant-id' || key === '--actor-id') requestedBy = read();
    else if (key === '--approval-ref') approvalRef = read();
    else if (key === '--target-id') targetId = read();
    else if (key === '--expires-at') expiresAtRaw = read();
    else throw new Error(`不明な引数です: ${a}（--tenant-id, --requested-by, --approval-ref, --target-id, --expires-at を指定してください）`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントのUUIDを指定してください。');
  if (!isUuid(requestedBy)) throw new Error('--requested-by に調査申請者（閲覧者本人）のユーザーUUIDを指定してください。');
  if (!isUuid(targetId)) throw new Error('--target-id に調査対象の提案UUIDを指定してください。');
  const m = INV_RE.exec(approvalRef);
  if (!m) throw new Error('--approval-ref は PO-INV-YYYYMMDD-NN 形式で指定してください。');
  const approvalDay = m[1] + '-' + m[2] + '-' + m[3]; const seq = Number(m[4]);
  if (!isRealDay(approvalDay) || seq < 1 || seq > 99) throw new Error('--approval-ref は実在する日付と01〜99の連番で指定してください。');
  if (!ISO_ZONE_RE.test(expiresAtRaw) || !Number.isFinite(Date.parse(expiresAtRaw))) throw new Error('--expires-at はタイムゾーン付きISO-8601で指定してください。');
  // N4: normalize UUIDs at the boundary so uppercase CLI input maps to the same lowercase DB/audit identifiers.
  return { tenantId: tenantId.toLowerCase(), requestedBy: requestedBy.toLowerCase(), approvalRef, targetId: targetId.toLowerCase(), expiresAtRaw, approvalDay };
}

function jstDay(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

export async function runProposalInvestigationCli(args = process.argv.slice(2), env: Record<string, string | undefined> = process.env, now = new Date()): Promise<InvestigationResult> {
  const a = parseArgs(args);
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください（既定値へは接続しません）。');
  if (a.approvalDay > jstDay(now)) throw new Error('--approval-ref の日付は未来日にできません。');
  const nowMs = now.getTime(); const expiresMs = Date.parse(a.expiresAtRaw);
  if (!(expiresMs > nowMs)) throw new Error('--expires-at は現在より未来の時刻を指定してください。');
  if (expiresMs > nowMs + MAX_INVESTIGATION_MS) throw new Error('--expires-at は現在から最長72時間以内を指定してください。');
  const expiresAt = new Date(expiresMs).toISOString();
  const db = openAppDb(dbName);
  try {
    return await runWithTenant(a.tenantId, async () => {
      const dbx = db; // local alias so transaction callbacks close over the opened least-privilege DB
      const applicant = (await dbx.read((q) => q('select id from rock.app_user where tenant_id=$1 and id=$2 and active', [a.tenantId, a.requestedBy]))).rows[0];
      if (!applicant) throw new Error('指定した調査申請者はこのテナントの有効な利用者ではありません。');
      const target = (await dbx.read((q) => q('select id from rock.ai_change_proposal where tenant_id=$1 and id=$2', [a.tenantId, a.targetId]))).rows[0];
      if (!target) throw new Error('調査対象の提案が見つかりません。');
      // M6: pin the approval to its first viewing audit. A number is bound to one target and one expiry anchor;
      // repeating it cannot extend the 72h window or move it to another proposal.
      const prior = (await dbx.read((q) => q(
        "select object_id, occurred_at, detail->>'expiresAt' as expires_at from rock.audit_event where tenant_id=$1 and action='ai_proposal.investigation_viewed' and detail->>'approvalRef'=$2 order by id asc limit 1",
        [a.tenantId, a.approvalRef],
      ))).rows[0];
      if (prior) {
        if (String(prior.object_id) !== a.targetId) throw new Error('--approval-ref は別の提案IDの調査に使用済みです。');
        const priorExpires = Date.parse(String(prior.expires_at ?? ''));
        if (!Number.isFinite(priorExpires)) throw new Error('先行する閲覧監査の期限を確認できないため、この承認番号は使用できません。');
        if (expiresMs > priorExpires) throw new Error('--expires-at は最初の閲覧監査で指定された期限を超えられません。');
        const firstViewMs = new Date(prior.occurred_at).getTime();
        if (!Number.isFinite(firstViewMs) || expiresMs > firstViewMs + MAX_INVESTIGATION_MS) throw new Error('--expires-at は最初の閲覧から最長72時間以内に限ります。');
      }
      const viewedAt = new Date().toISOString();
      // Audit first, in its own committed transaction. If this fails, none of the payload/ledger queries below are executed.
      await dbx.write((q) => recordAudit(q, { tenantId: a.tenantId, userId: a.requestedBy }, {
        action: 'ai_proposal.investigation_viewed', objectType: 'ai_proposal', objectId: a.targetId, outcome: 'success',
        detail: { approvalRef: a.approvalRef, expiresAt },
      }));
      const viewingAudit = (await dbx.read((q) => q(
        "select id from rock.audit_event where tenant_id=$1 and action='ai_proposal.investigation_viewed' and object_id=$2 and actor_id=$3 order by id desc limit 1",
        [a.tenantId, a.targetId, a.requestedBy],
      ))).rows[0];
      const row = (await dbx.read((q) => q(
        `select id, target_id, target_type, effect_kind, status, base_version, base_values, proposed_values, field_names, origin_kind, derived_from_id, human_edited_fields, expires_at, payload_purged_at, retention_until, created_by, created_at, updated_at, decided_by, decided_at, applied_at, applied_by from rock.ai_change_proposal where tenant_id=$1 and id=$2`,
        [a.tenantId, a.targetId],
      ))).rows[0];
      if (!row) throw new Error('調査対象の提案が見つかりません。');
      const applyRecord = (await dbx.read((q) => q('select proposal_id, applied_by, applied_at, base_version, result_version, result_ref, result, idempotency_key, human_edited_fields, stale_evidence_applied from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$2', [a.tenantId, a.targetId]))).rows[0] ?? null;
      // Only the two allowed target fields are selected from the deal; never amount, management_note, contacts, lost_reason or custom columns.
      const dealValues = (await dbx.read((q) => q('select next_step, next_step_due_date from rock.deal where tenant_id=$1 and id=$2', [a.tenantId, row.target_id]))).rows[0] ?? null;
      const currentValues = dealValues ? { next_step: String(dealValues.next_step ?? ''), next_step_due_date: dealValues.next_step_due_date === null || dealValues.next_step_due_date === undefined ? null : String(dealValues.next_step_due_date) } : null;
      const createdTaskId = applyRecord?.result_ref ? String(applyRecord.result_ref) : null;
      // Related history: only IDs/kinds of next_step for rule proposals; add ai_draft for agent drafts (actor/time match the apply ledger).
      const historyKinds = row.origin_kind === 'agent' ? ['next_step', 'ai_draft'] : ['next_step'];
      const historyEvents = applyRecord ? (await dbx.read((q) => q(
        "select id, kind from rock.deal_event e where e.tenant_id=$1 and e.deal_id=$2 and e.actor_id=(select applied_by from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$3) and e.created_at=(select applied_at from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$3) and e.kind = any($4::text[]) order by e.id asc",
        [a.tenantId, row.target_id, a.targetId, historyKinds],
      ))).rows.map((e: any) => ({ id: Number(e.id), kind: String(e.kind) })) : [];
      const auditEventIds = (await dbx.read((q) => q("select id from rock.audit_event where tenant_id=$1 and object_type='ai_proposal' and object_id=$2 order by id asc", [a.tenantId, a.targetId]))).rows.map((e: any) => Number(e.id));

      let agentMeta: Partial<Pick<InvestigationResult, 'aiWorkerId' | 'aiWorkerName' | 'generator' | 'evidenceRefs' | 'evidenceVisible'>> = {};
      if (row.origin_kind === 'agent') {
        const metaRow = (await dbx.read((q) => q(
          'select ai_worker_id, generator, evidence from rock.ai_change_proposal where tenant_id=$1 and id=$2',
          [a.tenantId, a.targetId],
        ))).rows[0];
        const aiWorkerId = metaRow?.ai_worker_id ? String(metaRow.ai_worker_id) : null;
        const workerRow = aiWorkerId ? (await dbx.read((q) => q('select name from rock.ai_worker where tenant_id=$1 and id=$2::uuid', [a.tenantId, aiWorkerId]))).rows[0] : null;
        const parsedEv = validateAgentEvidence(metaRow?.evidence);
        let evidenceVisible = false;
        let evidenceRefs: Array<{ ref: string; kind: string; id: string; cited: boolean; version?: number }> = [];
        if (parsedEv.ok && !row.payload_purged_at) {
          const citedSet = new Set(parsedEv.value.citedRefs);
          const docIds = parsedEv.value.returnedRefs.filter((r) => r.ref.startsWith('note_document:')).map((r) => String(r.id));
          const actIds = parsedEv.value.returnedRefs.filter((r) => r.ref.startsWith('deal_event:')).map((r) => Number(r.id));
          const liveDocs = docIds.length > 0 ? new Set((await dbx.read((q) => q('select id from rock.note_document where tenant_id=$1 and deal_id=$2::uuid and id=any($3::uuid[]) and archived_at is null', [a.tenantId, row.target_id, docIds]))).rows.map((r: any) => String(r.id).toLowerCase())) : new Set<string>();
          const liveActs = actIds.length > 0 ? new Set((await dbx.read((q) => q('select id from rock.deal_event where tenant_id=$1 and deal_id=$2::uuid and id=any($3::bigint[]) and kind=any($4::text[])', [a.tenantId, row.target_id, actIds, [...DEAL_CONTEXT_ACTIVITY_KINDS]]))).rows.map((r: any) => Number(r.id))) : new Set<number>();
          evidenceVisible = parsedEv.value.returnedRefs.every((r) => r.ref.startsWith('note_document:') ? liveDocs.has(String(r.id).toLowerCase()) : liveActs.has(Number(r.id)));
          evidenceRefs = parsedEv.value.returnedRefs.map((r) => r.ref.startsWith('note_document:')
            ? { ref: r.ref, kind: 'note_document', id: String(r.id), cited: citedSet.has(r.ref), version: 'version' in r ? r.version : undefined }
            : { ref: r.ref, kind: 'deal_event', id: String(r.id), cited: citedSet.has(r.ref) });
        }
        agentMeta = {
          aiWorkerId,
          aiWorkerName: workerRow?.name ? String(workerRow.name) : null,
          generator: metaRow?.generator && typeof metaRow.generator === 'object' && !Array.isArray(metaRow.generator) ? metaRow.generator as Record<string, unknown> : null,
          evidenceRefs,
          evidenceVisible,
        };
      }

      return {
        db: dbName, tenantId: a.tenantId, requestedBy: a.requestedBy, approvalRef: a.approvalRef, targetId: a.targetId, expiresAt, viewedAt,
        viewingAuditId: viewingAudit ? Number(viewingAudit.id) : null, auditAction: 'ai_proposal.investigation_viewed' as const,
        proposal: row as Record<string, unknown>, applyRecord: applyRecord as Record<string, unknown> | null, currentValues, createdTaskId, historyEvents, auditEventIds,
        ...agentMeta,
      };
    });
  } finally { await db.close(); }
}

async function main(): Promise<void> {
  try { const result = await runProposalInvestigationCli(); console.log(JSON.stringify(result)); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
}
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
