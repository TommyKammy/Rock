// ADR-0008 Stage 1: host-local CLI to initialize the singleton AI worker trial control row.
// Requires owner DB credentials (rock_app intentionally has no INSERT on rock.ai_worker_control).
// Refuses default DB, G2-local DB, DBs with any existing proposal row (cross-tenant), or existing control rows.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '@rock/db';
import { recordAudit } from './audit.ts';
import { isUuid } from './validation.ts';

const FORBIDDEN_DBS = new Set(['rock_mvp_test_g2_20261225']);
const DEFAULT_MAX_EXPIRES_AT = '2027-03-31T23:59:59+09:00';
const HARD_CAP_MS = Date.parse('2027-04-01T00:00:00+09:00');
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export type InitCliResult = {
  db: string;
  tenantId: string;
  stage: '1';
  expiresAt: string;
  initializedAt: string;
};

function parseArgs(args: string[]): { tenantId: string; expiresAt: string; actorId: string | null } {
  let tenantId = '';
  let expiresAt = DEFAULT_MAX_EXPIRES_AT;
  let actorId: string | null = null;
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
    else if (key === '--expires-at') expiresAt = read();
    else if (key === '--actor-id') actorId = read();
    else throw new Error(`不明な引数です: ${a}（--tenant-id [--expires-at] [--actor-id] を指定してください）`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントの UUID を指定してください。');
  if (actorId !== null && !isUuid(actorId)) throw new Error('--actor-id は UUID 形式で指定してください。');
  if (!ISO_TS_RE.test(expiresAt) || !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error('--expires-at はタイムゾーン付き ISO-8601 形式で指定してください。');
  }
  if (Date.parse(expiresAt) > HARD_CAP_MS) {
    throw new Error('--expires-at は 2027-04-01T00:00:00+09:00 を超えられません。');
  }
  return { tenantId, expiresAt: new Date(Date.parse(expiresAt)).toISOString(), actorId };
}

export async function runAiWorkerInitCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<InitCliResult> {
  const { tenantId, expiresAt, actorId } = parseArgs(args);
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください（既定値へは接続しません）。');
  if (!/^rock_mvp_test_[a-z0-9_]+$/.test(dbName)) {
    throw new Error(`対象 DB 名 ${dbName} は rock_mvp_test_<slug> 形式である必要があります。`);
  }
  if (FORBIDDEN_DBS.has(dbName)) {
    throw new Error(`対象 DB ${dbName}（G2-local 等）では AI 担当者試行を開始できません。`);
  }

  // Owner connection intentionally bypasses RLS so cross-tenant existing proposals/controls cannot be hidden.
  const db = openDb(dbName);
  try {
    return await db.write(async (q) => {
      const tenant = (await q('select id from rock.tenant where id = $1', [tenantId])).rows[0];
      if (!tenant) throw new Error('指定されたテナントが存在しません。');

      if (actorId) {
        const actor = (await q(
          `select u.id from rock.app_user u join rock.sales_role r on r.id = u.role_id
            where u.tenant_id = $1 and u.id = $2 and r.is_admin and u.active`,
          [tenantId, actorId],
        )).rows[0];
        if (!actor) throw new Error('--actor-id はこのテナントの有効な管理者である必要があります。');
      }

      const proposalCount = Number((await q('select count(*)::int as n from rock.ai_change_proposal')).rows[0]?.n ?? 0);
      if (proposalCount > 0) {
        throw new Error('すでに提案の記録がある DB では AI 担当者試行を開始できません。');
      }
      const existingCtl = (await q('select tenant_id from rock.ai_worker_control')).rows[0];
      if (existingCtl) {
        throw new Error('すでに ai_worker_control 行が存在する DB では再開始できません。');
      }
      const nowMs = Date.parse(String((await q('select clock_timestamp()::timestamptz::text as t')).rows[0].t));
      if (Date.parse(expiresAt) <= nowMs) {
        throw new Error('--expires-at は現在時刻より後を指定してください。');
      }

      await q('insert into rock.ai_environment_control (id) values (1) on conflict (id) do nothing');
      await q(
        `insert into rock.ai_worker_control (singleton, tenant_id, stage, expires_at, stopped, stop_kind)
         values (true, $1, '1', $2::timestamptz, false, null)`,
        [tenantId, expiresAt],
      );
      await recordAudit(q, { tenantId, userId: actorId }, {
        actorLabel: actorId ? '' : 'ai_worker_init_cli',
        action: 'ai_worker.trial_init',
        objectType: 'ai_worker_control',
        objectId: tenantId,
        outcome: 'success',
        detail: { stage: '1', expiresAt, db: dbName },
      });
      return {
        db: dbName,
        tenantId,
        stage: '1' as const,
        expiresAt,
        initializedAt: new Date(nowMs).toISOString(),
      };
    });
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    console.log(JSON.stringify(await runAiWorkerInitCli()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
