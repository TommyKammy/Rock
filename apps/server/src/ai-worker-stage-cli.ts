// ADR-0008 Stage 2: host-local CLI to advance the singleton trial control stage by exactly one step forward.
// Requires owner DB credentials (rock_app intentionally cannot UPDATE rock.ai_worker_control.stage).
// Strictly monotonic: 1 -> 2 -> 3 -> awaiting_report. Refuses expired or ended trials.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '@rock/db';
import { recordAudit } from './audit.ts';
import { assertTrialTargetDbName } from './modules/ai-workers.ts';
import { isUuid } from './validation.ts';

const STAGE_ORDER = ['1', '2', '3', 'awaiting_report'] as const;
type TrialStage = (typeof STAGE_ORDER)[number];
type AdvanceTarget = '2' | '3' | 'awaiting_report';

export type AdvanceStageCliResult = {
  db: string;
  tenantId: string;
  fromStage: TrialStage;
  toStage: AdvanceTarget;
  actorId: string;
  reason: string;
  advancedAt: string;
};

function parseArgs(args: string[]): {
  tenantId: string;
  toStage: AdvanceTarget;
  actorId: string;
  reason: string;
} {
  let tenantId = '';
  let toStage = '';
  let actorId = '';
  let reason = '';
  for (let i = 0; i < args.length; i++) {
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
    else if (key === '--to') toStage = read();
    else if (key === '--actor-id') actorId = read();
    else if (key === '--reason') reason = read();
    else throw new Error(`不明な引数です: ${a}（--tenant-id --to <2|3|awaiting_report> --actor-id --reason を指定してください）`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントの UUID を指定してください。');
  if (toStage !== '2' && toStage !== '3' && toStage !== 'awaiting_report') {
    throw new Error('--to は 2 / 3 / awaiting_report のいずれかを指定してください（段階を戻すことはできません）。');
  }
  if (!isUuid(actorId)) throw new Error('--actor-id に有効な管理者の UUID を必須で指定してください。');
  const trimmedReason = reason.trim();
  if (!trimmedReason || trimmedReason.length > 500) throw new Error('--reason は 1〜500 文字で指定してください。');
  return { tenantId, toStage, actorId, reason: trimmedReason };
}

export async function runAiWorkerAdvanceStageCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<AdvanceStageCliResult> {
  const { tenantId, toStage, actorId, reason } = parseArgs(args);
  const dbName = assertTrialTargetDbName(env);

  const db = openDb(dbName);
  try {
    return await db.write(async (q) => {
      const ctl = (await q(
        `select tenant_id, stage, expires_at,
                to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as expires_at_us,
                ended_at
           from rock.ai_worker_control
          where singleton = true and tenant_id = $1
          for update`,
        [tenantId],
      )).rows[0] as { tenant_id: string; stage: TrialStage; expires_at: Date | string; expires_at_us: string; ended_at: Date | string | null } | undefined;
      if (!ctl) throw new Error('指定されたテナントの ai_worker_control 行が見つかりません。');

      const actor = (await q(
        `select u.id, u.name from rock.app_user u
           join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id
          where u.tenant_id = $1 and u.id = $2 and r.is_admin and u.active
          for share of u`,
        [tenantId, actorId],
      )).rows[0] as { id: string; name: string } | undefined;
      if (!actor) throw new Error('--actor-id はこのテナントの有効な管理者である必要があります。');

      if (ctl.ended_at !== null) {
        throw new Error('終了済みの試行では段階を進められません。');
      }
      const clockRow = (await q(
        `select clock_timestamp() as ts, ($1::timestamptz <= clock_timestamp()) as expired`,
        [String(ctl.expires_at_us)],
      )).rows[0] as { ts: Date | string; expired: boolean };
      const now = clockRow.ts instanceof Date ? clockRow.ts : new Date(clockRow.ts);
      if (clockRow.expired) {
        throw new Error('有効期限切れの試行では段階を進められません。');
      }

      const fromIdx = STAGE_ORDER.indexOf(ctl.stage);
      const toIdx = STAGE_ORDER.indexOf(toStage);
      if (fromIdx < 0 || toIdx !== fromIdx + 1) {
        throw new Error(`段階は 1 つずつ前にだけ進められます（現在: ${ctl.stage}、指定: ${toStage}）。`);
      }

      await q(
        `update rock.ai_worker_control
            set stage = $2,
                updated_at = clock_timestamp()
          where singleton = true and tenant_id = $1`,
        [tenantId, toStage],
      );
      const dbActorId = String(actor.id);
      await recordAudit(q, { tenantId, userId: dbActorId }, {
        actorLabel: String(actor.name),
        action: 'ai_worker.stage_advance',
        objectType: 'ai_worker_control',
        objectId: tenantId,
        outcome: 'success',
        detail: { fromStage: ctl.stage, toStage, reason, source: 'cli' },
      });

      return {
        db: dbName,
        tenantId,
        fromStage: ctl.stage,
        toStage,
        actorId: dbActorId,
        reason,
        advancedAt: now.toISOString(),
      };
    });
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    console.log(JSON.stringify(await runAiWorkerAdvanceStageCli()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
