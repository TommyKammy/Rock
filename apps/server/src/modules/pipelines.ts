// Phase C1: Multi-pipeline, configurable stages, and Exit Criteria enforcement on stage transitions.
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, type Ctx } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { readJson, requireId } from '../http.ts';
import { bool, oneOf, only, text } from '../validation.ts';
import { customFieldDefs } from './admin.ts';

const STAGE_CATEGORIES = ['open', 'won', 'lost'] as const;
const STAGE_KEYS = ['contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost'] as const;
const EXIT_REQUIRED_FIELDS = new Set(['amount', 'close_date', 'next_step', 'next_step_due_date', 'primary_contact_id', 'lost_reason']);
const CUSTOM_KEY_RE = /^custom\.([a-z][a-z0-9_]{0,39})$/;
const NOT_FOUND = 'パイプラインが見つかりません。';

export type StageExitCriteria = { requiredFields?: string[]; minAmount?: number };

function requirePipelineAdmin(ctx: Ctx): boolean {
  const roles = ctx.roles ?? [];
  return Boolean(ctx.isAdmin || roles.includes('manager'));
}

async function normalizeExitCriteria(q: Q, tenantId: string, raw: unknown): Promise<StageExitCriteria> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(422, 'Exit Criteria の形式が正しくありません。', 'VALIDATION_ERROR');
  }
  const obj = only(raw, ['requiredFields', 'minAmount']);
  const out: StageExitCriteria = {};
  if (obj.requiredFields !== undefined) {
    if (!Array.isArray(obj.requiredFields) || obj.requiredFields.length > 20) {
      throw new HttpError(422, 'requiredFields は最大20件の配列で指定してください。', 'VALIDATION_ERROR');
    }
    const defs = new Set((await customFieldDefs(q, tenantId, 'deal')).filter((d) => d.active).map((d) => d.key));
    const fields: string[] = [];
    for (const f of obj.requiredFields) {
      if (typeof f !== 'string') throw new HttpError(422, '必須項目名が正しくありません。', 'VALIDATION_ERROR');
      const cm = CUSTOM_KEY_RE.exec(f);
      if (EXIT_REQUIRED_FIELDS.has(f) || (cm && defs.has(cm[1]))) {
        fields.push(f);
      } else {
        throw new HttpError(422, `使用できない必須項目です: ${f}`, 'VALIDATION_ERROR');
      }
    }
    out.requiredFields = [...new Set(fields)];
  }
  if (obj.minAmount !== undefined) {
    if (typeof obj.minAmount !== 'number' || !Number.isInteger(obj.minAmount) || obj.minAmount < 0 || obj.minAmount > 100_000_000_000) {
      throw new HttpError(422, 'minAmount は0以上の整数で指定してください。', 'VALIDATION_ERROR');
    }
    out.minAmount = obj.minAmount;
  }
  return out;
}

async function normalizeStages(q: Q, tenantId: string, raw: unknown) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 12) {
    throw new HttpError(422, 'ステージは1〜12件で指定してください。', 'VALIDATION_ERROR');
  }
  const seen = new Set<string>();
  const stages = [];
  for (let i = 0; i < raw.length; i += 1) {
    const s = only(raw[i], ['key', 'label', 'category', 'probability', 'stallDays', 'sort', 'exitCriteria']);
    const key = oneOf(s.key, STAGE_KEYS, 'ステージキー');
    if (seen.has(key)) throw new HttpError(422, `ステージキーが重複しています: ${key}`, 'VALIDATION_ERROR');
    seen.add(key);
    const label = text(s.label, 'ステージ名', 40);
    const category = oneOf(s.category, STAGE_CATEGORIES, 'カテゴリ');
    if (typeof s.probability !== 'number' || !Number.isInteger(s.probability) || s.probability < 0 || s.probability > 100) {
      throw new HttpError(422, '確率は0〜100の整数で指定してください。', 'VALIDATION_ERROR');
    }
    const prob = s.probability;
    if (key === 'won' && (category !== 'won' || prob !== 100)) {
      throw new HttpError(422, '受注（won）ステージはカテゴリ won・確率 100% 固定である必要があります。', 'VALIDATION_ERROR');
    }
    if (key === 'lost' && (category !== 'lost' || prob !== 0)) {
      throw new HttpError(422, '失注（lost）ステージはカテゴリ lost・確率 0% 固定である必要があります。', 'VALIDATION_ERROR');
    }
    if (key !== 'won' && key !== 'lost' && category !== 'open') {
      throw new HttpError(422, `進行中ステージ（${key}）のカテゴリは open である必要があります。`, 'VALIDATION_ERROR');
    }
    if (s.stallDays !== undefined && (typeof s.stallDays !== 'number' || !Number.isInteger(s.stallDays) || s.stallDays < 1 || s.stallDays > 365)) {
      throw new HttpError(422, '停滞日数は1〜365の整数で指定してください。', 'VALIDATION_ERROR');
    }
    const stallDays = s.stallDays === undefined ? 14 : s.stallDays;
    if (s.sort !== undefined && (typeof s.sort !== 'number' || !Number.isInteger(s.sort) || s.sort < 0 || s.sort > 1000)) {
      throw new HttpError(422, '並び順は0〜1000の整数で指定してください。', 'VALIDATION_ERROR');
    }
    const sort = s.sort === undefined ? i : s.sort;
    const exitCriteria = await normalizeExitCriteria(q, tenantId, s.exitCriteria);
    stages.push({ key, label, category, probability: prob, stallDays, sort, exitCriteria });
  }
  if (!stages.some((s) => s.category === 'open')) {
    throw new HttpError(422, '進行中（open）カテゴリのステージを1つ以上含めてください。', 'VALIDATION_ERROR');
  }
  return stages;
}

function stageDto(r: Record<string, any>) {
  return {
    id: r.id,
    key: r.key,
    label: r.label,
    category: r.category,
    probability: Number(r.probability),
    stallDays: Number(r.stall_days),
    sort: Number(r.sort),
    exitCriteria: r.exit_criteria ?? {},
  };
}

function pipelineDto(p: Record<string, any>, stages: Record<string, any>[]) {
  return {
    id: p.id,
    name: p.name,
    isDefault: Boolean(p.is_default),
    stages: stages.map(stageDto),
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

/**
 * Enforces configured stage Exit Criteria when a deal linked to a pipeline changes stage.
 * Legacy deals with pipeline_id = NULL are unaffected (100% backwards-compatible).
 */
export async function assertStageExitCriteria(
  q: Q,
  tenantId: string,
  pipelineId: string | null | undefined,
  nextStage: string,
  deal: Record<string, any>,
): Promise<void> {
  if (!pipelineId) return;
  // Lock pipeline row FOR SHARE so concurrent stage removals (FOR UPDATE in PATCH /pipelines/:id) serialize cleanly.
  // Allow archived pipelines here so existing deals attached to an archived pipeline can still transition stages (new deals reject archived pipelines in createDeal).
  const pipe = (await q(
    'select 1 from rock.pipeline where id = $1 and tenant_id = $2 for share',
    [pipelineId, tenantId],
  )).rows[0];
  if (!pipe) {
    throw new HttpError(422, '指定されたパイプラインが見つかりません。', 'PIPELINE_NOT_FOUND');
  }
  const st = (await q(
    'select exit_criteria, label from rock.pipeline_stage where tenant_id = $1 and pipeline_id = $2 and key = $3',
    [tenantId, pipelineId, nextStage],
  )).rows[0];
  if (!st) {
    throw new HttpError(422, `このパイプラインに未定義のステージです: ${nextStage}`, 'STAGE_NOT_IN_PIPELINE');
  }
  if (!st.exit_criteria || typeof st.exit_criteria !== 'object') return;
  const criteria = st.exit_criteria as StageExitCriteria;
  const missing: string[] = [];

  if (Array.isArray(criteria.requiredFields)) {
    const custom = (deal.custom && typeof deal.custom === 'object' ? deal.custom : {}) as Record<string, unknown>;
    for (const f of criteria.requiredFields) {
      if (f.startsWith('custom.')) {
        const val = custom[f.slice(7)];
        if (val === undefined || val === null || String(val).trim() === '') missing.push(f);
      } else {
        const val = deal[f];
        if (val === undefined || val === null || String(val).trim() === '') missing.push(f);
        if (f === 'amount' && Number(val ?? 0) <= 0 && !missing.includes(f)) missing.push(f);
      }
    }
  }
  if (typeof criteria.minAmount === 'number' && Number(deal.amount ?? 0) < criteria.minAmount) {
    missing.push(`amount>=${criteria.minAmount}`);
  }
  if (missing.length > 0) {
    throw new HttpError(422, `ステージ「${st.label}」への移行条件を満たしていません: ${missing.join(', ')}`, 'EXIT_CRITERIA_NOT_MET');
  }
}

export function mountPipelines(app: Hono<AppEnv>, db: Db): void {
  app.get('/pipelines', async (c) => {
    const ctx = c.var.ctx;
    const items = await db.read(async (q) => {
      const pipelines = (await q(
        'select id, name, is_default, created_at, updated_at from rock.pipeline where tenant_id = $1 and archived_at is null order by is_default desc, name asc, id asc',
        [ctx.tenantId],
      )).rows;
      if (!pipelines.length) return [];
      const ids = pipelines.map((p) => String(p.id));
      const allStages = (await q(
        `select id, pipeline_id, key, label, category, probability, stall_days, sort, exit_criteria
           from rock.pipeline_stage where tenant_id = $1 and pipeline_id = any($2::uuid[]) order by sort asc, key asc`,
        [ctx.tenantId, ids],
      )).rows;
      const byPipe = new Map<string, Record<string, any>[]>();
      for (const s of allStages) {
        const pid = String(s.pipeline_id);
        const list = byPipe.get(pid) ?? [];
        list.push(s);
        byPipe.set(pid, list);
      }
      return pipelines.map((p) => pipelineDto(p, byPipe.get(String(p.id)) ?? []));
    });
    return c.json({ items });
  });

  app.post('/pipelines', async (c) => {
    const ctx = c.var.ctx;
    if (!requirePipelineAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'pipeline.create', objectType: 'pipeline', detail: { reason: 'NO_GRANT' } }, new HttpError(403, 'パイプラインの作成は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const b = only(await readJson(c), ['name', 'isDefault', 'stages']);
    const name = text(b.name, 'パイプライン名', 80);
    const isDefault = b.isDefault === undefined ? false : bool(b.isDefault, '既定');

    const created = await db.write(async (q) => {
      const stages = await normalizeStages(q, ctx.tenantId, b.stages);
      if (isDefault) {
        await q('update rock.pipeline set is_default = false, updated_at = now() where tenant_id = $1 and is_default and archived_at is null', [ctx.tenantId]);
      }
      const p = (await q(
        'insert into rock.pipeline (tenant_id, name, is_default) values ($1, $2, $3) returning id, name, is_default, created_at, updated_at',
        [ctx.tenantId, name, isDefault],
      )).rows[0];
      const insertedStages = [];
      for (const s of stages) {
        const st = (await q(
          `insert into rock.pipeline_stage (tenant_id, pipeline_id, key, label, category, probability, stall_days, sort, exit_criteria)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
           returning id, pipeline_id, key, label, category, probability, stall_days, sort, exit_criteria`,
          [ctx.tenantId, p.id, s.key, s.label, s.category, s.probability, s.stallDays, s.sort, JSON.stringify(s.exitCriteria)],
        )).rows[0];
        insertedStages.push(st);
      }
      await recordAudit(q, ctx, { action: 'pipeline.create', objectType: 'pipeline', objectId: p.id, detail: { name, isDefault, stageCount: insertedStages.length } });
      return pipelineDto(p, insertedStages);
    });
    return c.json(created, 201);
  });

  app.patch('/pipelines/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), NOT_FOUND);
    if (!requirePipelineAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'pipeline.update', objectType: 'pipeline', objectId: id, detail: { reason: 'NO_GRANT' } }, new HttpError(403, 'パイプラインの変更は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const b = only(await readJson(c), ['name', 'isDefault', 'stages']);

    const updated = await db.write(async (q) => {
      const cur = (await q('select id, name, is_default, created_at, updated_at from rock.pipeline where id = $1 and tenant_id = $2 and archived_at is null for update', [id, ctx.tenantId])).rows[0];
      if (!cur) throw new HttpError(404, NOT_FOUND);
      const nextName = b.name === undefined ? cur.name : text(b.name, 'パイプライン名', 80);
      const nextDefault = b.isDefault === undefined ? Boolean(cur.is_default) : bool(b.isDefault, '既定');
      if (nextDefault && !cur.is_default) {
        await q('update rock.pipeline set is_default = false, updated_at = now() where tenant_id = $1 and is_default and archived_at is null and id <> $2', [ctx.tenantId, id]);
      }
      const p = (await q(
        'update rock.pipeline set name = $2, is_default = $3, updated_at = now() where id = $1 and tenant_id = $4 returning id, name, is_default, created_at, updated_at',
        [id, nextName, nextDefault, ctx.tenantId],
      )).rows[0];

      let stagesOut: Record<string, any>[];
      if (b.stages !== undefined) {
        const stages = await normalizeStages(q, ctx.tenantId, b.stages);
        const nextKeys = stages.map((s) => s.key);
        const inUse = (await q(
          `select stage, count(*)::int as cnt
             from rock.deal
            where tenant_id = $1 and pipeline_id = $2 and archived_at is null
              and not (stage = any($3::text[]))
            group by stage
            order by stage`,
          [ctx.tenantId, id, nextKeys],
        )).rows;
        if (inUse.length > 0) {
          const summary = inUse.map((r) => `${r.stage}（${r.cnt}件）`).join('、');
          throw new HttpError(409, `進行中または既存の商談が使用しているステージは除外できません: ${summary}`, 'STAGE_IN_USE');
        }
        await q('delete from rock.pipeline_stage where tenant_id = $1 and pipeline_id = $2', [ctx.tenantId, id]);
        stagesOut = [];
        for (const s of stages) {
          const st = (await q(
            `insert into rock.pipeline_stage (tenant_id, pipeline_id, key, label, category, probability, stall_days, sort, exit_criteria)
             values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
             returning id, pipeline_id, key, label, category, probability, stall_days, sort, exit_criteria`,
            [ctx.tenantId, id, s.key, s.label, s.category, s.probability, s.stallDays, s.sort, JSON.stringify(s.exitCriteria)],
          )).rows[0];
          stagesOut.push(st);
        }
      } else {
        stagesOut = (await q(
          'select id, pipeline_id, key, label, category, probability, stall_days, sort, exit_criteria from rock.pipeline_stage where tenant_id = $1 and pipeline_id = $2 order by sort asc, key asc',
          [ctx.tenantId, id],
        )).rows;
      }
      await recordAudit(q, ctx, { action: 'pipeline.update', objectType: 'pipeline', objectId: id, detail: { name: nextName, isDefault: nextDefault } });
      return pipelineDto(p, stagesOut);
    });
    return c.json(updated);
  });

  app.delete('/pipelines/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), NOT_FOUND);
    if (!requirePipelineAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'pipeline.archive', objectType: 'pipeline', objectId: id, detail: { reason: 'NO_GRANT' } }, new HttpError(403, 'パイプラインのアーカイブは上長以上の権限が必要です。', 'NO_GRANT'));
    }
    await db.write(async (q) => {
      const r = await q('update rock.pipeline set archived_at = now(), is_default = false, updated_at = now() where id = $1 and tenant_id = $2 and archived_at is null returning id', [id, ctx.tenantId]);
      if (!r.rowCount) throw new HttpError(404, NOT_FOUND);
      await recordAudit(q, ctx, { action: 'pipeline.archive', objectType: 'pipeline', objectId: id });
    });
    return c.json({ ok: true });
  });
}
