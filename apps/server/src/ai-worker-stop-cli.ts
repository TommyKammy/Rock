// ADR-0008 Stage 1: stop-only host CLI (works even when SSO/login is broken).
// Intentionally CANNOT resume or reverse an incident stop or ended trial.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb, runWithTenant } from '@rock/db';
import { recordAudit } from './audit.ts';
import { isUuid } from './validation.ts';

export type StopCliResult = {
  db: string;
  tenantId: string;
  stopKind: 'normal' | 'incident';
  stoppedAt: string;
  reason: string;
};

function parseArgs(args: string[]): {
  tenantId: string;
  stopKind: 'normal' | 'incident';
  reason: string;
  actorId: string | null;
  actorLabel: string;
} {
  let tenantId = '';
  let stopKind = 'incident';
  let reason = '';
  let actorId: string | null = null;
  let actorLabel = '';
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
    else if (key === '--stop-kind') stopKind = read();
    else if (key === '--reason') reason = read();
    else if (key === '--actor-id') actorId = read();
    else if (key === '--actor-label') actorLabel = read();
    else throw new Error(`不明な引数です: ${a}（--tenant-id --reason [--stop-kind normal|incident] [--actor-id UUID | --actor-label NAME]）`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントの UUID を指定してください。');
  if (stopKind !== 'normal' && stopKind !== 'incident') throw new Error('--stop-kind は normal または incident を指定してください。');
  if (!reason.trim() || reason.trim().length > 500) throw new Error('--reason は 1〜500 文字で指定してください。');
  if (actorId !== null && !isUuid(actorId)) throw new Error('--actor-id は UUID 形式で指定してください。');
  const label = actorLabel.trim() || (actorId ? '' : 'ai_worker_stop_cli');
  if (label.length > 80) throw new Error('--actor-label は 80 文字以内にしてください。');
  return { tenantId, stopKind, reason: reason.trim(), actorId, actorLabel: label };
}

export async function runAiWorkerStopCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<StopCliResult> {
  const { tenantId, stopKind, reason, actorId, actorLabel } = parseArgs(args);
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください（既定値へは接続しません）。');

  const db = openAppDb(dbName);
  try {
    return await runWithTenant(tenantId, () => db.write(async (q) => {
      const ctl = (await q(
        `select stopped, stop_kind, stopped_by, stopped_by_label from rock.ai_worker_control
          where singleton = true and tenant_id = $1 for update`,
        [tenantId],
      )).rows[0] as { stopped: boolean; stop_kind: string | null; stopped_by: string | null; stopped_by_label: string | null } | undefined;
      if (!ctl) throw new Error('指定されたテナントの ai_worker_control 行が見つかりません。');
      if (ctl.stopped && ctl.stop_kind === 'incident' && stopKind === 'normal') {
        throw new Error('事故停止を通常停止へ降格することはできません。');
      }
      if (actorId) {
        const user = (await q(
          'select id from rock.app_user where tenant_id = $1 and id = $2',
          [tenantId, actorId],
        )).rows[0];
        if (!user) throw new Error('--actor-id がこのテナントに存在しません。');
      }

      const keepIncidentActor = ctl.stopped && ctl.stop_kind === 'incident' && stopKind === 'incident';
      const updated = (await q(
        `update rock.ai_worker_control
            set stopped = true,
                stop_kind = $2,
                stopped_at = case when stopped = true and stop_kind = 'incident' and $2 = 'incident' then stopped_at else clock_timestamp() end,
                stopped_by = case when $6 then stopped_by else $3 end,
                stopped_by_label = case when $6 then stopped_by_label else $4 end,
                stop_reason = $5,
                updated_at = clock_timestamp()
          where singleton = true and tenant_id = $1
          returning stopped_at`,
        [tenantId, stopKind, actorId, actorLabel || null, reason, keepIncidentActor],
      )).rows[0];

      await recordAudit(q, { tenantId, userId: actorId }, {
        actorLabel: actorLabel || 'ai_worker_stop_cli',
        action: stopKind === 'incident' ? 'ai_worker.cli_incident_stop' : 'ai_worker.cli_stop',
        objectType: 'ai_worker_control',
        objectId: tenantId,
        outcome: 'success',
        detail: { stopKind, reason, source: 'cli' },
      });

      return {
        db: dbName,
        tenantId,
        stopKind,
        stoppedAt: new Date(updated.stopped_at).toISOString(),
        reason,
      };
    }));
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    console.log(JSON.stringify(await runAiWorkerStopCli()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
