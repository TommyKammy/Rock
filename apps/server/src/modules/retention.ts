import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { OPEN, HttpError, type Ctx } from '../access.ts';
import { emitEvent, recordAudit, throwDenied } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { withLockConflictDb } from '../lock-conflict.ts';
import { only } from '../validation.ts';
import { lockContactHierarchy } from './relations.ts';

// Data retention: conservative, admin-only, explicit-run soft archive and contact PII anonymization.
// No hard deletes (except unrecorded synced activities). The default policy keeps everything until an
// administrator deliberately configures and runs it.
const DEFAULTS = { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 180 } as const;
const LIMITS = { leadArchiveDays: [30, 3650], contactAnonymizeDays: [180, 3650], dealArchiveDays: [90, 3650], syncedActivityPurgeDays: [7, 3650] } as const;
const KINDS = ['leads', 'contacts', 'deals', 'syncedActivities'] as const;
type Kind = (typeof KINDS)[number];
type Policy = { leadArchiveDays: number; contactAnonymizeDays: number; dealArchiveDays: number; syncedActivityPurgeDays: number };

const RETENTION_CONFLICT_MSG = '確認時と対象条件または件数が変わりました。最新のプレビューを読み直してからもう一度お試しください。';
const retentionConflict = () => new HttpError(409, RETENTION_CONFLICT_MSG, 'RETENTION_CONFLICT');

/** Serializes PUT /retention and POST /retention/run per tenant so policy cannot change mid-run. */
async function lockRetentionPolicy(q: Q, tenantId: string): Promise<void> {
  await q("select pg_advisory_xact_lock(hashtext('rock:retention_policy'), hashtext($1))", [tenantId]);
}

async function loadPolicy(q: Q, tenantId: string) {
  const row = (await q(
    'select p.lead_archive_days, p.contact_anonymize_days, p.deal_archive_days, p.synced_activity_purge_days, p.updated_at, u.name as updated_by_name from rock.retention_policy p left join rock.app_user u on u.id = p.updated_by where p.tenant_id = $1',
    [tenantId],
  )).rows[0];
  return {
    policy: {
      leadArchiveDays: Number(row?.lead_archive_days ?? DEFAULTS.leadArchiveDays),
      contactAnonymizeDays: Number(row?.contact_anonymize_days ?? DEFAULTS.contactAnonymizeDays),
      dealArchiveDays: Number(row?.deal_archive_days ?? DEFAULTS.dealArchiveDays),
      syncedActivityPurgeDays: Number(row?.synced_activity_purge_days ?? DEFAULTS.syncedActivityPurgeDays),
    } satisfies Policy,
    updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by_name ?? null,
  };
}

const leadWhere = `l.tenant_id = $1 and l.archived_at is null and l.converted_at is null
  and greatest(l.updated_at, coalesce(l.touched_at, l.created_at)) < now() - make_interval(days => $2::int)`;
const dealWhere = `d.tenant_id = $1 and d.archived_at is null and d.stage in ('won', 'lost') and d.stage_since < now() - make_interval(days => $2::int)`;
const contactWhere = `c.tenant_id = $1 and c.anonymized_at is null
  and c.updated_at < now() - make_interval(days => $2::int)
  and not exists (select 1 from rock.deal d where d.tenant_id = c.tenant_id and d.primary_contact_id = c.id and d.archived_at is null and (d.stage in ${OPEN} or d.stage_since >= now() - make_interval(days => $2::int)))
  and not exists (select 1 from rock.task t where t.tenant_id = c.tenant_id and t.contact_id = c.id and t.status = 'open' and t.archived_at is null)`;
// Preview for runs that archive deals in the same execution: deals matching dealWhere will already be archived before contact anonymization.
const contactWhereWithDeals = `c.tenant_id = $1 and c.anonymized_at is null
  and c.updated_at < now() - make_interval(days => $2::int)
  and not exists (
    select 1 from rock.deal d
     where d.tenant_id = c.tenant_id
       and d.primary_contact_id = c.id
       and d.archived_at is null
       and not (d.stage in ('won', 'lost') and d.stage_since < now() - make_interval(days => $3::int))
       and (d.stage in ${OPEN} or d.stage_since >= now() - make_interval(days => $2::int))
  )
  and not exists (select 1 from rock.task t where t.tenant_id = c.tenant_id and t.contact_id = c.id and t.status = 'open' and t.archived_at is null)`;
const syncedActivityWhere = `sa.tenant_id = $1 and sa.recorded_deal_id is null and sa.occurred_at < now() - make_interval(days => $2::int)`;

async function previewCounts(q: Q, tenantId: string, policy: Policy) {
  const leads = (await q(`select count(*)::int as n from rock.lead l where ${leadWhere}`, [tenantId, policy.leadArchiveDays])).rows[0].n as number;
  const contacts = (await q(`select count(*)::int as n from rock.contact c where ${contactWhere}`, [tenantId, policy.contactAnonymizeDays])).rows[0].n as number;
  const contactsWithDeals = (await q(`select count(*)::int as n from rock.contact c where ${contactWhereWithDeals}`, [tenantId, policy.contactAnonymizeDays, policy.dealArchiveDays])).rows[0].n as number;
  const deals = (await q(`select count(*)::int as n from rock.deal d where ${dealWhere}`, [tenantId, policy.dealArchiveDays])).rows[0].n as number;
  const syncedActivities = (await q(`select count(*)::int as n from rock.synced_activity sa where ${syncedActivityWhere}`, [tenantId, policy.syncedActivityPurgeDays])).rows[0].n as number;
  return { leads, contacts, contactsWithDeals, deals, syncedActivities };
}

function validateDays(name: keyof typeof LIMITS, raw: unknown): number {
  const [min, max] = LIMITS[name];
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) throw new HttpError(422, '保持日数は整数で指定してください（' + name + ': ' + min + '〜' + max + '日）。');
  return raw;
}

function parseKinds(raw: unknown, label: string): Kind[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(422, `${label}を1つ以上指定してください。`);
  for (const k of raw) {
    if (typeof k !== 'string' || !(KINDS as readonly string[]).includes(k)) {
      throw new HttpError(422, `${label}は leads / contacts / deals / syncedActivities のみです。`);
    }
  }
  if (new Set(raw).size !== raw.length) throw new HttpError(422, `${label}が重複しています。`);
  return raw as Kind[];
}

function parseConfirmedPolicy(raw: unknown): Policy {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new HttpError(422, '確認した保持ポリシーを指定してください。');
  }
  const p = only(raw, ['leadArchiveDays', 'contactAnonymizeDays', 'dealArchiveDays', 'syncedActivityPurgeDays']);
  if (
    p.leadArchiveDays === undefined
    || p.contactAnonymizeDays === undefined
    || p.dealArchiveDays === undefined
    || p.syncedActivityPurgeDays === undefined
  ) {
    throw new HttpError(422, '確認した保持ポリシーの 4 項目をすべて指定してください。');
  }
  return {
    leadArchiveDays: validateDays('leadArchiveDays', p.leadArchiveDays),
    contactAnonymizeDays: validateDays('contactAnonymizeDays', p.contactAnonymizeDays),
    dealArchiveDays: validateDays('dealArchiveDays', p.dealArchiveDays),
    syncedActivityPurgeDays: validateDays('syncedActivityPurgeDays', p.syncedActivityPurgeDays),
  };
}

function samePolicy(a: Policy, b: Policy): boolean {
  return a.leadArchiveDays === b.leadArchiveDays
    && a.contactAnonymizeDays === b.contactAnonymizeDays
    && a.dealArchiveDays === b.dealArchiveDays
    && a.syncedActivityPurgeDays === b.syncedActivityPurgeDays;
}

function sameKindSet(a: Kind[], b: Kind[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((k) => setA.has(k));
}

export function mountRetention(app: Hono<AppEnv>, db: Db): void {
  async function requireAdmin(ctx: Ctx, action: string): Promise<void> {
    if (!ctx.isAdmin) {
      await throwDenied(db, ctx, { action, objectType: 'retention', detail: { reason: 'NOT_ADMIN' } }, new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN'));
    }
  }
  app.get('/retention', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(ctx, 'retention.view');
    const data = await db.read(async (q) => {
      const p = await loadPolicy(q, ctx.tenantId);
      const preview = await previewCounts(q, ctx.tenantId, p.policy);
      return { ...p, preview };
    });
    return c.json(data);
  });
  app.put('/retention', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(ctx, 'retention.update');
    const b = only(await readJson(c), ['policy']);
    if (typeof b.policy !== 'object' || b.policy === null || Array.isArray(b.policy)) throw new HttpError(422, '保持ポリシーを指定してください。');
    const p = only(b.policy, ['leadArchiveDays', 'contactAnonymizeDays', 'dealArchiveDays', 'syncedActivityPurgeDays']);
    if (p.leadArchiveDays === undefined || p.contactAnonymizeDays === undefined || p.dealArchiveDays === undefined) {
      throw new HttpError(422, '保持日数をすべて指定してください。');
    }
    const writeDb = withLockConflictDb(db, `${c.req.method} ${c.req.path}`);
    const result = await writeDb.write(async (q) => {
      await q("set local lock_timeout = '3000ms'");
      await lockRetentionPolicy(q, ctx.tenantId);
      const current = (await loadPolicy(q, ctx.tenantId)).policy;
      const policy: Policy = {
        leadArchiveDays: validateDays('leadArchiveDays', p.leadArchiveDays),
        contactAnonymizeDays: validateDays('contactAnonymizeDays', p.contactAnonymizeDays),
        dealArchiveDays: validateDays('dealArchiveDays', p.dealArchiveDays),
        syncedActivityPurgeDays: p.syncedActivityPurgeDays === undefined ? current.syncedActivityPurgeDays : validateDays('syncedActivityPurgeDays', p.syncedActivityPurgeDays),
      };
      await q(`insert into rock.retention_policy (tenant_id, lead_archive_days, contact_anonymize_days, deal_archive_days, synced_activity_purge_days, updated_by) values ($1,$2,$3,$4,$5,$6)
        on conflict (tenant_id) do update set lead_archive_days = excluded.lead_archive_days, contact_anonymize_days = excluded.contact_anonymize_days, deal_archive_days = excluded.deal_archive_days, synced_activity_purge_days = excluded.synced_activity_purge_days, updated_by = excluded.updated_by, updated_at = now()`,
        [ctx.tenantId, policy.leadArchiveDays, policy.contactAnonymizeDays, policy.dealArchiveDays, policy.syncedActivityPurgeDays, ctx.userId]);
      await recordAudit(q, ctx, { action: 'retention.update', objectType: 'retention', objectId: ctx.tenantId, detail: policy });
      await emitEvent(q, ctx, { type: 'retention.updated', aggregateType: 'retention', aggregateId: ctx.tenantId, payload: policy });
      const saved = await loadPolicy(q, ctx.tenantId);
      return { ...saved, preview: await previewCounts(q, ctx.tenantId, saved.policy) };
    });
    return c.json(result);
  });
  app.post('/retention/run', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(ctx, 'retention.run');
    const b = only(await readJson(c), ['confirm', 'kinds', 'confirmedKinds', 'confirmedPolicy', 'confirmedContacts']);
    if (b.confirm !== true) throw new HttpError(422, '保持ルールを実行するには confirm: true を指定してください。');
    if (b.kinds === undefined) {
      throw new HttpError(422, '実行する対象（kinds）を指定してください。');
    }
    const kinds = parseKinds(b.kinds, '実行する対象');
    const includesContacts = kinds.includes('contacts');
    let confirmedKinds: Kind[] | null = null;
    let confirmedPolicy: Policy | null = null;
    let confirmedContacts = 0;
    if (includesContacts) {
      confirmedKinds = parseKinds(b.confirmedKinds, '確認した対象');
      confirmedPolicy = parseConfirmedPolicy(b.confirmedPolicy);
      if (typeof b.confirmedContacts !== 'number' || !Number.isSafeInteger(b.confirmedContacts) || b.confirmedContacts < 0) {
        throw new HttpError(422, '確認した担当者の件数（confirmedContacts）は 0 以上の整数で指定してください。');
      }
      confirmedContacts = b.confirmedContacts;
      if (!sameKindSet(kinds, confirmedKinds)) throw retentionConflict();
    }

    const writeDb = withLockConflictDb(db, `${c.req.method} ${c.req.path}`);
    const result = await writeDb.write(async (q) => {
      await q("set local lock_timeout = '3000ms'");
      await lockRetentionPolicy(q, ctx.tenantId);
      if (includesContacts) {
        // Must acquire contact hierarchy lock BEFORE touching leads, deals, or contacts (matches merge lock order).
        await lockContactHierarchy(q, ctx.tenantId);
      }
      const { policy } = await loadPolicy(q, ctx.tenantId);
      if (includesContacts && confirmedPolicy && !samePolicy(policy, confirmedPolicy)) {
        throw retentionConflict();
      }
      const counts = { leads: 0, contacts: 0, deals: 0, syncedActivities: 0 };
      if (kinds.includes('leads')) {
        counts.leads = (await q(`update rock.lead l set archived_at = now(), updated_at = now(), version = l.version + 1 where ${leadWhere} returning l.id`, [ctx.tenantId, policy.leadArchiveDays])).rowCount ?? 0;
      }
      const includesDeals = kinds.includes('deals');
      const dealCandidates = includesDeals
        ? (await q(`select d.id from rock.deal d where ${dealWhere} order by d.id`, [ctx.tenantId, policy.dealArchiveDays])).rows.map((r) => String(r.id))
        : [];
      const contactCandidates = includesContacts
        ? (includesDeals
          ? (await q(`select c.id from rock.contact c where ${contactWhereWithDeals} order by c.id`, [ctx.tenantId, policy.contactAnonymizeDays, policy.dealArchiveDays]))
          : (await q(`select c.id from rock.contact c where ${contactWhere} order by c.id`, [ctx.tenantId, policy.contactAnonymizeDays]))
        ).rows.map((r) => String(r.id))
        : [];
      // Lock ALL candidate deals (archiving + role-linked, incl. archived & invisible) in ONE ID-ordered query.
      const lockedDealIds = (dealCandidates.length > 0 || contactCandidates.length > 0)
        ? new Set(
          (await q(
            `select d.id from rock.deal d
              where d.tenant_id = $1
                and (
                  d.id = any($2::uuid[])
                  or exists (
                    select 1 from rock.deal_contact_role r
                     where r.tenant_id = d.tenant_id and r.deal_id = d.id and r.contact_id = any($3::uuid[])
                  )
                )
              order by d.id for update of d`,
            [ctx.tenantId, dealCandidates, contactCandidates],
          )).rows.map((r) => String(r.id).toLowerCase()),
        )
        : new Set<string>();
      if (dealCandidates.length > 0) {
        counts.deals = (await q(
          `update rock.deal d set archived_at = now(), updated_at = now(), version = d.version + 1
            where ${dealWhere} and d.id = any($3::uuid[]) returning d.id`,
          [ctx.tenantId, policy.dealArchiveDays, dealCandidates],
        )).rowCount ?? 0;
      }
      if (contactCandidates.length > 0) {
        // Lock candidate contacts in ID order after locking all deals.
        await q(
          `select c.id from rock.contact c where c.tenant_id = $1 and c.id = any($2::uuid[]) order by c.id for update`,
          [ctx.tenantId, contactCandidates],
        );
        // Re-evaluate eligibility in a separate statement after locking (and after deal archival).
        const confirmedIds = (await q(
          `select c.id from rock.contact c where ${contactWhere} and c.id = any($3::uuid[]) order by c.id`,
          [ctx.tenantId, policy.contactAnonymizeDays, contactCandidates],
        )).rows.map((r) => String(r.id).toLowerCase());
        if (confirmedIds.length > confirmedContacts) {
          throw retentionConflict();
        }
        if (confirmedIds.length > 0) {
          // Re-check role deals for confirmed contacts; fail closed if any unlocked deal appeared.
          const recheckedDeals = (await q(
            `select distinct deal_id from rock.deal_contact_role where tenant_id = $1 and contact_id = any($2::uuid[]) order by deal_id`,
            [ctx.tenantId, confirmedIds],
          )).rows.map((r) => String(r.deal_id).toLowerCase());
          if (recheckedDeals.some((id) => !lockedDealIds.has(id))) {
            throw retentionConflict();
          }
          // Clear role notes and primary flags for confirmed contacts only (keep roles), rotating token only on actually changed deals.
          const touchedRoleDealIds = [...new Set(
            (await q(
              `update rock.deal_contact_role
                  set note = '', is_primary = false, updated_at = now()
                where tenant_id = $1
                  and contact_id = any($2::uuid[])
                  and (note <> '' or is_primary = true)
                returning deal_id`,
              [ctx.tenantId, confirmedIds],
            )).rows.map((r) => String(r.deal_id).toLowerCase()),
          )].sort();
          if (touchedRoleDealIds.length > 0) {
            await q(
              'update rock.deal set contact_roles_token = gen_random_uuid() where tenant_id = $1 and id = any($2::uuid[])',
              [ctx.tenantId, touchedRoleDealIds],
            );
          }
          // Clear subordinate reporting lines pointing to confirmed anonymized contacts without modifying updated_at.
          await q(
            'select id from rock.contact where tenant_id = $1 and reports_to_contact_id = any($2::uuid[]) and id <> all($2::uuid[]) order by id for no key update',
            [ctx.tenantId, confirmedIds],
          );
          await q(
            'update rock.contact set reports_to_contact_id = null, version = version + 1 where tenant_id = $1 and reports_to_contact_id = any($2::uuid[]) and id <> all($2::uuid[])',
            [ctx.tenantId, confirmedIds],
          );
          // Anonymize confirmed contacts only.
          counts.contacts = (await q(
            `update rock.contact c
                set name = '匿名化済み担当者', title = '', department = '', email = '', phone = '', mobile = '',
                    custom = '{}'::jsonb, is_primary = false, reports_to_contact_id = null,
                    anonymized_at = now(), updated_at = now(), version = c.version + 1
              where c.tenant_id = $1 and c.id = any($2::uuid[])
              returning c.id`,
            [ctx.tenantId, confirmedIds],
          )).rowCount ?? 0;
        }
      }
      if (kinds.includes('syncedActivities')) {
        // Hard-delete only unrecorded synced activities past retention; preserve anything linked to a deal.
        counts.syncedActivities = (await q(`delete from rock.synced_activity sa where ${syncedActivityWhere} returning sa.id`, [ctx.tenantId, policy.syncedActivityPurgeDays])).rowCount ?? 0;
      }
      await recordAudit(q, ctx, { action: 'retention.run', objectType: 'retention', objectId: ctx.tenantId, detail: { kinds, counts, policy } });
      await emitEvent(q, ctx, { type: 'retention.applied', aggregateType: 'retention', aggregateId: ctx.tenantId, payload: { kinds, counts } });
      return { kinds, counts, policy };
    });
    return c.json(result);
  });
}
