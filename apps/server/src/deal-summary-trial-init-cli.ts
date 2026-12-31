// ADR-0009 Stage 1: host-local CLI to initialize the deal summary trial control row
// and guarantee rock.ai_environment_control (id = 1) exists (R3-P1-01).
// Requires owner DB credentials (rock_app intentionally has no INSERT on deal_summary_trial_control).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '@rock/db';
import { recordAudit } from './audit.ts';
import { assertTrialTargetDbName } from './modules/ai-workers.ts';
import { isUuid } from './validation.ts';

export type DealSummaryInitCliResult = {
  db: string;
  tenantId: string;
  trialId: string;
  datasetVersion: string;
  stage: '1';
};

function parseArgs(args: string[]) {
  let tenantId = '';
  let trialId = '';
  let approver = '';
  let datasetVersion = '';
  let evaluatorUserId: string | null = null;
  let poUserId: string | null = null;
  let actorId: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') continue;
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    const read = (): string => {
      if (eq >= 0) return a.slice(eq + 1);
      const next = args[++i];
      if (!next) throw new Error(`${key} の値を指定してください。`);
      return next;
    };
    if (key === '--tenant-id') tenantId = read();
    else if (key === '--trial-id') trialId = read().trim();
    else if (key === '--approver') approver = read().trim();
    else if (key === '--dataset-version') datasetVersion = read().trim();
    else if (key === '--evaluator-user-id') evaluatorUserId = read();
    else if (key === '--po-user-id') poUserId = read();
    else if (key === '--actor-id') actorId = read();
    else throw new Error(`不明な引数です: ${a}`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントの UUID を指定してください。');
  if (!trialId || trialId.length > 80) throw new Error('--trial-id は 1〜80 文字で指定してください。');
  if (!approver || approver.length > 200) throw new Error('--approver は 1〜200 文字で指定してください。');
  if (!datasetVersion || datasetVersion.length > 80) throw new Error('--dataset-version は 1〜80 文字で指定してください。');
  if (evaluatorUserId && !isUuid(evaluatorUserId)) throw new Error('--evaluator-user-id は UUID 形式で指定してください。');
  if (poUserId && !isUuid(poUserId)) throw new Error('--po-user-id は UUID 形式で指定してください。');
  if (actorId && !isUuid(actorId)) throw new Error('--actor-id は UUID 形式で指定してください。');
  return { tenantId, trialId, approver, datasetVersion, evaluatorUserId, poUserId, actorId };
}

export async function runDealSummaryTrialInitCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<DealSummaryInitCliResult> {
  const parsed = parseArgs(args);
  const dbName = assertTrialTargetDbName(env);
  const db = openDb(dbName);
  try {
    return await db.write(async (q) => {
      const tenant = (await q('select id from rock.tenant where id = $1', [parsed.tenantId])).rows[0];
      if (!tenant) throw new Error('指定されたテナントが存在しません。');
      const existing = (await q('select trial_id from rock.deal_summary_trial_control')).rows[0];
      if (existing) throw new Error('すでに deal_summary_trial_control 行が存在する DB では再初期化できません。');
      // Ensure the environment control singleton row exists before any trial operation.
      await q('insert into rock.ai_environment_control (id) values (1) on conflict (id) do nothing');
      await q(
        `insert into rock.deal_summary_trial_control (
           singleton, trial_id, target_db_name, tenant_id, approver, stage, dataset_version, evaluator_user_id, po_user_id
         ) values (true, $1, $2, $3, $4, '1', $5, $6, $7)`,
        [parsed.trialId, dbName, parsed.tenantId, parsed.approver, parsed.datasetVersion, parsed.evaluatorUserId, parsed.poUserId],
      );
      await recordAudit(q, { tenantId: parsed.tenantId, userId: parsed.actorId }, {
        actorLabel: parsed.actorId ? '' : 'deal_summary_trial_init_cli',
        action: 'deal_summary_trial.init',
        objectType: 'deal_summary_trial_control',
        objectId: parsed.tenantId,
        outcome: 'success',
        detail: { trialId: parsed.trialId, db: dbName, datasetVersion: parsed.datasetVersion, stage: '1' },
      });
      return {
        db: dbName,
        tenantId: parsed.tenantId,
        trialId: parsed.trialId,
        datasetVersion: parsed.datasetVersion,
        stage: '1' as const,
      };
    });
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    console.log(JSON.stringify(await runDealSummaryTrialInitCli()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
