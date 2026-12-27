// Phase B4: Excel (.xlsx) export powered by ExcelJS (MIT).
// Enforces AccessKit export grants (with denied audit on 403), Layer-2 visibility + RLS,
// AccessKit projectRow field redaction (never exports unauthorized fields like management_note),
// and spreadsheet formula injection neutralization on all text cells.
import ExcelJS from 'exceljs';
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, VISIBLE_DEALS } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { assertAllowed, dealAccessValues, projectRow, type AccessType } from '../authz.ts';
import { oneOf } from '../validation.ts';
import { customFieldDefs, type CustomObjectType } from './admin.ts';

const ENTITIES = ['deals', 'accounts', 'contacts', 'leads', 'quotes'] as const;
type ExportEntity = (typeof ENTITIES)[number];

const ENTITY_META: Record<ExportEntity, { access: AccessType; label: string; customType?: CustomObjectType }> = {
  deals: { access: 'Deal', label: '商談', customType: 'deal' },
  accounts: { access: 'Account', label: '取引先', customType: 'account' },
  contacts: { access: 'Contact', label: '担当者', customType: 'contact' },
  leads: { access: 'Lead', label: 'リード', customType: 'lead' },
  quotes: { access: 'Quote', label: '見積' },
};

/** Prefixes formula-triggering leading characters with an apostrophe so Excel/Sheets never execute formulas. */
export function neutralizeExcelCell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? value : '';
  if (typeof value === 'boolean') return value;
  const s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) return `'${s}`;
  return s;
}

function jstDateStamp(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  return parts.replaceAll('-', '');
}

type ColumnSpec = { key: string; header: string; width: number };

export function mountXlsxExport(app: Hono<AppEnv>, db: Db): void {
  app.get('/export/xlsx', async (c) => {
    const ctx = c.var.ctx;
    const entity = oneOf(c.req.query('entity'), ENTITIES, '出力対象') as ExportEntity;
    const meta = ENTITY_META[entity];

    try {
      assertAllowed(ctx, meta.access, 'export');
    } catch (e) {
      if (e instanceof HttpError && e.status === 403) {
        await throwDenied(
          db, ctx,
          { action: 'export.xlsx', objectType: entity, detail: { reason: 'NO_GRANT', operation: 'export' } },
          new HttpError(403, 'Excel 出力は上長以上の権限が必要です。', 'NO_GRANT'),
        );
      }
      throw e;
    }

    const { columns, rows } = await db.read(async (q) => {
      const customDefs = meta.customType ? (await customFieldDefs(q, ctx.tenantId, meta.customType)).filter((d) => d.active) : [];
      const customCols: ColumnSpec[] = customDefs.map((d) => ({ key: `custom.${d.key}`, header: d.label, width: 18 }));

      if (entity === 'deals') {
        const rawRows = (await q(
          `with ${VISIBLE_DEALS}
           select id, name, account_name, owner_name, stage, amount, close_date, next_step,
                  lost_reason, management_note, primary_contact_id, owner_id, account_id, custom, version, tenant_id
             from v order by close_date asc, id asc`,
          [ctx.tenantId, ctx.userId],
        )).rows;
        const projected = rawRows.map((r) => {
          const dto = projectRow(ctx, 'Deal', { id: r.id, version: r.version, tenant_id: r.tenant_id ?? ctx.tenantId }, dealAccessValues(r));
          if (!dto) return null;
          const out: Record<string, unknown> = {
            name: dto.name, account_name: r.account_name, owner_name: r.owner_name,
            stage: dto.stage, amount: dto.amount !== undefined ? Number(dto.amount) : undefined,
            close_date: dto.close_date, next_step: dto.next_step, lost_reason: dto.lost_reason,
          };
          if (dto.management_note !== undefined) out.management_note = dto.management_note;
          for (const d of customDefs) out[`custom.${d.key}`] = (r.custom ?? {})[d.key] ?? '';
          return out;
        }).filter(Boolean) as Record<string, unknown>[];
        const hasMgmtNote = projected.some((p) => 'management_note' in p);
        const cols: ColumnSpec[] = [
          { key: 'name', header: '商談名', width: 28 },
          { key: 'account_name', header: '取引先名', width: 24 },
          { key: 'owner_name', header: '担当者', width: 16 },
          { key: 'stage', header: 'ステージ', width: 14 },
          { key: 'amount', header: '金額（円）', width: 16 },
          { key: 'close_date', header: '完了予定日', width: 14 },
          { key: 'next_step', header: '次の一手', width: 28 },
          { key: 'lost_reason', header: '失注理由', width: 22 },
          ...(hasMgmtNote ? [{ key: 'management_note', header: '上長メモ', width: 26 }] : []),
          ...customCols,
        ];
        return { columns: cols, rows: projected };
      }

      if (entity === 'accounts') {
        const rawRows = (await q(
          `select a.id, a.name, a.industry, a.website, a.phone, a.address, a.description, a.owner_id, u.name as owner_name, a.custom, a.version, a.tenant_id
             from rock.account a join rock.app_user u on u.id = a.owner_id and u.tenant_id = a.tenant_id
            where a.tenant_id = $1 and a.archived_at is null order by a.name asc, a.id asc`,
          [ctx.tenantId],
        )).rows;
        const rows = rawRows.map((r) => {
          const out: Record<string, unknown> = {
            name: r.name, industry: r.industry, website: r.website, phone: r.phone,
            address: r.address, description: r.description, owner_name: r.owner_name,
          };
          for (const d of customDefs) out[`custom.${d.key}`] = (r.custom ?? {})[d.key] ?? '';
          return out;
        });
        const cols: ColumnSpec[] = [
          { key: 'name', header: '取引先名', width: 28 },
          { key: 'industry', header: '業種', width: 16 },
          { key: 'owner_name', header: '担当者', width: 16 },
          { key: 'website', header: 'Webサイト', width: 24 },
          { key: 'phone', header: '電話番号', width: 16 },
          { key: 'address', header: '所在地', width: 28 },
          { key: 'description', header: '説明', width: 32 },
          ...customCols,
        ];
        return { columns: cols, rows };
      }

      if (entity === 'contacts') {
        const rawRows = (await q(
          `select c.id, c.account_id, a.name as account_name, c.owner_id, u.name as owner_name, c.name, c.title, c.department, c.email, c.phone, c.mobile, c.is_primary, c.custom, c.version, c.tenant_id
             from rock.contact c
             join rock.account a on a.id = c.account_id and a.tenant_id = c.tenant_id
             join rock.app_user u on u.id = c.owner_id and u.tenant_id = c.tenant_id
            where c.tenant_id = $1 and c.archived_at is null and c.owner_id in (select user_id from rock.visible_users($1, $2))
            order by a.name asc, c.name asc, c.id asc`,
          [ctx.tenantId, ctx.userId],
        )).rows;
        const rows = rawRows.map((r) => {
          const dto = projectRow(ctx, 'Contact', { id: r.id, version: r.version, tenant_id: r.tenant_id ?? ctx.tenantId }, {
            id: String(r.id), account_id: String(r.account_id), name: String(r.name),
            title: String(r.title ?? ''), department: String(r.department ?? ''), email: String(r.email ?? ''),
            phone: String(r.phone ?? ''), mobile: String(r.mobile ?? ''), is_primary: Boolean(r.is_primary), owner_id: String(r.owner_id),
          });
          if (!dto) return null;
          const out: Record<string, unknown> = {
            name: dto.name, account_name: r.account_name, title: dto.title, department: dto.department,
            email: dto.email, phone: dto.phone, mobile: dto.mobile, is_primary: Boolean(dto.is_primary), owner_name: r.owner_name,
          };
          for (const d of customDefs) out[`custom.${d.key}`] = (r.custom ?? {})[d.key] ?? '';
          return out;
        }).filter(Boolean) as Record<string, unknown>[];
        const cols: ColumnSpec[] = [
          { key: 'name', header: '氏名', width: 20 },
          { key: 'account_name', header: '取引先名', width: 24 },
          { key: 'department', header: '部署', width: 18 },
          { key: 'title', header: '役職', width: 16 },
          { key: 'email', header: 'メール', width: 26 },
          { key: 'phone', header: '電話番号', width: 16 },
          { key: 'mobile', header: '携帯電話', width: 16 },
          { key: 'is_primary', header: '主担当', width: 10 },
          { key: 'owner_name', header: '担当者', width: 16 },
          ...customCols,
        ];
        return { columns: cols, rows };
      }

      if (entity === 'leads') {
        const rawRows = (await q(
          `select l.company_name, l.contact_name, l.title, l.email, l.phone, l.source, l.status, l.estimated_amount, l.notes, u.name as owner_name, l.custom
             from rock.lead l join rock.app_user u on u.id = l.owner_id and u.tenant_id = l.tenant_id
            where l.tenant_id = $1 and l.archived_at is null and l.owner_id in (select user_id from rock.visible_users($1, $2))
            order by l.touched_at desc, l.id asc`,
          [ctx.tenantId, ctx.userId],
        )).rows;
        const rows = rawRows.map((r) => {
          const out: Record<string, unknown> = {
            company_name: r.company_name, contact_name: r.contact_name, title: r.title, email: r.email,
            phone: r.phone, source: r.source, status: r.status, estimated_amount: Number(r.estimated_amount ?? 0),
            notes: r.notes, owner_name: r.owner_name,
          };
          for (const d of customDefs) out[`custom.${d.key}`] = (r.custom ?? {})[d.key] ?? '';
          return out;
        });
        const cols: ColumnSpec[] = [
          { key: 'company_name', header: '会社名', width: 24 },
          { key: 'contact_name', header: '担当者名', width: 18 },
          { key: 'title', header: '役職', width: 16 },
          { key: 'email', header: 'メール', width: 26 },
          { key: 'phone', header: '電話', width: 16 },
          { key: 'source', header: '流入元', width: 14 },
          { key: 'status', header: '状態', width: 14 },
          { key: 'estimated_amount', header: '見込金額（円）', width: 16 },
          { key: 'owner_name', header: '担当者', width: 16 },
          { key: 'notes', header: 'メモ', width: 28 },
          ...customCols,
        ];
        return { columns: cols, rows };
      }

      // quotes
      const rawRows = (await q(
        `with ${VISIBLE_DEALS}
         select q.quote_number, q.title, v.name as deal_name, v.owner_name, q.status, q.valid_until,
                q.subtotal, q.discount_total, q.total, q.tax_total, q.grand_total, q.is_adopted
           from rock.quote q join v on v.id = q.deal_id
          where q.tenant_id = $1 and q.archived_at is null
          order by q.created_at desc, q.id desc`,
        [ctx.tenantId, ctx.userId],
      )).rows;
      const rows = rawRows.map((r) => ({
        quote_number: r.quote_number, title: r.title, deal_name: r.deal_name, owner_name: r.owner_name,
        status: r.status, valid_until: r.valid_until ?? '', subtotal: Number(r.subtotal ?? 0),
        discount_total: Number(r.discount_total ?? 0), total: Number(r.total ?? 0),
        tax_total: Number(r.tax_total ?? 0), grand_total: Number(r.grand_total ?? 0), is_adopted: Boolean(r.is_adopted),
      }));
      const cols: ColumnSpec[] = [
        { key: 'quote_number', header: '見積番号', width: 18 },
        { key: 'title', header: '件名', width: 26 },
        { key: 'deal_name', header: '商談名', width: 26 },
        { key: 'owner_name', header: '担当者', width: 16 },
        { key: 'status', header: '状態', width: 14 },
        { key: 'valid_until', header: '有効期限', width: 14 },
        { key: 'subtotal', header: '定価小計（円）', width: 16 },
        { key: 'discount_total', header: '値引き（円）', width: 14 },
        { key: 'total', header: '税抜合計（円）', width: 16 },
        { key: 'tax_total', header: '消費税（円）', width: 14 },
        { key: 'grand_total', header: '税込合計（円）', width: 16 },
        { key: 'is_adopted', header: '採用見積', width: 10 },
      ];
      return { columns: cols, rows };
    });

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Rock CRM';
    wb.created = new Date();

    const sheet = wb.addWorksheet(meta.label);
    sheet.columns = columns.map((col) => ({ key: col.key, header: col.header, width: col.width }));
    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } };
    for (const r of rows) {
      const rec = r as Record<string, unknown>;
      const safeRow: Record<string, string | number | boolean | null> = {};
      for (const col of columns) safeRow[col.key] = neutralizeExcelCell(rec[col.key]);
      sheet.addRow(safeRow);
    }
    if (columns.length > 0) {
      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: Math.max(1, rows.length + 1), column: columns.length },
      };
    }

    const summary = wb.addWorksheet('概要');
    summary.columns = [{ key: 'k', header: '項目', width: 20 }, { key: 'v', header: '値', width: 32 }];
    summary.getRow(1).font = { bold: true };
    summary.addRow({ k: '出力対象', v: meta.label });
    summary.addRow({ k: '件数', v: rows.length });
    summary.addRow({ k: '出力日時 (JST)', v: new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' }) });

    const buffer = await wb.xlsx.writeBuffer();
    await db.write((q) => recordAudit(q, ctx, {
      action: 'export.xlsx',
      objectType: entity,
      detail: { rowCount: rows.length },
    }));

    const fileName = `rock-${entity}-${jstDateStamp()}.xlsx`;
    return new Response(Buffer.from(buffer), {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${fileName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  });
}
