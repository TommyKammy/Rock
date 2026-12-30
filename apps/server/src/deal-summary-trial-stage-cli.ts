// Host-local owner-role CLI to advance the deal summary trial stage
// (1 -> 2 -> 3 -> ended) with explicit admin actor verification, stage prerequisites, and audit trail.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '@rock/db';
import { recordAudit } from './audit.ts';
import { assertTrialTargetDbName } from './modules/ai-workers.ts';
import { isTrialModel } from './modules/deal-summary-pricing.ts';
import { isUuid } from './validation.ts';

const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

export type DealSummaryStageCliResult = {
  db: string;
  tenantId: string;
  trialId: string;
  fromStage: string;
  toStage: '2' | '3' | 'ended';
  startedAt: string | null;
  expiresAt: string | null;
  endedAt: string | null;
};

function parseArgs(args: string[]) {
  let tenantId = '';
  let toStage = '';
  let approver = '';
  let actorId = '';
  let selectedModel: string | null = null;
  let evaluatorUserId: string | null = null;
  let poUserId: string | null = null;
  let evalReportRef: string | null = null;
  let evalDatasetVersion: string | null = null;
  let evalModel: string | null = null;
  let evalEvaluatorId: string | null = null;
  let evalRunCount: number | null = null;
  let approvalRef: string | null = null;
  let allowedDeals: string[] = [];
  let attackRetestPassed = false;
  let expiresAt: string | null = null;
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
    else if (key === '--to-stage') toStage = read().trim();
    else if (key === '--approver') approver = read().trim();
    else if (key === '--actor-id') actorId = read();
    else if (key === '--selected-model') selectedModel = read().trim();
    else if (key === '--evaluator-user-id') evaluatorUserId = read().trim();
    else if (key === '--po-user-id') poUserId = read().trim();
    else if (key === '--eval-report-ref') evalReportRef = read().trim();
    else if (key === '--eval-dataset-version') evalDatasetVersion = read().trim();
    else if (key === '--eval-model') evalModel = read().trim();
    else if (key === '--eval-evaluator-id') evalEvaluatorId = read().trim();
    else if (key === '--eval-run-count') evalRunCount = Number(read().trim());
    else if (key === '--approval-ref') approvalRef = read().trim();
    else if (key === '--allowed-deals') allowedDeals = read().split(',').map((s) => s.trim()).filter(Boolean);
    else if (key === '--attack-retest-passed') attackRetestPassed = read().trim().toLowerCase() === 'true';
    else if (key === '--expires-at') expiresAt = read().trim();
    else throw new Error(`不明な引数です: ${a}`);
  }
  if (!isUuid(tenantId)) throw new Error('--tenant-id にテナントの UUID を指定してください。');
  tenantId = tenantId.trim().toLowerCase();
  if (toStage !== '2' && toStage !== '3' && toStage !== 'ended') {
    throw new Error('--to-stage は 2 / 3 / ended のいずれかを指定してください。');
  }
  if (!approver || approver.length > 200) throw new Error('--approver（PO承認者）を 1〜200 文字で指定してください。');
  if (!isUuid(actorId)) throw new Error('--actor-id（有効な管理者の UUID）を指定してください。');
  if (selectedModel !== null && !isTrialModel(selectedModel)) {
    throw new Error('--selected-model は gpt-6.1-terra または gpt-6-luna を指定してください。');
  }
  if (evaluatorUserId !== null && !isUuid(evaluatorUserId)) {
    throw new Error('--evaluator-user-id は有効な UUID を指定してください。');
  }
  if (poUserId !== null && !isUuid(poUserId)) {
    throw new Error('--po-user-id は有効な UUID を指定してください。');
  }
  if (evalReportRef !== null && (evalReportRef.length === 0 || evalReportRef.length > 200)) {
    throw new Error('--eval-report-ref は 1〜200 文字で指定してください。');
  }
  if (evalModel !== null && !isTrialModel(evalModel)) {
    throw new Error('--eval-model は gpt-6.1-terra または gpt-6-luna を指定してください。');
  }
  if (evalEvaluatorId !== null && !isUuid(evalEvaluatorId)) {
    throw new Error('--eval-evaluator-id は有効な UUID を指定してください。');
  }
  if (evalRunCount !== null && (!Number.isInteger(evalRunCount) || evalRunCount < 0)) {
    throw new Error('--eval-run-count は 0 以上の整数を指定してください。');
  }
  if (approvalRef !== null && (approvalRef.length === 0 || approvalRef.length > 200)) {
    throw new Error('--approval-ref は 1〜200 文字で指定してください。');
  }
  if (allowedDeals.length > 5 || allowedDeals.some((id) => !isUuid(id))) {
    throw new Error('--allowed-deals は最大 5 件の UUID をカンマ区切りで指定してください。');
  }
  if (expiresAt !== null && (!ISO_TS_RE.test(expiresAt) || !Number.isFinite(Date.parse(expiresAt)))) {
    throw new Error('--expires-at はタイムゾーン付き ISO-8601 形式で指定してください。');
  }
  return { tenantId, toStage: toStage as '2' | '3' | 'ended', approver, actorId, selectedModel, evaluatorUserId, poUserId, evalReportRef, evalDatasetVersion, evalModel, evalEvaluatorId, evalRunCount, approvalRef, allowedDeals, attackRetestPassed, expiresAt };
}

export async function runDealSummaryTrialStageCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<DealSummaryStageCliResult> {
  const parsed = parseArgs(args);
  const dbName = assertTrialTargetDbName(env);
  const db = openDb(dbName);
  try {
    return await db.write(async (q) => {
      const actor = (await q(
        `select u.id from rock.app_user u join rock.sales_role r on r.id = u.role_id
          where u.tenant_id = $1 and u.id = $2 and r.is_admin = true and u.active = true`,
        [parsed.tenantId, parsed.actorId],
      )).rows[0];
      if (!actor) throw new Error('--actor-id はこのテナントの有効な管理者である必要があります。');

      const ctl = (await q(
        `select trial_id, dataset_version, stage, stopped, evaluator_user_id, po_user_id, started_at, expires_at, ended_at
           from rock.deal_summary_trial_control
          where singleton = true and tenant_id = $1 for update`,
        [parsed.tenantId],
      )).rows[0] as {
        trial_id: string;
        dataset_version: string;
        stage: string;
        stopped: boolean;
        evaluator_user_id: string | null;
        po_user_id: string | null;
        started_at: Date | string | null;
        expires_at: Date | string | null;
        ended_at: Date | string | null;
      } | undefined;
      if (!ctl) throw new Error('試行制御行が存在しません。先に初期化 CLI を実行してください。');

      const nowRaw = (await q('select clock_timestamp() as ts')).rows[0].ts as Date | string;
      const nowDate = nowRaw instanceof Date ? nowRaw : new Date(nowRaw);
      const nowIso = nowDate.toISOString();

      let nextStartedIso = ctl.started_at ? new Date(ctl.started_at).toISOString() : null;
      let nextExpiresIso = ctl.expires_at ? new Date(ctl.expires_at).toISOString() : null;
      let nextEndedIso = ctl.ended_at ? new Date(ctl.ended_at).toISOString() : null;
      const effectiveEvaluatorId = parsed.toStage === '2' ? (parsed.evaluatorUserId ?? ctl.evaluator_user_id) : ctl.evaluator_user_id;
      const effectivePoId = parsed.poUserId ?? ctl.po_user_id;

      if (parsed.toStage === '2') {
        if (ctl.stage !== '1') throw new Error(`段階 ${ctl.stage} から 2 へは進行できません。`);
        if (ctl.stopped) throw new Error('停止中の試行は段階 2 へ進行できません。');
        if (!effectiveEvaluatorId) throw new Error('段階 2 へ進むには有効な --evaluator-user-id（または初期化時の指定）が必須です。');
        const evalUser = (await q(
          'select id from rock.app_user where tenant_id = $1 and id = $2 and active = true',
          [parsed.tenantId, effectiveEvaluatorId],
        )).rows[0];
        if (!evalUser) throw new Error('--evaluator-user-id はこのテナントの有効な利用者である必要があります。');
        nextStartedIso = nextStartedIso ?? nowIso;
        const maxExpMs = Date.parse(nextStartedIso) + MAX_DURATION_MS;
        const reqExpMs = parsed.expiresAt ? Date.parse(parsed.expiresAt) : maxExpMs;
        if (reqExpMs > maxExpMs) throw new Error('--expires-at は started_at から 30 日以内である必要があります。');
        if (reqExpMs <= nowDate.getTime()) throw new Error('--expires-at は現在時刻より後を指定してください。');
        nextExpiresIso = new Date(reqExpMs).toISOString();
      } else if (parsed.toStage === '3') {
        if (ctl.stage !== '2') throw new Error(`段階 ${ctl.stage} から 3 へは進行できません。`);
        if (ctl.stopped) throw new Error('停止中の試行は段階 3 へ進行できません。');
        if (!nextStartedIso || Date.parse(nextStartedIso) > nowDate.getTime()) {
          throw new Error('段階 2 が未開始のため段階 3 へ進行できません。');
        }
        if (!nextExpiresIso || Date.parse(nextExpiresIso) <= nowDate.getTime()) {
          throw new Error('試行の有効期限が切れているため段階 3 へ進行できません。');
        }
        if (!effectivePoId) throw new Error('段階 3 へ進むには有効な --po-user-id（または初期化時の指定）が必須です。');
        const poUser = (await q(
          'select id from rock.app_user where tenant_id = $1 and id = $2 and active = true',
          [parsed.tenantId, effectivePoId],
        )).rows[0];
        if (!poUser) throw new Error('--po-user-id はこのテナントの有効な利用者である必要があります。');
        if (!parsed.selectedModel) throw new Error('段階 3 へ進むには --selected-model の指定が必須です。');
        if (!parsed.attackRetestPassed) throw new Error('段階 3 へ進むには --attack-retest-passed=true が必須です。');
        if (!parsed.evalReportRef) throw new Error('段階 3 へ進むには --eval-report-ref（評価記録の参照識別子）の指定が必須です。');
        if (!parsed.evalDatasetVersion || parsed.evalDatasetVersion !== ctl.dataset_version) {
          throw new Error('--eval-dataset-version が試行制御行の dataset_version と一致しません。');
        }
        if (!parsed.evalModel || parsed.evalModel !== parsed.selectedModel) {
          throw new Error('--eval-model が --selected-model と一致しません。');
        }
        if (!parsed.evalEvaluatorId || !ctl.evaluator_user_id || parsed.evalEvaluatorId !== ctl.evaluator_user_id) {
          throw new Error('--eval-evaluator-id が試行制御行の evaluator_user_id と一致しません。');
        }
        if (parsed.evaluatorUserId !== null && parsed.evaluatorUserId !== ctl.evaluator_user_id) {
          throw new Error('段階 2 で確定した evaluator_user_id は段階 3 進行時に変更できません。');
        }
        if (parsed.evalRunCount !== 3) {
          throw new Error('段階 3 へ進むには独立 3 回の合格（--eval-run-count=3）が必要です。');
        }
        if (!parsed.approvalRef) {
          throw new Error('段階 3 へ進むには --approval-ref（PO 承認記録の参照識別子）の指定が必須です。');
        }
        if (parsed.allowedDeals.length === 0) throw new Error('段階 3 へ進むには --allowed-deals（1〜5 件）の指定が必須です。');
        // Verify every allowed deal exists in the approved dataset manifest.
        await q("select pg_advisory_xact_lock_shared(hashtext('rock_ds_manifest:' || lower($1::text) || ':' || $2))", [parsed.tenantId, ctl.trial_id]);
        const manifestDeals = (await q(
          `select distinct lower(entity_id) as id from rock.deal_summary_manifest
            where tenant_id = $1 and trial_id = $2 and dataset_version = $3 and entity_type = 'deal'`,
          [parsed.tenantId, ctl.trial_id, ctl.dataset_version],
        )).rows.map((r: { id: string }) => r.id);
        const manifestSet = new Set(manifestDeals);
        const missing = parsed.allowedDeals.filter((id) => !manifestSet.has(id.toLowerCase()));
        if (missing.length > 0) {
          throw new Error(`--allowed-deals に承認済みマニフェスト外の商談が含まれています: ${missing.join(',')}`);
        }
      } else if (parsed.toStage === 'ended') {
        if (ctl.stage === 'ended') throw new Error('既に終了済みの試行です。');
        nextStartedIso = nextStartedIso ?? nowIso;
        nextExpiresIso = nextExpiresIso ?? nowIso;
        nextEndedIso = nowIso;
      }

      await q(
        `update rock.deal_summary_trial_control
            set stage = $2,
                approver = $3,
                evaluator_user_id = case when $2 = '2' then coalesce($10::uuid, evaluator_user_id) else evaluator_user_id end,
                po_user_id = coalesce($11::uuid, po_user_id),
                started_at = coalesce(started_at, $4::timestamptz),
                expires_at = coalesce($5::timestamptz, expires_at),
                ended_at = $6::timestamptz,
                selected_model = coalesce($7, selected_model),
                stage3_allowed_deal_ids = case when $2 = '3' then $8::uuid[] else stage3_allowed_deal_ids end,
                stage3_attack_retest_passed = case when $2 = '3' then $9::boolean else stage3_attack_retest_passed end,
                updated_at = clock_timestamp()
          where singleton = true and tenant_id = $1`,
        [
          parsed.tenantId,
          parsed.toStage,
          parsed.approver,
          nextStartedIso,
          nextExpiresIso,
          nextEndedIso,
          parsed.selectedModel,
          parsed.allowedDeals,
          parsed.attackRetestPassed,
          parsed.evaluatorUserId,
          parsed.poUserId,
        ],
      );

      await recordAudit(q, { tenantId: parsed.tenantId, userId: parsed.actorId }, {
        action: 'deal_summary_trial.stage_advanced',
        objectType: 'deal_summary_trial_control',
        objectId: parsed.tenantId,
        outcome: 'success',
        detail: {
          trialId: ctl.trial_id,
          fromStage: ctl.stage,
          toStage: parsed.toStage,
          approver: parsed.approver,
          evaluatorUserId: effectiveEvaluatorId,
          poUserId: effectivePoId,
          evalReportRef: parsed.evalReportRef,
          evalDatasetVersion: parsed.evalDatasetVersion,
          evalModel: parsed.evalModel,
          evalEvaluatorId: parsed.evalEvaluatorId,
          evalRunCount: parsed.evalRunCount,
          approvalRef: parsed.approvalRef,
          verificationResponsibility: 'cli_checks_identifiers_and_state; operator_and_po_verify_external_report_contents',
          selectedModel: parsed.selectedModel,
          allowedDealCount: parsed.allowedDeals.length,
          attackRetestPassed: parsed.attackRetestPassed,
          startedAt: nextStartedIso,
          expiresAt: nextExpiresIso,
          endedAt: nextEndedIso,
        },
      });

      return {
        db: dbName,
        tenantId: parsed.tenantId,
        trialId: ctl.trial_id,
        fromStage: ctl.stage,
        toStage: parsed.toStage,
        startedAt: nextStartedIso,
        expiresAt: nextExpiresIso,
        endedAt: nextEndedIso,
      };
    });
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    console.log(JSON.stringify(await runDealSummaryTrialStageCli()));
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) void main();
