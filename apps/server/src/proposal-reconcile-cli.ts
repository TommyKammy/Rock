// ADR-0007 WP6: host-local read-only reconciliation of applied proposals against the apply ledger, business rows, events, tasks and success audit.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb, runWithTenant } from '@rock/db';
import { isUuid } from './validation.ts';

export type ReconcileDiscrepancy = { proposalId: string; code: string };
export type ReconcileResult = {
  db: string; executedAt: string; tenantId: string; appliedChecked: number; ok: boolean;
  /** Error-level findings only; these make ok=false and the CLI exit code 2. */
  discrepancies: ReconcileDiscrepancy[];
  /** Informational findings for legitimate post-apply edits (e.g. task renamed/reassigned); they do not fail reconciliation. */
  infos: ReconcileDiscrepancy[];
};

function parseTenant(args: string[]): string {
  let tenantId = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!; if (a === '--') continue; const eq = a.indexOf('='); const key = eq >= 0 ? a.slice(0, eq) : a;
    if (key === '--tenant-id') { tenantId = eq >= 0 ? a.slice(eq + 1) : (args[++i] ?? ''); if (!tenantId) throw new Error('--tenant-id の値を指定してください。'); }
    else throw new Error(`不明な引数です: ${a}（--tenant-id を指定してください）`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントのUUIDを指定してください。');
  return tenantId;
}

export type ReconcileHooks = { /** Test seam: runs after the applied-proposal snapshot is read, inside the same read transaction. */ afterAppliedRead?: () => Promise<void> | void };

export async function runProposalReconcileCli(args = process.argv.slice(2), env: Record<string, string | undefined> = process.env, hooks?: ReconcileHooks): Promise<ReconcileResult> {
  const tenantId = parseTenant(args).toLowerCase();
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください（既定値へは接続しません）。');
  const db = openAppDb(dbName);
  try {
    return await runWithTenant(tenantId, async () => {
      const dbx = db;
      // N3: every ledger/business/audit read below runs in ONE repeatable-read read-only transaction.
      // A concurrent apply therefore either appears completely in the snapshot or not at all; it cannot cause a half-applied false discrepancy.
      return await dbx.read(async (q) => {
        const discrepancies: ReconcileDiscrepancy[] = []; const infos: ReconcileDiscrepancy[] = []; let appliedChecked = 0;
        const addError = (proposalId: string, code: string) => { discrepancies.push({ proposalId, code }); };
        const addInfo = (proposalId: string, code: string) => { infos.push({ proposalId, code }); };
        const applied = (await q("select * from rock.ai_change_proposal where tenant_id=$1 and status='applied' order by applied_at asc, id asc", [tenantId])).rows;
        const applies = (await q('select * from rock.ai_proposal_apply where tenant_id=$1', [tenantId])).rows;
        const applyByProposal = new Map(applies.map((a: any) => [String(a.proposal_id), a]));
        const appliedIds = new Set(applied.map((p: any) => String(p.id)));
        await hooks?.afterAppliedRead?.();
        for (const a of applies) {
          const p = (await q('select id, status from rock.ai_change_proposal where tenant_id=$1 and id=$2', [tenantId, a.proposal_id])).rows[0];
          if (!p || p.status !== 'applied') addError(String(a.proposal_id), 'APPLY_RECORD_FOR_NON_APPLIED');
        }
        for (const p of applied) {
          appliedChecked += 1; const id = String(p.id); const a = applyByProposal.get(id);
          if (!a) { addError(id, 'APPLY_RECORD_MISSING'); continue; }
          if (String(p.applied_by ?? '') !== String(a.applied_by) || !p.applied_at || !a.applied_at || new Date(p.applied_at).getTime() !== new Date(a.applied_at).getTime()) addError(id, 'APPLIED_ACTOR_OR_TIME_MISMATCH');
          if (p.origin_kind === 'agent') {
            if (!p.ai_worker_id) addError(id, 'AGENT_WORKER_ID_MISSING');
            if (p.derived_from_id && String(p.created_by ?? '') !== String(a.applied_by)) {
              addError(id, 'REVISED_APPLIED_BY_MISMATCH');
            }
            const draftEvents = (await q(
              `select id from rock.deal_event e
                where e.tenant_id=$1 and e.deal_id=$2
                  and e.actor_id=(select applied_by from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$3)
                  and e.created_at=(select applied_at from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$3)
                  and e.kind='ai_draft'`,
              [tenantId, p.target_id, id],
            )).rows;
            if (draftEvents.length === 0) addError(id, 'AI_DRAFT_EVENT_MISSING');
            else if (draftEvents.length > 1) addError(id, 'AI_DRAFT_EVENT_DUPLICATE');
          } else if (String(p.created_by ?? '') !== String(a.applied_by)) {
            addError(id, 'APPLIED_BY_NOT_CREATOR');
          }
          const result = a.result && typeof a.result === 'object' ? a.result : {};
          if (result.resultVersion !== (a.result_version === null || a.result_version === undefined ? null : Number(a.result_version)) || (result.resultRef ?? null) !== (a.result_ref ?? null)) addError(id, 'RESULT_RECORD_MISMATCH');
          const audit = (await q("select 1 from rock.audit_event where tenant_id=$1 and action='ai_proposal.applied' and object_type='ai_proposal' and object_id=$2 and outcome='success' limit 1", [tenantId, id])).rows[0];
          if (!audit) addError(id, 'SUCCESS_AUDIT_MISSING');
          if (p.effect_kind === 'deal.update') {
            if (!Number.isInteger(Number(a.result_version))) addError(id, 'RESULT_VERSION_MISSING');
            else if (Number(a.result_version) !== Number(a.base_version) + 1) addError(id, 'RESULT_VERSION_NOT_INCREMENTED');
            // Compare inside PostgreSQL: converting timestamptz to JS Date would lose microseconds and falsely report a missing event.
            const events = (await q("select kind, new_value from rock.deal_event e where e.tenant_id=$1 and e.deal_id=$2 and e.actor_id=(select applied_by from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$3) and e.created_at=(select applied_at from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$3) and e.kind='next_step'", [tenantId, p.target_id, id])).rows;
            if (events.length === 0) addError(id, 'DEAL_EVENT_MISSING');
            else if (p.proposed_values && typeof p.proposed_values === 'object' && !Array.isArray(p.proposed_values)) {
              const proposed = p.proposed_values as Record<string, unknown>;
              const base = p.base_values && typeof p.base_values === 'object' && !Array.isArray(p.base_values) ? p.base_values as Record<string, unknown> : null;
              const values = new Set(events.map((e: any) => String(e.new_value ?? '')));
              for (const field of Array.isArray(p.field_names) ? p.field_names.map(String) : []) {
                if (field === 'next_step') {
                  const expected = String(proposed.next_step ?? '');
                  if (p.origin_kind === 'agent' && base && String(base.next_step ?? '') === expected) continue;
                  if (!values.has(expected)) addError(id, 'DEAL_EVENT_VALUE_MISMATCH');
                } else if (field === 'next_step_due_date') {
                  const expected = proposed.next_step_due_date === null || proposed.next_step_due_date === undefined ? '' : String(proposed.next_step_due_date);
                  const baseVal = !base || base.next_step_due_date === null || base.next_step_due_date === undefined ? '' : String(base.next_step_due_date);
                  if (p.origin_kind === 'agent' && base && baseVal === expected) continue;
                  if (!values.has(expected)) addError(id, 'DEAL_EVENT_VALUE_MISMATCH');
                }
              }
            }
          } else if (p.effect_kind === 'task.create') {
            const task = a.result_ref ? (await q('select id, tenant_id, deal_id, created_by, title, archived_at from rock.task where tenant_id=$1 and id=$2', [tenantId, a.result_ref])).rows[0] : null;
            if (!task) addError(id, 'RESULT_TASK_MISSING');
            else {
              if (String(task.created_by) !== String(a.applied_by)) addError(id, 'RESULT_TASK_CREATOR_MISMATCH');
              if (String(task.deal_id) !== String(p.target_id)) addInfo(id, 'TASK_REASSIGNED_AFTER_APPLY');
              if (task.archived_at) addInfo(id, 'TASK_ARCHIVED_AFTER_APPLY');
              else if (p.proposed_values && typeof p.proposed_values === 'object' && String(task.title) !== String((p.proposed_values as Record<string, unknown>).title ?? '')) addInfo(id, 'TASK_TITLE_CHANGED_AFTER_APPLY');
            }
          } else addError(id, 'UNKNOWN_EFFECT_KIND');
        }
        const successAudits = (await q("select distinct object_id from rock.audit_event where tenant_id=$1 and action='ai_proposal.applied' and object_type='ai_proposal' and outcome='success'", [tenantId])).rows;
        for (const s of successAudits) { const oid = String(s.object_id); if (!appliedIds.has(oid)) addError(oid, 'SUCCESS_AUDIT_FOR_NON_APPLIED'); }
        return { db: dbName, executedAt: new Date().toISOString(), tenantId, appliedChecked, ok: discrepancies.length === 0, discrepancies, infos };
      });
    });
  } finally { await db.close(); }
}

async function main(): Promise<void> {
  try { const result = await runProposalReconcileCli(); console.log(JSON.stringify(result)); if (!result.ok) process.exitCode = 2; }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
}
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();