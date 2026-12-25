// ADR-0007 WP6: host-local read-only reconciliation of applied proposals against the apply ledger, business rows, events, tasks and success audit.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb, runWithTenant } from '@rock/db';
import { isUuid } from './validation.ts';

export type ReconcileDiscrepancy = { proposalId: string; code: string };
export type ReconcileResult = { db: string; executedAt: string; tenantId: string; appliedChecked: number; ok: boolean; discrepancies: ReconcileDiscrepancy[] };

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

export async function runProposalReconcileCli(args = process.argv.slice(2), env: Record<string, string | undefined> = process.env): Promise<ReconcileResult> {
  const tenantId = parseTenant(args);
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください（既定値へは接続しません）。');
  const db = openAppDb(dbName);
  try {
    return await runWithTenant(tenantId, async () => {
      const dbx = db; const discrepancies: ReconcileDiscrepancy[] = []; let appliedChecked = 0;
      const add = (proposalId: string, code: string) => { discrepancies.push({ proposalId, code }); };
      const applied = (await dbx.read((q) => q("select * from rock.ai_change_proposal where tenant_id=$1 and status='applied' order by applied_at asc, id asc", [tenantId]))).rows;
      const applies = (await dbx.read((q) => q('select * from rock.ai_proposal_apply where tenant_id=$1', [tenantId]))).rows;
      const applyByProposal = new Map(applies.map((a: any) => [String(a.proposal_id), a]));
      for (const a of applies) {
        const p = (await dbx.read((q) => q('select id, status from rock.ai_change_proposal where tenant_id=$1 and id=$2', [tenantId, a.proposal_id]))).rows[0];
        if (!p || p.status !== 'applied') add(String(a.proposal_id), 'APPLY_RECORD_FOR_NON_APPLIED');
      }
      for (const p of applied) {
        appliedChecked += 1; const id = String(p.id); const a = applyByProposal.get(id);
        if (!a) { add(id, 'APPLY_RECORD_MISSING'); continue; }
        if (String(p.applied_by ?? '') !== String(a.applied_by) || !p.applied_at || !a.applied_at || new Date(p.applied_at).getTime() !== new Date(a.applied_at).getTime()) add(id, 'APPLIED_ACTOR_OR_TIME_MISMATCH');
        const result = a.result && typeof a.result === 'object' ? a.result : {};
        if (result.resultVersion !== (a.result_version === null || a.result_version === undefined ? null : Number(a.result_version)) || (result.resultRef ?? null) !== (a.result_ref ?? null)) add(id, 'RESULT_RECORD_MISMATCH');
        const audit = (await dbx.read((q) => q("select 1 from rock.audit_event where tenant_id=$1 and action='ai_proposal.applied' and object_type='ai_proposal' and object_id=$2 and outcome='success' limit 1", [tenantId, id]))).rows[0];
        if (!audit) add(id, 'SUCCESS_AUDIT_MISSING');
        if (p.effect_kind === 'deal.update') {
          if (!Number.isInteger(Number(a.result_version))) add(id, 'RESULT_VERSION_MISSING');
          // Compare inside PostgreSQL: pg converts timestamptz to JS Date (millisecond precision), which would lose microseconds and falsely report a missing event.
          const ev = (await dbx.read((q) => q("select 1 from rock.deal_event e where e.tenant_id=$1 and e.deal_id=$2 and e.actor_id=(select applied_by from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$3) and e.created_at=(select applied_at from rock.ai_proposal_apply where tenant_id=$1 and proposal_id=$3) and e.kind='next_step' limit 1", [tenantId, p.target_id, id]))).rows[0];
          if (!ev) add(id, 'DEAL_EVENT_MISSING');
        } else if (p.effect_kind === 'task.create') {
          const task = a.result_ref ? (await dbx.read((q) => q('select id, tenant_id, deal_id, created_by, title, archived_at from rock.task where tenant_id=$1 and id=$2', [tenantId, a.result_ref]))).rows[0] : null;
          if (!task || String(task.deal_id) !== String(p.target_id) || String(task.created_by) !== String(a.applied_by)) add(id, 'RESULT_TASK_MISMATCH');
          else if (p.proposed_values && typeof p.proposed_values === 'object' && String(task.title) !== String(p.proposed_values.title ?? '')) add(id, 'TASK_TITLE_DIFFERS_FROM_APPLIED_VALUE');
        } else add(id, 'UNKNOWN_EFFECT_KIND');
      }
      return { db: dbName, executedAt: new Date().toISOString(), tenantId, appliedChecked, ok: discrepancies.length === 0, discrepancies };
    });
  } finally { await db.close(); }
}

async function main(): Promise<void> {
  try { const result = await runProposalReconcileCli(); console.log(JSON.stringify(result)); if (!result.ok) process.exitCode = 2; }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
}
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
