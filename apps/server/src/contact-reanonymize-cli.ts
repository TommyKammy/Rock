// Approved re-anonymization CLI for anonymized contacts with re-entered fields or leftover deal_contact_role notes/primary flags.
// Default mode is dry-run (inspect & verify only); writes happen only when --apply is passed.
// Checks DB connection identity and tenant inside EVERY transaction (inspect, apply, and failure audit).
// On connection/tenant mismatch, stops immediately and writes NO audit rows to that DB.
// After connection/tenant match, --apply failures roll back and record a failure audit row in a separate
// transaction (no PII or note text ever recorded). Dry-run (--apply omitted) never writes audit rows.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type DbCore, type Q, openAppDb, resolveAppDbConfig, runWithTenant } from '@rock/db';
import { resolveDataPolicy } from './data-policy.ts';
import {
  ANONYMIZED_NAME,
  ConnectionOrTenantMismatchError,
  type ConfiguredConnection,
  type DbIdentity,
  type TenantAnonymizeInspection,
  hasReportsToColumnInTx,
  inspectTenantAnonymizedInTx,
  readDbIdentityInTx,
  sameDbIdentity,
  verifyTenantSettingInTx,
} from './contact-anonymize-inspect-cli.ts';
import { isUuid } from './validation.ts';
import { lockContactHierarchy } from './modules/relations.ts';

export const REANONYMIZE_REASONS = ['pre_pr_c_remediation', 'post_incident_remediation'] as const;
export type ReanonymizeReason = (typeof REANONYMIZE_REASONS)[number];

export type ReanonymizeOptions = {
  tenantId: string;
  actorId: string;
  approvalId: string;
  expectedHost: string;
  expectedPort: number;
  expectedDb: string;
  fingerprint: string;
  reason: ReanonymizeReason;
  apply: boolean;
};

export type ReanonymizeResult = {
  ok: boolean;
  applied: boolean;
  tenantId: string;
  approvalId: string;
  reason: ReanonymizeReason;
  fingerprint: string;
  actualFingerprint?: string;
  errorCode?: string;
  errorMessage?: string;
  wroteFailureAudit: boolean;
  counts: {
    contacts: number;
    contactReinputs: number;
    dirtyRoles: number;
    dirtyDeals: number;
    dirtySubordinates: number;
  };
};

const SHA256_RE = /^[0-9a-f]{64}$/i;
const APPROVAL_ID_RE = /^[A-Za-z0-9._:-]{1,100}$/;

function parseArgs(args: string[]): ReanonymizeOptions {
  let tenantId = '';
  let actorId = '';
  let approvalId = '';
  let expectedHost = '';
  let expectedPortRaw = '';
  let expectedDb = '';
  let fingerprint = '';
  let reason = '';
  let apply = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--') continue;
    if (a === '--apply') { apply = true; continue; }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    const read = (): string => {
      const v = eq >= 0 ? a.slice(eq + 1) : args[++i];
      if (!v || !v.trim() || (eq < 0 && v.startsWith('--'))) throw new Error(`${key} の値を指定してください。`);
      return v.trim();
    };
    if (key === '--tenant-id') tenantId = read();
    else if (key === '--actor-id') actorId = read();
    else if (key === '--approval-id') approvalId = read();
    else if (key === '--expected-host') expectedHost = read();
    else if (key === '--expected-port') expectedPortRaw = read();
    else if (key === '--expected-db') expectedDb = read();
    else if (key === '--fingerprint') fingerprint = read();
    else if (key === '--reason') reason = read();
    else throw new Error(`不明な引数です: ${a}`);
  }

  if (!isUuid(tenantId)) throw new Error('--tenant-id には有効な UUID を必須で指定してください。');
  if (!isUuid(actorId)) throw new Error('--actor-id には有効な UUID を必須で指定してください。');
  if (!APPROVAL_ID_RE.test(approvalId)) throw new Error('--approval-id は 1〜100 文字の英数字・記号（._:-）で指定してください。');
  if (!expectedHost) throw new Error('--expected-host を必須で指定してください。');
  const expectedPort = Number(expectedPortRaw);
  if (!Number.isInteger(expectedPort) || expectedPort < 1 || expectedPort > 65_535) {
    throw new Error('--expected-port には 1〜65535 のポート番号を指定してください。');
  }
  if (!expectedDb) throw new Error('--expected-db を必須で指定してください。');
  if (!SHA256_RE.test(fingerprint)) throw new Error('--fingerprint には 64 桁の SHA-256 16 進文字列を指定してください。');
  if (!(REANONYMIZE_REASONS as readonly string[]).includes(reason)) {
    throw new Error(`--reason には ${REANONYMIZE_REASONS.join(' / ')} のいずれかを指定してください。`);
  }

  return {
    tenantId: tenantId.toLowerCase(),
    actorId: actorId.toLowerCase(),
    approvalId,
    expectedHost,
    expectedPort,
    expectedDb,
    fingerprint: fingerprint.toLowerCase(),
    reason: reason as ReanonymizeReason,
    apply,
  };
}

class ReanonymizeFailure extends Error {
  code: string;
  actualFingerprint?: string;
  constructor(code: string, message: string, actualFingerprint?: string) {
    super(message);
    this.code = code;
    this.actualFingerprint = actualFingerprint;
  }
}

async function verifyConnectionAndTenantInTx(
  q: Q,
  expectedDb: string,
  expectedIdentity: DbIdentity,
  expectedTenantId: string,
): Promise<DbIdentity> {
  const txIdentity = await readDbIdentityInTx(q);
  if (txIdentity.database !== expectedDb || !sameDbIdentity(txIdentity, expectedIdentity)) {
    throw new ConnectionOrTenantMismatchError(
      'CONNECTION_MISMATCH',
      '接続先が承認された値と一致しません。DB への書き込みは行いませんでした。',
    );
  }
  try {
    await verifyTenantSettingInTx(q, expectedTenantId);
  } catch {
    throw new ConnectionOrTenantMismatchError(
      'TENANT_MISMATCH',
      'テナント設定が一致しません。DB への書き込みは行いませんでした。',
    );
  }
  return txIdentity;
}

function sameSortedSet(actual: string[], expected: string[]): boolean {
  if (actual.length !== expected.length) return false;
  const a = [...actual].sort();
  const b = [...expected].sort();
  return a.every((v, i) => v === b[i]);
}

async function lockAndVerifyAdminInTx(q: Q, tenantId: string, actorId: string): Promise<void> {
  // Lock sales_role and app_user FOR SHARE before touching deals or contacts (matches handover lock order).
  await q('select 1 from rock.sales_role where tenant_id = $1 for share', [tenantId]);
  await q('select 1 from rock.app_user where tenant_id = $1 for share', [tenantId]);
  const row = (await q(
    `select u.id, u.active, r.is_admin
       from rock.app_user u
       join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id
      where u.tenant_id = $1 and u.id = $2
      for share of u, r`,
    [tenantId, actorId],
  )).rows[0];
  if (!row || row.active !== true || row.is_admin !== true) {
    throw new ReanonymizeFailure('ACTOR_NOT_ADMIN', '指定された操作者はこのテナントの有効な管理者ではありません。');
  }
}

function assertSyntheticOnly(env: Record<string, string | undefined>): void {
  const policy = resolveDataPolicy(env);
  if (policy.effectiveMode !== 'synthetic-only') {
    throw new ReanonymizeFailure('NOT_SYNTHETIC_ONLY', '合成データ専用宣言が有効でない環境では再匿名化を実行できません。');
  }
}

async function writeAuditDirect(
  q: Q,
  opts: ReanonymizeOptions,
  outcome: 'success' | 'failure',
  detail: Record<string, unknown>,
): Promise<void> {
  await q(
    `insert into rock.audit_event (tenant_id, actor_id, action, object_type, object_id, outcome, detail)
     values ($1, $2, 'contact.reanonymize', 'contact', $3, $4, $5::jsonb)`,
    [opts.tenantId, opts.actorId, opts.tenantId, outcome, JSON.stringify(detail)],
  );
}

async function writeFailureAuditSeparateTx(
  db: DbCore,
  expectedIdentity: DbIdentity,
  opts: ReanonymizeOptions,
  code: string,
): Promise<boolean> {
  try {
    await runWithTenant(opts.tenantId, () => db.write(async (q) => {
      await verifyConnectionAndTenantInTx(q, opts.expectedDb, expectedIdentity, opts.tenantId);
      await writeAuditDirect(q, opts, 'failure', {
        approvalId: opts.approvalId,
        fingerprint: opts.fingerprint,
        reason: opts.reason,
        errorCode: code,
        apply: opts.apply,
      });
    }));
    return true;
  } catch {
    return false;
  }
}

export type ReanonymizeHooks = {
  /** Test hook invoked right after acquiring locks and before re-checking policy/fingerprint. */
  afterLocks?: (q: Q) => Promise<void>;
  /** Test hook to supply dynamic env on re-check (simulates expiry while waiting on locks). */
  getEnv?: () => Record<string, string | undefined>;
  /** Optional mutation override hook for testing changed-set mismatch guard. */
  beforeCommitAssert?: (q: Q, plan: TenantAnonymizeInspection) => Promise<void>;
};

export async function runContactReanonymize(
  db: DbCore,
  configured: ConfiguredConnection,
  opts: ReanonymizeOptions,
  env: Record<string, string | undefined> = process.env,
  hooks: ReanonymizeHooks = {},
): Promise<ReanonymizeResult> {
  const zeroCounts = { contacts: 0, contactReinputs: 0, dirtyRoles: 0, dirtyDeals: 0, dirtySubordinates: 0 };
  const readEnv = () => (hooks.getEnv ? hooks.getEnv() : env);

  // Step 1: Verify connection identity and tenant BEFORE checking fingerprint or writing ANY audit rows.
  let dbIdentity: DbIdentity;
  try {
    const meta = await db.read(async (q) => {
      const id = await readDbIdentityInTx(q);
      const tRow = (await q('select id from rock.tenant where id = $1', [opts.tenantId])).rows[0];
      return { id, tenantExists: Boolean(tRow) };
    });
    dbIdentity = meta.id;
    const connOk = configured.host === opts.expectedHost
      && configured.port === opts.expectedPort
      && configured.database === opts.expectedDb
      && dbIdentity.database === opts.expectedDb;
    if (!connOk) {
      return {
        ok: false,
        applied: false,
        tenantId: opts.tenantId,
        approvalId: opts.approvalId,
        reason: opts.reason,
        fingerprint: opts.fingerprint,
        errorCode: 'CONNECTION_MISMATCH',
        errorMessage: '接続先が承認された値と一致しません。DB への書き込みは行いませんでした。',
        wroteFailureAudit: false,
        counts: zeroCounts,
      };
    }
    if (!meta.tenantExists) {
      return {
        ok: false,
        applied: false,
        tenantId: opts.tenantId,
        approvalId: opts.approvalId,
        reason: opts.reason,
        fingerprint: opts.fingerprint,
        errorCode: 'TENANT_MISMATCH',
        errorMessage: '指定されたテナントが存在しません。DB への書き込みは行いませんでした。',
        wroteFailureAudit: false,
        counts: zeroCounts,
      };
    }
  } catch (e) {
    return {
      ok: false,
      applied: false,
      tenantId: opts.tenantId,
      approvalId: opts.approvalId,
      reason: opts.reason,
      fingerprint: opts.fingerprint,
      errorCode: 'DB_META_FAILED',
      errorMessage: e instanceof Error ? e.message : '接続先の確認に失敗しました。',
      wroteFailureAudit: false,
      counts: zeroCounts,
    };
  }

  // Step 2: Execute inspection (and optional remediation) inside one locked transaction.
  let txResult: TenantAnonymizeInspection;
  try {
    txResult = await runWithTenant(opts.tenantId, () => db.write(async (q) => {
      const txIdentity = await verifyConnectionAndTenantInTx(q, opts.expectedDb, dbIdentity, opts.tenantId);
      await q("set local lock_timeout = '3000ms'");

      // Acquire contact hierarchy lock (when 056+ is applied) BEFORE sales_role/app_user locks
      // so global lock order matches handover and cases: contact_hierarchy -> app_user -> deals -> contacts.
      const hasReportsTo = await hasReportsToColumnInTx(q);
      if (hasReportsTo) {
        await lockContactHierarchy(q, opts.tenantId);
      }
      await lockAndVerifyAdminInTx(q, opts.tenantId, opts.actorId);
      assertSyntheticOnly(readEnv());

      // Discover candidate anonymized contacts, subordinates pointing to ANY anonymized contact (even clean ones), and linked deals.
      const candidateContacts = (await q(
        `select c.id from rock.contact c where c.tenant_id = $1 and c.anonymized_at is not null order by c.id`,
        [opts.tenantId],
      )).rows.map((r) => String(r.id).toLowerCase());
      const candidateSubs = hasReportsTo && candidateContacts.length > 0
        ? (await q(
          `select sub.id from rock.contact sub
            where sub.tenant_id = $1 and sub.reports_to_contact_id = any($2::uuid[])
            order by sub.id`,
          [opts.tenantId, candidateContacts],
        )).rows.map((r) => String(r.id).toLowerCase())
        : [];
      const allLockContactIds = [...new Set([...candidateContacts, ...candidateSubs])].sort();

      if (candidateContacts.length > 0) {
        // Lock deals before contacts (ID order) to align with deal-contact/merge lock order.
        await q(
          `select d.id from rock.deal d
            where d.tenant_id = $1
              and exists (
                select 1 from rock.deal_contact_role r
                 where r.tenant_id = d.tenant_id and r.deal_id = d.id and r.contact_id = any($2::uuid[])
              )
            order by d.id for update of d`,
          [opts.tenantId, candidateContacts],
        );
        // Lock all candidate anonymized contacts and subordinates in ONE ID-ordered query.
        await q(
          `select c.id from rock.contact c
            where c.tenant_id = $1 and c.id = any($2::uuid[])
            order by c.id for update`,
          [opts.tenantId, allLockContactIds],
        );
      }

      if (hooks.afterLocks) await hooks.afterLocks(q);

      // Re-verify connection & tenant BEFORE re-checking synthetic-only policy so compound failures never write failure audit.
      await verifyConnectionAndTenantInTx(q, opts.expectedDb, dbIdentity, opts.tenantId);

      // Re-verify synthetic-only policy AFTER acquiring all locks.
      assertSyntheticOnly(readEnv());

      // Re-inspect AFTER locks and require exact fingerprint match.
      const plan = await inspectTenantAnonymizedInTx(q, opts.tenantId, configured, txIdentity);
      if (plan.fingerprint !== opts.fingerprint) {
        throw new ReanonymizeFailure(
          'FINGERPRINT_MISMATCH',
          '再検査の識別子が承認された識別子と一致しません。点検からやり直してください。',
          plan.fingerprint,
        );
      }

      if (!opts.apply) {
        return plan;
      }

      const expectedContactIds = plan.contacts.map((c) => c.id);
      const expectedContactSet = new Set(expectedContactIds);
      const expectedSubIds = hasReportsTo
        ? plan.subordinates.map((s) => s.id).filter((id) => !expectedContactSet.has(id))
        : [];
      const expectedRoleIds = plan.roles.map((r) => r.id);
      const expectedDealIds = [...new Set(plan.roles.map((r) => r.dealId))].sort();

      // Clear ONLY approved subordinate reporting lines pointing to ANY anonymized manager (incl. clean ones), keeping updated_at unchanged.
      if (hasReportsTo && expectedSubIds.length > 0) {
        const updatedSubs = (await q(
          `update rock.contact sub
              set reports_to_contact_id = null, version = sub.version + 1
            where sub.tenant_id = $1
              and sub.id = any($2::uuid[])
              and sub.reports_to_contact_id is not null
            returning sub.id`,
          [opts.tenantId, expectedSubIds],
        )).rows.map((r) => String(r.id).toLowerCase());
        if (!sameSortedSet(updatedSubs, expectedSubIds)) {
          throw new ReanonymizeFailure('CHANGE_SET_MISMATCH', '更新された部下参照の集合が予定と一致しませんでした。');
        }
      }

      // Update ONLY contacts with re-entered fields (or reports_to_contact_id on 056+), keeping original anonymized_at.
      if (expectedContactIds.length > 0) {
        const updatedContacts = hasReportsTo
          ? (await q(
            `update rock.contact c
                set name = $3, title = '', department = '', email = '', phone = '', mobile = '',
                    custom = '{}'::jsonb, is_primary = false, reports_to_contact_id = null,
                    updated_at = now(), version = c.version + 1
              where c.tenant_id = $1
                and c.id = any($2::uuid[])
                and c.anonymized_at is not null
              returning c.id`,
            [opts.tenantId, expectedContactIds, ANONYMIZED_NAME],
          )).rows.map((r) => String(r.id).toLowerCase())
          : (await q(
            `update rock.contact c
                set name = $3, title = '', department = '', email = '', phone = '', mobile = '',
                    custom = '{}'::jsonb, is_primary = false,
                    updated_at = now(), version = c.version + 1
              where c.tenant_id = $1
                and c.id = any($2::uuid[])
                and c.anonymized_at is not null
              returning c.id`,
            [opts.tenantId, expectedContactIds, ANONYMIZED_NAME],
          )).rows.map((r) => String(r.id).toLowerCase());
        if (!sameSortedSet(updatedContacts, expectedContactIds)) {
          throw new ReanonymizeFailure('CHANGE_SET_MISMATCH', '更新された担当者の集合が予定と一致しませんでした。');
        }
      }

      // Update ONLY dirty deal_contact_role rows (keep role) and rotate token on those deals only.
      if (expectedRoleIds.length > 0) {
        const updatedRoles = (await q(
          `update rock.deal_contact_role r
              set note = '', is_primary = false, updated_at = now()
            where r.tenant_id = $1
              and r.id = any($2::uuid[])
              and (r.note <> '' or r.is_primary = true)
            returning r.id, r.deal_id`,
          [opts.tenantId, expectedRoleIds],
        )).rows;
        const updatedRoleIds = updatedRoles.map((r) => String(r.id).toLowerCase());
        const updatedRoleDealIds = [...new Set(updatedRoles.map((r) => String(r.deal_id).toLowerCase()))].sort();
        if (!sameSortedSet(updatedRoleIds, expectedRoleIds) || !sameSortedSet(updatedRoleDealIds, expectedDealIds)) {
          throw new ReanonymizeFailure('CHANGE_SET_MISMATCH', '更新された関係者行の集合が予定と一致しませんでした。');
        }
        const updatedDeals = (await q(
          `update rock.deal
              set contact_roles_token = gen_random_uuid()
            where tenant_id = $1 and id = any($2::uuid[])
            returning id`,
          [opts.tenantId, expectedDealIds],
        )).rows.map((r) => String(r.id).toLowerCase());
        if (!sameSortedSet(updatedDeals, expectedDealIds)) {
          throw new ReanonymizeFailure('CHANGE_SET_MISMATCH', 'トークン更新された商談の集合が予定と一致しませんでした。');
        }
      }

      if (hooks.beforeCommitAssert) await hooks.beforeCommitAssert(q, plan);

      // Re-inspect inside the same transaction and verify 0 remaining items before commit.
      const remaining = await inspectTenantAnonymizedInTx(q, opts.tenantId, configured, txIdentity);
      if (
        remaining.counts.contacts !== 0
        || remaining.counts.contactReinputs !== 0
        || remaining.counts.dirtyRoles !== 0
        || remaining.counts.dirtySubordinates !== 0
      ) {
        throw new ReanonymizeFailure('REMAINING_ITEMS_FOUND', '再匿名化後の再検査で未処理の項目が残っていたため取り消しました。');
      }

      await writeAuditDirect(q, opts, 'success', {
        approvalId: opts.approvalId,
        fingerprint: opts.fingerprint,
        reason: opts.reason,
        counts: {
          contacts: plan.counts.contacts,
          contactReinputs: plan.counts.contactReinputs,
          dirtyRoles: plan.counts.dirtyRoles,
          dirtyDeals: plan.counts.dirtyDeals,
          dirtySubordinates: plan.counts.dirtySubordinates,
        },
        apply: true,
      });

      return plan;
    }));
  } catch (e) {
    if (e instanceof ConnectionOrTenantMismatchError) {
      return {
        ok: false,
        applied: false,
        tenantId: opts.tenantId,
        approvalId: opts.approvalId,
        reason: opts.reason,
        fingerprint: opts.fingerprint,
        errorCode: e.code,
        errorMessage: e.message,
        wroteFailureAudit: false,
        counts: zeroCounts,
      };
    }
    const code = e instanceof ReanonymizeFailure ? e.code : (e as any)?.code === '55P03' || (e as any)?.code === '40P01' ? 'LOCK_CONFLICT' : 'REANONYMIZE_FAILED';
    const message = e instanceof Error ? e.message : '再匿名化に失敗しました。';
    const actualFingerprint = e instanceof ReanonymizeFailure ? e.actualFingerprint : undefined;
    const wroteFailureAudit = opts.apply ? await writeFailureAuditSeparateTx(db, dbIdentity, opts, code) : false;
    return {
      ok: false,
      applied: false,
      tenantId: opts.tenantId,
      approvalId: opts.approvalId,
      reason: opts.reason,
      fingerprint: opts.fingerprint,
      ...(actualFingerprint ? { actualFingerprint } : {}),
      errorCode: code,
      errorMessage: message,
      wroteFailureAudit,
      counts: zeroCounts,
    };
  }

  return {
    ok: true,
    applied: opts.apply,
    tenantId: opts.tenantId,
    approvalId: opts.approvalId,
    reason: opts.reason,
    fingerprint: opts.fingerprint,
    actualFingerprint: txResult.fingerprint,
    wroteFailureAudit: false,
    counts: {
      contacts: txResult.counts.contacts,
      contactReinputs: txResult.counts.contactReinputs,
      dirtyRoles: txResult.counts.dirtyRoles,
      dirtyDeals: txResult.counts.dirtyDeals,
      dirtySubordinates: txResult.counts.dirtySubordinates,
    },
  };
}

export async function runContactReanonymizeCli(
  args = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): Promise<ReanonymizeResult> {
  const opts = parseArgs(args);
  const dbName = (env.ROCK_DB ?? '').trim();
  if (!dbName) throw new Error('環境変数 ROCK_DB に対象データベース名を必須で指定してください。');
  const cfg = resolveAppDbConfig(dbName, env);
  const db = openAppDb(dbName, env);
  try {
    return await runContactReanonymize(db, { host: cfg.host, port: cfg.port, database: cfg.database }, opts, env);
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  try {
    const res = await runContactReanonymizeCli();
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  }
}

const invoked = process.argv[1] ? resolve(process.argv[1]) : '';
if (invoked && fileURLToPath(import.meta.url) === invoked) void main();
