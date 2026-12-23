import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError } from '../access.ts';
import { readJson } from '../http.ts';
import { only } from '../validation.ts';

// Widget registry mirrors apps/web/src/views/Insights.tsx. Layouts contain only placement metadata, never content or options.
const PAGE_WIDGETS: Record<string, string[]> = {
  insights: ['weekly-review', 'stage-aging', 'loss-reasons', 'activity-volume', 'owner-pipeline', 'forecast-bridge'],
};
export type DashboardWidgetLayout = { id: string; x: number; y: number; w: number; h: number };

function pageWidgets(page: string): string[] {
  const widgets = Object.prototype.hasOwnProperty.call(PAGE_WIDGETS, page) ? PAGE_WIDGETS[page] : undefined;
  if (!widgets) throw new HttpError(404, 'ダッシュボードが見つかりません。');
  return widgets;
}

function validateLayout(page: string, raw: unknown): DashboardWidgetLayout[] {
  const allowed = pageWidgets(page);
  if (!Array.isArray(raw) || raw.length !== allowed.length) throw new HttpError(422, 'レイアウトのウィジェット数が正しくありません。');
  const out: DashboardWidgetLayout[] = []; const seen = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new HttpError(422, 'レイアウトの形式が正しくありません。');
    const o = only(item, ['id', 'x', 'y', 'w', 'h']);
    if (typeof o.id !== 'string' || !allowed.includes(o.id)) throw new HttpError(422, '不明なウィジェットが含まれています。');
    if (seen.has(o.id)) throw new HttpError(422, '同じウィジェットが重複しています。');
    seen.add(o.id);
    const int = (v: unknown, min: number, max: number, label: string): number => {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new HttpError(422, label + 'が正しくありません。');
      return v;
    };
    const x = int(o.x, 0, 11, 'x'); const y = int(o.y, 0, 200, 'y'); const w = int(o.w, 1, 12, '幅'); const h = int(o.h, 1, 30, '高さ');
    if (x + w > 12) throw new HttpError(422, 'ウィジェットがグリッドの範囲を超えています。');
    out.push({ id: o.id, x, y, w, h });
  }
  if (seen.size !== allowed.length) throw new HttpError(422, 'すべてのウィジェットを配置してください。');
  return out;
}

async function view(q: Q, tenantId: string, userId: string, page: string) {
  pageWidgets(page);
  const row = (await q('select layout, version, updated_at from rock.dashboard_layout where tenant_id = $1 and user_id = $2 and page = $3', [tenantId, userId, page])).rows[0];
  return { page, layout: row?.layout ?? null, version: row?.version ?? 0, updatedAt: row?.updated_at ?? null };
}

export function mountDashboards(app: Hono<AppEnv>, db: Db): void {
  app.get('/dashboard-layouts/:page', async (c) => {
    const ctx = c.var.ctx; const page = c.req.param('page');
    return c.json(await db.read((q) => view(q, ctx.tenantId, ctx.userId, page)));
  });
  app.put('/dashboard-layouts/:page', async (c) => {
    const ctx = c.var.ctx; const page = c.req.param('page');
    const b = only(await readJson(c), ['layout', 'version']);
    if (typeof b.version !== 'number' || !Number.isInteger(b.version) || b.version < 0) throw new HttpError(422, 'versionが正しくありません。');
    const layout = validateLayout(page, b.layout); const expected = b.version;
    const saved = await db.write(async (q) => {
      // Serialize saves per dashboard even before the first row exists, so concurrent initial saves cannot both pass version=0.
      await q('select pg_advisory_xact_lock(hashtext($1))', ['dashboard_layout:' + ctx.tenantId + ':' + ctx.userId + ':' + page]);
      const cur = (await q('select version from rock.dashboard_layout where tenant_id = $1 and user_id = $2 and page = $3 for update', [ctx.tenantId, ctx.userId, page])).rows[0];
      const currentVersion = cur?.version ?? 0;
      if (currentVersion !== expected) throw new HttpError(409, 'レイアウトがほかの画面で更新されました。最新のレイアウトを読み直してください。');
      await q(
        `insert into rock.dashboard_layout (tenant_id, user_id, page, layout, version) values ($1,$2,$3,$4::jsonb,1)
         on conflict (tenant_id, user_id, page) do update set layout = excluded.layout, version = rock.dashboard_layout.version + 1, updated_at = now()`,
        [ctx.tenantId, ctx.userId, page, JSON.stringify(layout)]);
      return view(q, ctx.tenantId, ctx.userId, page);
    });
    return c.json(saved);
  });
}
