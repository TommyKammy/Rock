import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import { OPEN, HttpError, type Ctx } from '../access.ts';
import { emitEvent, recordAudit, throwDenied } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { only } from '../validation.ts';

// Data retention: conservative, admin-only, explicit-run soft archive and contact PII anonymization.
// No hard deletes. The default policy keeps everything until an administrator deliberately configures and runs it.
const DEFAULTS = { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 180 } as const;
const LIMITS = { leadArchiveDays: [30, 3650], contactAnonymizeDays: [180, 3650], dealArchiveDays: [90, 3650], syncedActivityPurgeDays: [7, 3650] } as const;
const KINDS = ['leads', 'contacts', 'deals', 'syncedActivities'] as const;
type Kind = (typeof KINDS)[number];
type Policy = { leadArchiveDays: number; contactAnonymizeDays: number; dealArchiveDays: number; syncedActivityPurgeDays: number };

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
const contactWhere = `c.tenant_id = $1 and c.anonymized_at is null
  and c.updated_at < now() - make_interval(days => $2::int)
  and not exists (select 1 from rock.deal d where d.tenant_id = c.tenant_id and d.primary_contact_id = c.id and d.archived_at is null and (d.stage in ${OPEN} or d.stage_since >= now() - make_interval(days => $2::int)))
  and not exists (select 1 from rock.task t where t.tenant_id = c.tenant_id and t.contact_id = c.id and t.status = 'open' and t.archived_at is null)`;
const dealWhere = `d.tenant_id = $1 and d.archived_at is null and d.stage in ('won', 'lost') and d.stage_since < now() - make_interval(days => $2::int)`;
const syncedActivityWhere = `sa.tenant_id = $1 and sa.recorded_deal_id is null and sa.occurred_at < now() - make_interval(days => $2::int)`;

async function previewCounts(q: Q, tenantId: string, policy: Policy) {
  const leads = (await q(`select count(*)::int as n from rock.lead l where ${leadWhere}`, [tenantId, policy.leadArchiveDays])).rows[0].n as number;
  const contacts = (await q(`select count(*)::int as n from rock.contact c where ${contactWhere}`, [tenantId, policy.contactAnonymizeDays])).rows[0].n as number;
  const deals = (await q(`select count(*)::int as n from rock.deal d where ${dealWhere}`, [tenantId, policy.dealArchiveDays])).rows[0].n as number;
  const syncedActivities = (await q(`select count(*)::int as n from rock.synced_activity sa where ${syncedActivityWhere}`, [tenantId, policy.syncedActivityPurgeDays])).rows[0].n as number;
  return { leads, contacts, deals, syncedActivities };
}

function validateDays(name: keyof typeof LIMITS, raw: unknown): number {
  const [min, max] = LIMITS[name];
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) throw new HttpError(422, '保持日数は整数で指定してください（' + name + ': ' + min + '〜' + max + '日）。');
  return raw;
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
    const result = await db.write(async (q) => {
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
    const b = only(await readJson(c), ['confirm', 'kinds']);
    if (b.confirm !== true) throw new HttpError(422, '保持ルールを実行するには confirm: true を指定してください。');
    let kinds: Kind[] = [...KINDS];
    if (b.kinds !== undefined) {
      if (!Array.isArray(b.kinds) || b.kinds.length === 0) throw new HttpError(422, '実行する対象を1つ以上指定してください。');
      for (const k of b.kinds) if (typeof k !== 'string' || !(KINDS as readonly string[]).includes(k)) throw new HttpError(422, '実行対象は leads / contacts / deals / syncedActivities のみです。');
      if (new Set(b.kinds).size !== b.kinds.length) throw new HttpError(422, '実行対象が重複しています。');
      kinds = b.kinds as Kind[];
    }
    const result = await db.write(async (q) => {
      const { policy } = await loadPolicy(q, ctx.tenantId);
      const counts = { leads: 0, contacts: 0, deals: 0, syncedActivities: 0 };
      if (kinds.includes('leads')) {
        counts.leads = (await q(`update rock.lead l set archived_at = now(), updated_at = now(), version = l.version + 1 where ${leadWhere} returning l.id`, [ctx.tenantId, policy.leadArchiveDays])).rowCount ?? 0;
      }
      if (kinds.includes('deals')) {
        counts.deals = (await q(`update rock.deal d set archived_at = now(), updated_at = now(), version = d.version + 1 where ${dealWhere} returning d.id`, [ctx.tenantId, policy.dealArchiveDays])).rowCount ?? 0;
      }
      if (kinds.includes('contacts')) {
        // Keep the contact row for deal history, but remove direct PII and custom values; mark anonymized_at so it is not processed again.
        counts.contacts = (await q(`update rock.contact c set name = '匿名化済み担当者', title = '', department = '', email = '', phone = '', mobile = '', custom = '{}'::jsonb, is_primary = false, anonymized_at = now(), updated_at = now(), version = c.version + 1 where ${contactWhere} returning c.id`, [ctx.tenantId, policy.contactAnonymizeDays])).rowCount ?? 0;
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
