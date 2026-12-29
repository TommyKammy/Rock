// ADR-0008 Stage 1: stop-only host CLI (works even when SSO/login is broken).
// Intentionally CANNOT resume or reverse an incident stop or ended trial.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb, runWithTenant } from '@rock/db';
import { recordAudit } from './audit.ts';
import { assertTrialTargetDbName } from './modules/ai-workers.ts';
import { isUuid } from './validation.ts';

export type StopCliResult = {
  db: string;
  tenantId: string;
  stopKind: 'normal' | 'incident';
  stoppedAt: string;
  stoppedBy: string;
  reason: string;
};

function parseArgs(args: string[]): {
  tenantId: string;
  stopKind: 'normal' | 'incident';
  reason: string;
  actorId: string;
  actorLabel: string;
} {
  let tenantId = '';
  let stopKind = 'incident';
  let reason = '';
  let actorId = '';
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
    else throw new Error(`不明な引数です: ${a}（--tenant-id --actor-id --reason [--stop-kind normal|incident] [--actor-label NAME] を指定してください）`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントの UUID を指定してください。');
  if (stopKind !== 'normal' && stopKind !== 'incident') throw new Error('--stop-kind は normal または incident を指定してください。');
  if (!reason.trim() || reason.trim().length > 500) throw new Error('--reason は 1〜500 文字で指定してください。');
  if (!isUuid(actorId)) throw new Error('--actor-id に操作者（有効な管理者または責任者）の UUID を必須で指定してください。');
  const label = actorLabel.trim();
  if (label.length > 80) throw new Error('--actor-label は 80 文字以内にしてください。');
  return { tenantId, stopKind, reason: reason.trim(), actorId, actorLabel: label };
}

export async function runAiWorkerStopCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<StopCliResult> {
  const { tenantId, stopKind, reason, actorId, actorLabel } = parseArgs(args);
  const dbName = assertTrialTargetDbName(env);

  const db = openAppDb(dbName);
  try {
    return await runWithTenant(tenantId, () => db.write(async (q) => {
      // Lock order: ai_worker_control FOR UPDATE -> ai_worker FOR SHARE (matches ADR-0008 §2.10).
      const ctl = (await q(
        `select stopped, stop_kind, stopped_by, stopped_by_label from rock.ai_worker_control
          where singleton = true and tenant_id = $1 for update`,
        [tenantId],
      )).rows[0] as { stopped: boolean; stop_kind: string | null; stopped_by: string | null; stopped_by_label: string | null } | undefined;
      if (!ctl) throw new Error('指定されたテナントの ai_worker_control 行が見つかりません。');
      const worker = (await q(
        `select id, sponsor_user_id, fallback_sponsor_user_id from rock.ai_worker
          where tenant_id = $1 and status = 'active' for share`,
        [tenantId],
      )).rows[0] as { id: string; sponsor_user_id: string; fallback_sponsor_user_id: string | null } | undefined;

      // Lock actor and (if active worker exists) primary sponsor rows in deterministic id order (R1-02 / R2-04).
      const lockUserIds = [...new Set([
        actorId.toLowerCase(),
        ...(worker ? [String(worker.sponsor_user_id).toLowerCase()] : []),
      ])].sort();
      const lockedUsers = (await q(
        `select u.id, u.name, u.active, r.is_admin
           from rock.app_user u
           join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id
          where u.tenant_id = $1 and u.id = any($2::uuid[])
          order by u.id asc
          for share of u`,
        [tenantId, lockUserIds],
      )).rows as { id: string; name: string; active: boolean; is_admin: boolean }[];
      const userById = new Map(lockedUsers.map((u) => [String(u.id).toLowerCase(), u]));
      const actor = userById.get(actorId.toLowerCase());
      if (!actor || actor.active !== true) {
        throw new Error('--actor-id はこのテナントの有効な利用者である必要があります。');
      }
      // Compare using DB-normalized lowercase UUID (R2-04).
      const dbActorId = String(actor.id);
      let authorized = actor.is_admin === true;
      if (!authorized && worker) {
        const primaryId = String(worker.sponsor_user_id);
        const fallbackId = worker.fallback_sponsor_user_id ? String(worker.fallback_sponsor_user_id) : null;
        if (dbActorId === primaryId) {
          authorized = true;
        } else if (fallbackId && dbActorId === fallbackId) {
          authorized = userById.get(primaryId.toLowerCase())?.active !== true;
        }
      }
      if (!authorized) {
        throw new Error('--actor-id に AI 担当者を停止する権限がありません（有効な管理者または責任者が必要です）。');
      }
      if (ctl.stopped && ctl.stop_kind === 'incident' && stopKind === 'normal') {
        throw new Error('事故停止を通常停止へ降格することはできません。');
      }

      const effectiveLabel = actorLabel || String(actor.name);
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
          returning stopped_at, stopped_by`,
        [tenantId, stopKind, dbActorId, effectiveLabel, reason, keepIncidentActor],
      )).rows[0];

      await recordAudit(q, { tenantId, userId: dbActorId }, {
        actorLabel: effectiveLabel,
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
        stoppedBy: String(updated.stopped_by),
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
