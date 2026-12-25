// ADR-0007 D26/D34 (WP6): host-local read-only investigation CLI. Values go to stdout only.
// The viewing audit is committed in its own transaction BEFORE any proposal payload is read.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb, runWithTenant } from '@rock/db';
import { recordAudit } from './audit.ts';
import { isRealDay } from './proposal-rules.ts';
import { isUuid } from './validation.ts';

export type InvestigationResult = {
  db: string; tenantId: string; requestedBy: string; approvalRef: string; targetId: string;
  expiresAt: string; viewedAt: string; auditAction: 'ai_proposal.investigation_viewed'; proposal: Record<string, unknown>;
};

const ISO_ZONE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const INV_RE = /^PO-INV-(\d{4})(\d{2})(\d{2})-(\d{2})$/;

function parseArgs(args: string[]): { tenantId: string; requestedBy: string; approvalRef: string; targetId: string; expiresAtRaw: string } {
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
  const day = m[1] + '-' + m[2] + '-' + m[3]; const seq = Number(m[4]);
  if (!isRealDay(day) || seq < 1 || seq > 99) throw new Error('--approval-ref は実在する日付と01〜99の連番で指定してください。');
  if (!ISO_ZONE_RE.test(expiresAtRaw) || !Number.isFinite(Date.parse(expiresAtRaw))) throw new Error('--expires-at はタイムゾーン付きISO-8601で指定してください。');
  return { tenantId, requestedBy, approvalRef, targetId, expiresAtRaw };
}

export async function runProposalInvestigationCli(args = process.argv.slice(2), env: Record<string, string | undefined> = process.env, now = new Date()): Promise<InvestigationResult> {
  const a = parseArgs(args);
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください（既定値へは接続しません）。');
  const nowMs = now.getTime(); const expiresMs = Date.parse(a.expiresAtRaw);
  if (!(expiresMs > nowMs)) throw new Error('--expires-at は現在より未来の時刻を指定してください。');
  if (expiresMs > nowMs + 72 * 3600 * 1000) throw new Error('--expires-at は現在から最長72時間以内を指定してください。');
  const expiresAt = new Date(expiresMs).toISOString();
  const db = openAppDb(dbName);
  try {
    return await runWithTenant(a.tenantId, async () => {
      const dbx = db; // local alias so transaction callbacks close over the opened least-privilege DB
      const applicant = (await dbx.read((q) => q('select id from rock.app_user where tenant_id=$1 and id=$2 and active', [a.tenantId, a.requestedBy]))).rows[0];
      if (!applicant) throw new Error('指定した調査申請者はこのテナントの有効な利用者ではありません。');
      const target = (await dbx.read((q) => q('select id from rock.ai_change_proposal where tenant_id=$1 and id=$2', [a.tenantId, a.targetId]))).rows[0];
      if (!target) throw new Error('調査対象の提案が見つかりません。');
      const viewedAt = new Date().toISOString();
      // Audit first, in its own committed transaction. If this fails, the payload query below is never executed.
      await dbx.write((q) => recordAudit(q, { tenantId: a.tenantId, userId: a.requestedBy }, {
        action: 'ai_proposal.investigation_viewed', objectType: 'ai_proposal', objectId: a.targetId, outcome: 'success',
        detail: { approvalRef: a.approvalRef, expiresAt },
      }));
      const row = (await dbx.read((q) => q(
        `select id, target_id, target_type, effect_kind, status, decision_reason_code, base_version, base_values, proposed_values, evidence, field_names, generator, origin_kind, derived_from_id, human_edited_fields, expires_at, payload_purged_at, retention_until, created_by, created_at, updated_at, decided_by, decided_at, applied_at, applied_by from rock.ai_change_proposal where tenant_id=$1 and id=$2`,
        [a.tenantId, a.targetId],
      ))).rows[0];
      if (!row) throw new Error('調査対象の提案が見つかりません。');
      return { db: dbName, tenantId: a.tenantId, requestedBy: a.requestedBy, approvalRef: a.approvalRef, targetId: a.targetId, expiresAt, viewedAt, auditAction: 'ai_proposal.investigation_viewed' as const, proposal: row as Record<string, unknown> };
    });
  } finally { await db.close(); }
}

async function main(): Promise<void> {
  try { const result = await runProposalInvestigationCli(); console.log(JSON.stringify(result)); }
  catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; }
}
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
