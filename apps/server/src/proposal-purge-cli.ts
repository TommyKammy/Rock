// ADR-0007 F6/D18: host-local daily purge command. It needs no HTTP/admin session and is not mounted on the server.
// Run from the host (for example from cron) with an explicit tenant and an existing admin actor of that tenant.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDb, runWithTenant } from '@rock/db';
import type { Ctx } from './access.ts';
import { purgeProposals } from './modules/proposals.ts';
import { isUuid } from './validation.ts';

export type PurgeCliResult = { tenantId: string; actorId: string; db: string; executedAt: string; expired: number; purged: number };

function parseArgs(args: string[]): { tenantId: string; actorId: string } {
  let tenantId = ''; let actorId = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') continue; // pnpm run passes the argument separator through
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    const read = (): string => {
      if (eq >= 0) return a.slice(eq + 1);
      const next = args[++i];
      if (!next) throw new Error(`${key} の値を指定してください。`);
      return next;
    };
    if (key === '--tenant-id') tenantId = read();
    else if (key === '--actor-id') actorId = read();
    else throw new Error(`不明な引数です: ${a}（--tenant-id と --actor-id を指定してください）`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントのUUIDを指定してください。');
  if (!isUuid(actorId)) throw new Error('--actor-id にテナントの管理者ユーザーIDを指定してください。');
  return { tenantId, actorId };
}

/** Runs one tenant's idempotent purge using the least-privilege app role and an explicit admin audit actor. */
export async function runProposalPurgeCli(args = process.argv.slice(2), env: Record<string, string | undefined> = process.env): Promise<PurgeCliResult> {
  const { tenantId, actorId } = parseArgs(args);
  // N4: never silently fall back to the default database; operators must name the target DB explicitly.
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください（既定値へは接続しません）。');
  const db = openAppDb(dbName);
  try {
    return await runWithTenant(tenantId, async () => {
      const actor = (await db.read((q) => q(
        `select u.id from rock.app_user u join rock.sales_role r on r.id = u.role_id
          where u.tenant_id = $1 and u.id = $2 and r.is_admin and u.active`,
        [tenantId, actorId],
      ))).rows[0];
      if (!actor) throw new Error('指定した操作者はこのテナントの有効な管理者ではありません。');
      const result = await purgeProposals(db, { tenantId, userId: actorId } as Ctx);
      return { tenantId, actorId, db: dbName, executedAt: new Date().toISOString(), ...result };
    });
  } finally { await db.close(); }
}

async function main(): Promise<void> {
  try {
    const result = await runProposalPurgeCli();
    console.log(JSON.stringify(result));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
