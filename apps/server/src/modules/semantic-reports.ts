// Phase D2: Cube-compatible semantic reporting layer (@cubejs-client/core types, MIT) & saved custom reports.
// Strict allowlists for cubes, measures, dimensions, and filters (zero raw SQL). Always enforces VISIBLE_DEALS,
// visible_users, tenant RLS, and AccessKit monetary field read permission.
import type { Query as CubeQuery } from '@cubejs-client/core';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, VISIBLE_DEALS, type Ctx } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { check } from '../authz.ts';
import { readJson, requireId } from '../http.ts';
import { oneOf, only, text } from '../validation.ts';
import { VISIBLE_TASK } from './tasks.ts';
import { readableDealEventKinds } from '../usecases.ts';

const CUBES = ['deals', 'quotes', 'quote_lines', 'tasks', 'activities'] as const;
type CubeName = (typeof CUBES)[number];
const CHART_TYPES = ['bar', 'line', 'pie', 'table', 'kpi'] as const;
const SCOPES = ['personal', 'team'] as const;
const REPORT_NOT_FOUND = 'カスタムレポートが見つかりません。';
const MAX_LIMIT = 500;

type MemberSpec = { sql: string; monetary?: boolean; numeric?: boolean };

const CUBE_MEASURES: Record<CubeName, Record<string, MemberSpec>> = {
  deals: {
    'deals.count': { sql: 'count(*)::int' },
    'deals.sum_amount': { sql: 'coalesce(sum(v.amount), 0)::bigint', monetary: true },
    'deals.avg_amount': { sql: 'coalesce(round(avg(v.amount)), 0)::bigint', monetary: true },
    'deals.weighted_amount': { sql: 'coalesce(sum(((v.amount * v.probability) + 50) / 100), 0)::bigint', monetary: true },
  },
  quotes: {
    'quotes.count': { sql: 'count(*)::int' },
    'quotes.sum_total': { sql: 'coalesce(sum(qt.total), 0)::bigint', monetary: true },
  },
  quote_lines: {
    'quote_lines.count': { sql: 'count(*)::int' },
    'quote_lines.sum_quantity': { sql: 'coalesce(sum(ql.quantity), 0)::bigint' },
    'quote_lines.sum_net_amount': { sql: 'coalesce(sum(ql.net_amount), 0)::bigint', monetary: true },
  },
  tasks: {
    'tasks.count': { sql: 'count(*)::int' },
  },
  activities: {
    'activities.count': { sql: 'count(*)::int' },
  },
};

const CUBE_DIMENSIONS: Record<CubeName, Record<string, MemberSpec>> = {
  deals: {
    'deals.stage': { sql: 'v.stage' },
    'deals.owner_name': { sql: 'v.owner_name' },
    'deals.account_name': { sql: 'v.account_name' },
    'deals.account_industry': { sql: "coalesce(nullif(acc.industry, ''), '未設定')" },
    'deals.close_month': { sql: "to_char(v.close_date, 'YYYY-MM')" },
  },
  quotes: {
    'quotes.status': { sql: 'qt.status' },
    'quotes.account_name': { sql: 'v.account_name' },
  },
  quote_lines: {
    'quote_lines.product_name': { sql: 'coalesce(pr.name, ql.description)' },
    'quote_lines.product_code': { sql: "coalesce(pr.code, '自由入力')" },
    'quote_lines.product_category': { sql: "coalesce(nullif(pr.category, ''), '未分類')" },
    'quote_lines.account_name': { sql: 'v.account_name' },
    'quote_lines.quote_status': { sql: 'qt.status' },
  },
  tasks: {
    'tasks.status': { sql: 't.status' },
    'tasks.priority': { sql: 't.priority' },
  },
  activities: {
    'activities.kind': { sql: 'e.kind' },
  },
};

const CUBE_FILTER_MEMBERS: Record<CubeName, Record<string, MemberSpec>> = {
  deals: {
    ...CUBE_DIMENSIONS.deals,
    'deals.amount': { sql: 'v.amount', monetary: true, numeric: true },
  },
  quotes: {
    ...CUBE_DIMENSIONS.quotes,
    'quotes.total': { sql: 'qt.total', monetary: true, numeric: true },
  },
  quote_lines: {
    ...CUBE_DIMENSIONS.quote_lines,
    'quote_lines.net_amount': { sql: 'ql.net_amount', monetary: true, numeric: true },
  },
  tasks: { ...CUBE_DIMENSIONS.tasks },
  activities: { ...CUBE_DIMENSIONS.activities },
};

type CompiledFilter = { member: string; operator: 'equals' | 'in' | 'gte' | 'lte'; values: string[] };
type NormalizedQuery = {
  cube: CubeName;
  measures: string[];
  dimensions: string[];
  filters: CompiledFilter[];
  limit: number;
};

function canReadMonetaryFields(ctx: Ctx): boolean {
  if (ctx.isAdmin) return true;
  const d = check(ctx, 'Deal', 'read');
  return Boolean(d.allow && d.fields.includes('amount'));
}

function validateSemanticQuery(cube: CubeName, rawQuery: unknown): NormalizedQuery {
  if (typeof rawQuery !== 'object' || rawQuery === null || Array.isArray(rawQuery)) {
    throw new HttpError(422, 'クエリ形式が正しくありません。', 'VALIDATION_ERROR');
  }
  const q = rawQuery as CubeQuery & Record<string, unknown>;
  const measuresAllowed = CUBE_MEASURES[cube];
  const dimsAllowed = CUBE_DIMENSIONS[cube];
  const filterAllowed = CUBE_FILTER_MEMBERS[cube];

  const measures = Array.isArray(q.measures) ? q.measures.map(String) : [];
  if (measures.length < 1 || measures.length > 6) {
    throw new HttpError(422, 'measures は1〜6件で指定してください。', 'VALIDATION_ERROR');
  }
  for (const m of measures) {
    if (!Object.hasOwn(measuresAllowed, m)) {
      throw new HttpError(422, `使用できない measure です: ${m}`, 'VALIDATION_ERROR');
    }
  }

  const dimensions = Array.isArray(q.dimensions) ? q.dimensions.map(String) : [];
  if (dimensions.length > 4) {
    throw new HttpError(422, 'dimensions は最大4件まで指定できます。', 'VALIDATION_ERROR');
  }
  for (const d of dimensions) {
    if (!Object.hasOwn(dimsAllowed, d)) {
      throw new HttpError(422, `使用できない dimension です: ${d}`, 'VALIDATION_ERROR');
    }
  }

  const rawFilters = Array.isArray(q.filters) ? q.filters : [];
  if (rawFilters.length > 10) {
    throw new HttpError(422, 'filters は最大10件まで指定できます。', 'VALIDATION_ERROR');
  }
  const filters: CompiledFilter[] = [];
  for (const rf of rawFilters) {
    if (typeof rf !== 'object' || rf === null || Array.isArray(rf)) {
      throw new HttpError(422, 'フィルタ形式が正しくありません。', 'VALIDATION_ERROR');
    }
    const f = rf as Record<string, unknown>;
    const member = String(f.member ?? '');
    const op = String(f.operator ?? '');
    if (!Object.hasOwn(filterAllowed, member)) {
      throw new HttpError(422, `使用できないフィルタ項目です: ${member}`, 'VALIDATION_ERROR');
    }
    if (op !== 'equals' && op !== 'in' && op !== 'gte' && op !== 'lte') {
      throw new HttpError(422, `使用できないフィルタ演算子です: ${op}`, 'VALIDATION_ERROR');
    }
    const vals = Array.isArray(f.values) ? f.values.map((x) => String(x).slice(0, 120)) : [];
    if (vals.length < 1 || vals.length > 20) {
      throw new HttpError(422, 'フィルタ values は1〜20件で指定してください。', 'VALIDATION_ERROR');
    }
    if (filterAllowed[member].numeric) {
      const checkVals = op === 'in' ? vals : [vals[0]];
      for (const v of checkVals) {
        if (!v.trim() || !Number.isFinite(Number(v))) {
          throw new HttpError(422, '数値フィルタには数値を指定してください。', 'VALIDATION_ERROR');
        }
      }
    }
    filters.push({ member, operator: op, values: vals });
  }

  const rawLimit = q.limit === undefined ? 100 : Number(q.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= MAX_LIMIT ? rawLimit : 100;
  return { cube, measures, dimensions, filters, limit };
}

function serializeQuery(nq: NormalizedQuery) {
  return { measures: nq.measures, dimensions: nq.dimensions, filters: nq.filters, limit: nq.limit };
}

function queryUsesMonetary(nq: NormalizedQuery): boolean {
  const mSpecs = CUBE_MEASURES[nq.cube];
  const fSpecs = CUBE_FILTER_MEMBERS[nq.cube];
  return nq.measures.some((m) => mSpecs[m]?.monetary) || nq.filters.some((f) => fSpecs[f.member]?.monetary);
}

async function runSemanticQuery(db: Db, ctx: Ctx, nq: NormalizedQuery) {
  if (queryUsesMonetary(nq) && !canReadMonetaryFields(ctx)) {
    await throwDenied(
      db,
      ctx,
      { action: 'semantic_report.query', objectType: 'custom_report', detail: { reason: 'NO_GRANT', cube: nq.cube, field: 'amount' } },
      new HttpError(403, '金額項目を含むレポートの実行権限がありません。', 'NO_GRANT'),
    );
  }

  const mSpecs = CUBE_MEASURES[nq.cube];
  const dSpecs = CUBE_DIMENSIONS[nq.cube];
  const fSpecs = CUBE_FILTER_MEMBERS[nq.cube];

  const selectParts: string[] = [];
  const groupParts: string[] = [];
  nq.dimensions.forEach((d, idx) => {
    selectParts.push(`${dSpecs[d].sql} as "d_${idx}"`);
    groupParts.push(String(idx + 1));
  });
  nq.measures.forEach((m, idx) => {
    selectParts.push(`${mSpecs[m].sql} as "m_${idx}"`);
  });

  const params: unknown[] = [ctx.tenantId, ctx.userId];
  const whereClauses: string[] = [];

  for (const f of nq.filters) {
    const spec = fSpecs[f.member];
    if (f.operator === 'equals') {
      params.push(spec.numeric ? Number(f.values[0]) : f.values[0]);
      whereClauses.push(`${spec.sql} = $${params.length}`);
    } else if (f.operator === 'in') {
      if (spec.numeric) {
        params.push(f.values.map((v) => Number(v)));
        whereClauses.push(`${spec.sql} = any($${params.length}::bigint[])`);
      } else {
        params.push(f.values);
        whereClauses.push(`${spec.sql} = any($${params.length}::text[])`);
      }
    } else if (f.operator === 'gte') {
      params.push(spec.numeric ? Number(f.values[0]) : f.values[0]);
      whereClauses.push(`${spec.sql} >= $${params.length}`);
    } else if (f.operator === 'lte') {
      params.push(spec.numeric ? Number(f.values[0]) : f.values[0]);
      whereClauses.push(`${spec.sql} <= $${params.length}`);
    }
  }

  let baseSql = '';
  let cte = '';
  if (nq.cube === 'deals') {
    cte = `with ${VISIBLE_DEALS} `;
    baseSql = 'from v left join rock.account acc on acc.id = v.account_id and acc.tenant_id = $1';
  } else if (nq.cube === 'quotes') {
    cte = `with ${VISIBLE_DEALS} `;
    baseSql = 'from rock.quote qt join v on v.id = qt.deal_id where qt.tenant_id = $1 and qt.archived_at is null';
  } else if (nq.cube === 'quote_lines') {
    cte = `with ${VISIBLE_DEALS} `;
    baseSql = 'from rock.quote_line ql join rock.quote qt on qt.id = ql.quote_id and qt.tenant_id = $1 join v on v.id = qt.deal_id left join rock.product pr on pr.id = ql.product_id and pr.tenant_id = $1 where ql.tenant_id = $1 and qt.archived_at is null';
  } else if (nq.cube === 'tasks') {
    baseSql = `from rock.task t where ${VISIBLE_TASK}`;
  } else {
    const allowedKinds = readableDealEventKinds(ctx).filter((k) => k !== 'management_note');
    params.push(allowedKinds);
    cte = `with ${VISIBLE_DEALS} `;
    baseSql = `from rock.deal_event e join v on v.id = e.deal_id where e.tenant_id = $1 and e.kind <> 'management_note' and e.kind = any($${params.length}::text[])`;
  }

  const whereSql = whereClauses.length
    ? (baseSql.includes(' where ') ? ` and ${whereClauses.join(' and ')}` : ` where ${whereClauses.join(' and ')}`)
    : '';
  const groupSql = groupParts.length ? ` group by ${groupParts.join(', ')} order by ${groupParts.join(', ')}` : '';
  params.push(nq.limit);
  const sql = `${cte}select ${selectParts.join(', ')} ${baseSql}${whereSql}${groupSql} limit $${params.length}`;

  const rows = await db.read(async (q: Q) => (await q(sql, params)).rows);
  const data = rows.map((row) => {
    const out: Record<string, string | number | null> = {};
    nq.dimensions.forEach((d, idx) => {
      out[d] = row[`d_${idx}`] == null ? null : String(row[`d_${idx}`]);
    });
    nq.measures.forEach((m, idx) => {
      out[m] = row[`m_${idx}`] == null ? 0 : Number(row[`m_${idx}`]);
    });
    return out;
  });
  return { cube: nq.cube, measures: nq.measures, dimensions: nq.dimensions, data };
}

function reportDto(r: Record<string, any>) {
  return {
    id: r.id,
    ownerId: r.owner_id,
    scope: r.scope,
    name: r.name,
    cubeName: r.cube_name,
    query: r.query_json ?? {},
    chartType: r.chart_type,
    scheduleCron: r.schedule_cron ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function mountSemanticReports(app: Hono<AppEnv>, db: Db): void {
  app.post('/reports/semantic/query', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['cube', 'query']);
    const cube = oneOf(b.cube, CUBES, 'データソース (cube)');
    const nq = validateSemanticQuery(cube, b.query);
    return c.json(await runSemanticQuery(db, ctx, nq));
  });

  app.get('/reports/custom', async (c) => {
    const ctx = c.var.ctx;
    const items = await db.read(async (q) => (await q(
      `select id, owner_id, scope, name, cube_name, query_json, chart_type, schedule_cron, created_at, updated_at
         from rock.custom_report
        where tenant_id = $1 and (owner_id = $2 or scope = 'team')
        order by updated_at desc, id desc`,
      [ctx.tenantId, ctx.userId],
    )).rows.map((r) => reportDto(r)));
    return c.json({ items });
  });

  app.post('/reports/custom', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['name', 'scope', 'cubeName', 'query', 'chartType', 'scheduleCron']);
    const name = text(b.name, 'レポート名', 80, true);
    const scope = oneOf(b.scope ?? 'personal', SCOPES, '公開範囲');
    if (scope === 'team' && !ctx.isAdmin && !(ctx.roles ?? []).includes('manager')) {
      await throwDenied(db, ctx, { action: 'custom_report.create', objectType: 'custom_report', detail: { reason: 'NO_GRANT', scope } }, new HttpError(403, 'チーム共有レポートの作成は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const cubeName = oneOf(b.cubeName, CUBES, 'データソース (cube)');
    const nq = validateSemanticQuery(cubeName, b.query);
    const chartType = oneOf(b.chartType ?? 'bar', CHART_TYPES, 'グラフ種別');
    const scheduleCron = b.scheduleCron === undefined || b.scheduleCron === null || b.scheduleCron === ''
      ? null
      : text(b.scheduleCron, '定期実行設定', 64, true);

    const saved = await db.write(async (q) => {
      const inserted = (await q(
        `insert into rock.custom_report (tenant_id, owner_id, scope, name, cube_name, query_json, chart_type, schedule_cron)
         values ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
         returning id, owner_id, scope, name, cube_name, query_json, chart_type, schedule_cron, created_at, updated_at`,
        [ctx.tenantId, ctx.userId, scope, name, cubeName, JSON.stringify(serializeQuery(nq)), chartType, scheduleCron],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'custom_report.create', objectType: 'custom_report', objectId: inserted.id, detail: { name, scope, cubeName } });
      return reportDto(inserted);
    });
    return c.json(saved, 201);
  });

  app.post('/reports/custom/:id/run', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), REPORT_NOT_FOUND);
    const rep = await db.read(async (q) => (await q(
      `select id, cube_name, query_json from rock.custom_report
        where id = $1 and tenant_id = $2 and (owner_id = $3 or scope = 'team')`,
      [id, ctx.tenantId, ctx.userId],
    )).rows[0]);
    if (!rep) throw new HttpError(404, REPORT_NOT_FOUND);
    const nq = validateSemanticQuery(rep.cube_name as CubeName, rep.query_json);
    return c.json(await runSemanticQuery(db, ctx, nq));
  });

  app.patch('/reports/custom/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), REPORT_NOT_FOUND);
    const b = only(await readJson(c), ['name', 'scope', 'query', 'chartType', 'scheduleCron']);
    const saved = await db.write(async (q) => {
      const cur = (await q(
        'select id, owner_id, scope, name, cube_name, query_json, chart_type, schedule_cron from rock.custom_report where id = $1 and tenant_id = $2 for update',
        [id, ctx.tenantId],
      )).rows[0];
      if (!cur) throw new HttpError(404, REPORT_NOT_FOUND);
      if (String(cur.owner_id) !== ctx.userId && !ctx.isAdmin) {
        throw new HttpError(403, '自分のレポート以外は編集できません。', 'NO_GRANT');
      }
      const nextName = b.name === undefined ? String(cur.name) : text(b.name, 'レポート名', 80, true);
      const nextScope = b.scope === undefined ? String(cur.scope) : oneOf(b.scope, SCOPES, '公開範囲');
      if (nextScope === 'team' && !ctx.isAdmin && !(ctx.roles ?? []).includes('manager')) {
        throw new HttpError(403, 'チーム共有への変更は上長以上の権限が必要です。', 'NO_GRANT');
      }
      const nextQuery = b.query === undefined ? cur.query_json : serializeQuery(validateSemanticQuery(cur.cube_name as CubeName, b.query));
      const nextChart = b.chartType === undefined ? String(cur.chart_type) : oneOf(b.chartType, CHART_TYPES, 'グラフ種別');
      const nextCron = b.scheduleCron === undefined
        ? (cur.schedule_cron ?? null)
        : (b.scheduleCron === null || b.scheduleCron === '' ? null : text(b.scheduleCron, '定期実行設定', 64, true));
      const updated = (await q(
        `update rock.custom_report
            set name = $2, scope = $3, query_json = $4::jsonb, chart_type = $5, schedule_cron = $6, updated_at = now()
          where id = $1 and tenant_id = $7
          returning id, owner_id, scope, name, cube_name, query_json, chart_type, schedule_cron, created_at, updated_at`,
        [id, nextName, nextScope, JSON.stringify(nextQuery), nextChart, nextCron, ctx.tenantId],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'custom_report.update', objectType: 'custom_report', objectId: id, detail: { name: nextName, scope: nextScope } });
      return reportDto(updated);
    });
    return c.json(saved);
  });

  app.delete('/reports/custom/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), REPORT_NOT_FOUND);
    await db.write(async (q) => {
      const cur = (await q('select owner_id from rock.custom_report where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
      if (!cur) throw new HttpError(404, REPORT_NOT_FOUND);
      if (String(cur.owner_id) !== ctx.userId && !ctx.isAdmin) {
        throw new HttpError(403, '自分のレポート以外は削除できません。', 'NO_GRANT');
      }
      await q('delete from rock.custom_report where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
      await recordAudit(q, ctx, { action: 'custom_report.delete', objectType: 'custom_report', objectId: id });
    });
    return c.json({ ok: true });
  });
}
