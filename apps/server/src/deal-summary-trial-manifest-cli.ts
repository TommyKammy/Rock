// Host-local owner-role CLI to verify and load a PO-approved synthetic dataset manifest JSON
// into rock.deal_summary_manifest under the exclusive manifest advisory lock.
// Only records explicitly listed in the approved manifest file (and matching live DB hashes) are loaded.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '@rock/db';
import { recordAudit } from './audit.ts';
import { assertTrialTargetDbName } from './modules/ai-workers.ts';
import {
  hashActivityContent,
  hashDealFields,
  hashDocumentContent,
  upsertDealSummaryManifestInTx,
  type ManifestUpsertEntry,
} from './modules/deal-summary.ts';
import { extractDocumentText } from './modules/retrieval.ts';
import { isUuid } from './validation.ts';

const ALLOWED_ACTIVITY_KINDS = new Set(['note', 'call', 'meeting', 'email']);
const SHA256_RE = /^[0-9a-f]{64}$/;

export type ApprovedManifestDocument = {
  id: string;
  expectedVersion: number;
  expectedEventTs: string;
  contentSha256: string;
};

export type ApprovedManifestEvent = {
  id: string;
  expectedEventKind: 'note' | 'call' | 'meeting' | 'email';
  expectedEventTs: string;
  contentSha256: string;
};

export type ApprovedManifestDeal = {
  dealId: string;
  expectedVersion: number;
  contentSha256: string;
  documents?: ApprovedManifestDocument[];
  events?: ApprovedManifestEvent[];
};

export type ApprovedManifestFile = {
  datasetVersion: string;
  deals: ApprovedManifestDeal[];
};

export type DealSummaryManifestCliResult = {
  db: string;
  tenantId: string;
  trialId: string;
  datasetVersion: string;
  dealCount: number;
  entryCount: number;
};

function parseApprovedManifest(filePath: string, expectedVersion: string): ApprovedManifestFile {
  const raw = readFileSync(filePath, 'utf8');
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('--manifest-file の JSON 形式が正しくありません。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--manifest-file は JSON オブジェクトである必要があります。');
  }
  if (parsed.datasetVersion !== expectedVersion) {
    throw new Error(`--manifest-file の datasetVersion (${String(parsed.datasetVersion)}) が --dataset-version (${expectedVersion}) と一致しません。`);
  }
  if (!Array.isArray(parsed.deals) || parsed.deals.length === 0 || parsed.deals.length > 100) {
    throw new Error('--manifest-file の deals は 1〜100 件の配列である必要があります。');
  }
  for (const d of parsed.deals) {
    if (!d || !isUuid(d.dealId) || !Number.isInteger(d.expectedVersion) || d.expectedVersion < 1 || !SHA256_RE.test(String(d.contentSha256))) {
      throw new Error(`承認済みマニフェストの商談項目が不正です: ${String(d?.dealId)}`);
    }
    for (const doc of d.documents ?? []) {
      if (!doc || !isUuid(doc.id) || !Number.isInteger(doc.expectedVersion) || doc.expectedVersion < 1 || !Number.isFinite(Date.parse(String(doc.expectedEventTs))) || !SHA256_RE.test(String(doc.contentSha256))) {
        throw new Error(`承認済みマニフェストの議事録項目が不正です: ${String(doc?.id)}`);
      }
    }
    for (const evt of d.events ?? []) {
      if (!evt || !/^[0-9]+$/.test(String(evt.id)) || !ALLOWED_ACTIVITY_KINDS.has(String(evt.expectedEventKind)) || !Number.isFinite(Date.parse(String(evt.expectedEventTs))) || !SHA256_RE.test(String(evt.contentSha256))) {
        throw new Error(`承認済みマニフェストの活動項目が不正です: ${String(evt?.id)}`);
      }
    }
  }
  return parsed as ApprovedManifestFile;
}

function parseArgs(args: string[]) {
  let tenantId = '';
  let trialId = '';
  let datasetVersion = '';
  let actorId: string | null = null;
  let manifestFile = '';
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
    else if (key === '--dataset-version') datasetVersion = read().trim();
    else if (key === '--actor-id') actorId = read().trim();
    else if (key === '--manifest-file') manifestFile = read().trim();
    else throw new Error(`不明な引数です: ${a}`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントの UUID を指定してください。');
  tenantId = tenantId.trim().toLowerCase();
  if (!trialId || trialId.length > 100) throw new Error('--trial-id を 1〜100 文字で指定してください。');
  if (!datasetVersion || datasetVersion.length > 64) throw new Error('--dataset-version を 1〜64 文字で指定してください。');
  if (actorId !== null && !isUuid(actorId)) throw new Error('--actor-id は有効な UUID を指定してください。');
  if (!manifestFile) throw new Error('--manifest-file（PO 承認済みデータセット定義 JSON）の指定が必須です。');
  return { tenantId, trialId, datasetVersion, actorId, manifestFile };
}

export async function runDealSummaryTrialManifestCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<DealSummaryManifestCliResult> {
  const parsed = parseArgs(args);
  const manifest = parseApprovedManifest(parsed.manifestFile, parsed.datasetVersion);
  const dbName = assertTrialTargetDbName(env);
  const db = openDb(dbName);
  try {
    return await db.write(async (q) => {
      const dbRow = (await q('select current_database() as db_name')).rows[0] as { db_name?: string };
      const connectedDb = String(dbRow?.db_name ?? '');
      const ctl = (await q(
        'select trial_id, dataset_version, target_db_name from rock.deal_summary_trial_control where singleton = true and tenant_id = $1 for share',
        [parsed.tenantId],
      )).rows[0] as { trial_id: string; dataset_version: string; target_db_name: string } | undefined;
      if (!ctl || ctl.trial_id !== parsed.trialId || ctl.dataset_version !== parsed.datasetVersion) {
        throw new Error('指定された試行 ID またはデータセット版が制御行と一致しません。');
      }
      if (connectedDb !== dbName || ctl.target_db_name !== connectedDb) {
        throw new Error(`対象 DB 名が一致しません（制御行: ${ctl.target_db_name} / 実接続: ${connectedDb} / ROCK_DB: ${dbName}）。`);
      }

      const entries: ManifestUpsertEntry[] = [];
      for (const spec of manifest.deals) {
        const dealId = spec.dealId.toLowerCase();
        const dealRow = (await q(
          `select id, version, stage, close_date::text as close_date, next_step, next_step_due_date::text as next_step_due_date
             from rock.deal where tenant_id = $1 and id = $2 and archived_at is null`,
          [parsed.tenantId, dealId],
        )).rows[0];
        if (!dealRow) throw new Error(`承認済み商談が見つかりません: ${dealId}`);
        const dealHash = hashDealFields(dealRow);
        if (Number(dealRow.version) !== spec.expectedVersion || dealHash !== spec.contentSha256) {
          throw new Error(`商談内容または版が承認済みマニフェストと一致しません: ${dealId}`);
        }
        entries.push({
          entityType: 'deal',
          dealId,
          entityId: dealId,
          expectedVersion: Number(dealRow.version),
          contentSha256: dealHash,
        });

        for (const docSpec of spec.documents ?? []) {
          const docId = docSpec.id.toLowerCase();
          const d = (await q(
            `select id, version, title, doc, created_at, updated_at
               from rock.note_document where tenant_id = $1 and deal_id = $2 and id = $3 and archived_at is null`,
            [parsed.tenantId, dealId, docId],
          )).rows[0];
          if (!d) throw new Error(`承認済み議事録が見つかりません: ${docId}`);
          const eventTsIso = new Date(d.created_at).toISOString();
          const updatedAtIso = new Date(d.updated_at).toISOString();
          const docHash = hashDocumentContent({
            dealId,
            version: Number(d.version),
            title: String(d.title ?? ''),
            plainText: extractDocumentText(d.doc),
            eventTsIso,
            updatedAtIso,
          });
          if (
            Number(d.version) !== docSpec.expectedVersion
            || Date.parse(eventTsIso) !== Date.parse(docSpec.expectedEventTs)
            || docHash !== docSpec.contentSha256
          ) {
            throw new Error(`議事録内容・版・日時が承認済みマニフェストと一致しません: ${docId}`);
          }
          entries.push({
            entityType: 'note_document',
            dealId,
            entityId: docId,
            expectedVersion: Number(d.version),
            expectedEventTs: eventTsIso,
            contentSha256: docHash,
          });
        }

        for (const evtSpec of spec.events ?? []) {
          const evtId = String(evtSpec.id);
          const e = (await q(
            `select id, kind, body, created_at
               from rock.deal_event where tenant_id = $1 and deal_id = $2 and id = $3::bigint`,
            [parsed.tenantId, dealId, evtId],
          )).rows[0];
          if (!e) throw new Error(`承認済み活動が見つかりません: ${evtId}`);
          if (!ALLOWED_ACTIVITY_KINDS.has(String(e.kind)) || String(e.kind) !== evtSpec.expectedEventKind) {
            throw new Error(`活動の種別が承認済みマニフェストと一致しないか対象外です: ${evtId}`);
          }
          const createdAtIso = new Date(e.created_at).toISOString();
          const evtHash = hashActivityContent({
            dealId,
            kind: String(e.kind),
            createdAtIso,
            body: String(e.body ?? ''),
          });
          if (Date.parse(createdAtIso) !== Date.parse(evtSpec.expectedEventTs) || evtHash !== evtSpec.contentSha256) {
            throw new Error(`活動内容・日時が承認済みマニフェストと一致しません: ${evtId}`);
          }
          entries.push({
            entityType: 'deal_event',
            dealId,
            entityId: evtId,
            expectedEventKind: String(e.kind),
            expectedEventTs: createdAtIso,
            contentSha256: evtHash,
          });
        }
      }

      await upsertDealSummaryManifestInTx(q, {
        tenantId: parsed.tenantId,
        trialId: parsed.trialId,
        datasetVersion: parsed.datasetVersion,
        entries,
      });
      await recordAudit(q, { tenantId: parsed.tenantId, userId: parsed.actorId }, {
        actorLabel: parsed.actorId ? '' : 'deal_summary_trial_manifest_cli',
        action: 'deal_summary_trial.manifest_loaded',
        objectType: 'deal_summary_manifest',
        objectId: parsed.tenantId,
        outcome: 'success',
        detail: {
          trialId: parsed.trialId,
          datasetVersion: parsed.datasetVersion,
          dealCount: manifest.deals.length,
          entryCount: entries.length,
        },
      });
      return {
        db: dbName,
        tenantId: parsed.tenantId,
        trialId: parsed.trialId,
        datasetVersion: parsed.datasetVersion,
        dealCount: manifest.deals.length,
        entryCount: entries.length,
      };
    });
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    console.log(JSON.stringify(await runDealSummaryTrialManifestCli()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
