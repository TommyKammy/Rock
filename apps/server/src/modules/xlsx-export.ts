// Phase B4: Excel (.xlsx) export powered by ExcelJS (MIT).
// Enforces AccessKit export grants (with denied audit on 403), Layer-2 visibility + RLS,
// AccessKit projectRow field redaction across ALL 5 entities (incl. related-ID gating),
// row cap (10,000), and spreadsheet formula injection neutralization on headers and data cells.
import ExcelJS from 'exceljs';
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, VISIBLE_DEALS, ownerVisiblePredicate } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { assertAllowed, check, dealAccessValues, projectRow, type AccessType } from '../authz.ts';
import { oneOf } from '../validation.ts';
import { customFieldDefs, type CustomObjectType } from './admin.ts';

const ENTITIES = ['deals', 'accounts', 'contacts', 'leads', 'quotes'] as const;
type ExportEntity = (typeof ENTITIES)[number];
const MAX_EXPORT_ROWS = 10_000;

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

function assertWithinRowLimit(count: number, paged: boolean): void {
  if (!paged && count > MAX_EXPORT_ROWS) {
    throw new HttpError(422, `出力件数が上限（${MAX_EXPORT_ROWS.toLocaleString('en-US')}件）を超えています。page=1&pageSize=10000 のように分割出力してください。`, 'EXPORT_TOO_LARGE');
  }
}

export function mountXlsxExport(app: Hono<AppEnv>, db: Db): void {
  app.get('/export/xlsx', async (c) => {
    const ctx = c.var.ctx;
    const entity = oneOf(c.req.query('entity'), ENTITIES, '出力対象') as ExportEntity;
    const meta = ENTITY_META[entity];
    const rawPage = c.req.query('page');
    const rawPageSize = c.req.query('pageSize');
    const paged = rawPage !== undefined || rawPageSize !== undefined;
    const pageNum = rawPage === undefined ? 1 : Number(rawPage);
    const pageSizeNum = rawPageSize === undefined ? MAX_EXPORT_ROWS : Number(rawPageSize);
    const page = Number.isInteger(pageNum) && pageNum >= 1 ? Math.min(pageNum, 1000) : 1;
    const pageSize = Number.isInteger(pageSizeNum) && pageSizeNum >= 1 ? Math.min(pageSizeNum, MAX_EXPORT_ROWS) : MAX_EXPORT_ROWS;
    const limitVal = paged ? pageSize : MAX_EXPORT_ROWS + 1;
    const offsetVal = paged ? (page - 1) * pageSize : 0;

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

    const readFields = new Set(check(ctx, meta.access, 'read').fields);

    const { columns, rows } = await db.read(async (q) => {
      const customDefs = meta.customType ? (await customFieldDefs(q, ctx.tenantId, meta.customType)).filter((d) => d.active) : [];
      const customCols: ColumnSpec[] = customDefs.map((d) => ({ key: `custom.${d.key}`, header: String(neutralizeExcelCell(d.label)), width: 18 }));

      if (entity === 'deals') {
        const rawRows = (await q(
          `with ${VISIBLE_DEALS}
           select id, name, account_name, owner_name, stage, amount, close_date, next_step,
                  lost_reason, management_note, primary_contact_id, owner_id, account_id, custom, version, tenant_id
             from v order by close_date asc, id asc limit $3 offset $4`,
          [ctx.tenantId, ctx.userId, limitVal, offsetVal],
        )).rows;
        assertWithinRowLimit(rawRows.length, paged);
        const projected = rawRows.map((r) => {
          const dto = projectRow(ctx, 'Deal', { id: r.id, version: r.version, tenant_id: r.tenant_id ?? ctx.tenantId }, dealAccessValues(r));
          if (!dto) return null;
          const out: Record<string, unknown> = {
            name: dto.name,
            ...(dto.account_id !== undefined ? { account_name: r.account_name } : {}),
            ...(dto.owner_id !== undefined ? { owner_name: r.owner_name } : {}),
            stage: dto.stage,
            amount: dto.amount !== undefined ? Number(dto.amount) : undefined,
            close_date: dto.close_date,
            ...(dto.next_step !== undefined ? { next_step: dto.next_step } : {}),
            ...(dto.lost_reason !== undefined ? { lost_reason: dto.lost_reason } : {}),
            ...(dto.management_note !== undefined ? { management_note: dto.management_note } : {}),
          };
          for (const d of customDefs) out[`custom.${d.key}`] = (r.custom ?? {})[d.key] ?? '';
          return out;
        }).filter(Boolean) as Record<string, unknown>[];
        const cols: ColumnSpec[] = [
          { key: 'name', header: '商談名', width: 28 },
          ...(readFields.has('account_id') ? [{ key: 'account_name', header: '取引先名', width: 24 }] : []),
          ...(readFields.has('owner_id') ? [{ key: 'owner_name', header: '担当者', width: 16 }] : []),
          { key: 'stage', header: 'ステージ', width: 14 },
          ...(readFields.has('amount') ? [{ key: 'amount', header: '金額（円）', width: 16 }] : []),
          { key: 'close_date', header: '完了予定日', width: 14 },
          ...(readFields.has('next_step') ? [{ key: 'next_step', header: '次の一手', width: 28 }] : []),
          ...(readFields.has('lost_reason') ? [{ key: 'lost_reason', header: '失注理由', width: 22 }] : []),
          ...(readFields.has('management_note') ? [{ key: 'management_note', header: '上長メモ', width: 26 }] : []),
          ...customCols,
        ];
        return { columns: cols, rows: projected };
      }

      if (entity === 'accounts') {
        const rawRows = (await q(
          `select a.id, a.name, a.industry, a.website, a.phone, a.address, a.description, a.owner_id, u.name as owner_name, a.custom, a.version, a.tenant_id
             from rock.account a join rock.app_user u on u.id = a.owner_id and u.tenant_id = a.tenant_id
            where a.tenant_id = $1 and a.archived_at is null order by a.name asc, a.id asc limit $2 offset $3`,
          [ctx.tenantId, limitVal, offsetVal],
        )).rows;
        assertWithinRowLimit(rawRows.length, paged);
        const projected = rawRows.map((r) => {
          const dto = projectRow(ctx, 'Account', { id: r.id, version: r.version, tenant_id: r.tenant_id ?? ctx.tenantId }, {
            id: String(r.id), name: String(r.name), industry: String(r.industry ?? ''), website: String(r.website ?? ''),
            phone: String(r.phone ?? ''), address: String(r.address ?? ''), description: String(r.description ?? ''), owner_id: String(r.owner_id),
          });
          if (!dto) return null;
          const out: Record<string, unknown> = {
            name: dto.name, industry: dto.industry,
            ...(dto.owner_id !== undefined ? { owner_name: r.owner_name } : {}),
            website: dto.website, phone: dto.phone, address: dto.address, description: dto.description,
          };
          for (const d of customDefs) out[`custom.${d.key}`] = (r.custom ?? {})[d.key] ?? '';
          return out;
        }).filter(Boolean) as Record<string, unknown>[];
        const cols: ColumnSpec[] = [
          { key: 'name', header: '取引先名', width: 28 },
          { key: 'industry', header: '業種', width: 16 },
          ...(readFields.has('owner_id') ? [{ key: 'owner_name', header: '担当者', width: 16 }] : []),
          { key: 'website', header: 'Webサイト', width: 24 },
          { key: 'phone', header: '電話番号', width: 16 },
          { key: 'address', header: '所在地', width: 28 },
          { key: 'description', header: '説明', width: 32 },
          ...customCols,
        ];
        return { columns: cols, rows: projected };
      }

      if (entity === 'contacts') {
        const rawRows = (await q(
          `select c.id, c.account_id, a.name as account_name, c.owner_id, u.name as owner_name, c.name, c.title, c.department, c.email, c.phone, c.mobile, c.is_primary, c.custom, c.version, c.tenant_id
             from rock.contact c
             join rock.account a on a.id = c.account_id and a.tenant_id = c.tenant_id
             join rock.app_user u on u.id = c.owner_id and u.tenant_id = c.tenant_id
            where c.tenant_id = $1 and c.archived_at is null and ${ownerVisiblePredicate('c.owner_id', '$1', '$2')}
            order by a.name asc, c.name asc, c.id asc limit $3 offset $4`,
          [ctx.tenantId, ctx.userId, limitVal, offsetVal],
        )).rows;
        assertWithinRowLimit(rawRows.length, paged);
        const projected = rawRows.map((r) => {
          const dto = projectRow(ctx, 'Contact', { id: r.id, version: r.version, tenant_id: r.tenant_id ?? ctx.tenantId }, {
            id: String(r.id), account_id: String(r.account_id), name: String(r.name),
            title: String(r.title ?? ''), department: String(r.department ?? ''), email: String(r.email ?? ''),
            phone: String(r.phone ?? ''), mobile: String(r.mobile ?? ''), is_primary: Boolean(r.is_primary), owner_id: String(r.owner_id), reports_to_contact_id: '',
          });
          if (!dto) return null;
          const out: Record<string, unknown> = {
            name: dto.name,
            ...(dto.account_id !== undefined ? { account_name: r.account_name } : {}),
            ...(dto.title !== undefined ? { title: dto.title } : {}),
            ...(dto.department !== undefined ? { department: dto.department } : {}),
            ...(dto.email !== undefined ? { email: dto.email } : {}),
            ...(dto.phone !== undefined ? { phone: dto.phone } : {}),
            ...(dto.mobile !== undefined ? { mobile: dto.mobile } : {}),
            is_primary: Boolean(dto.is_primary),
            ...(dto.owner_id !== undefined ? { owner_name: r.owner_name } : {}),
          };
          for (const d of customDefs) out[`custom.${d.key}`] = (r.custom ?? {})[d.key] ?? '';
          return out;
        }).filter(Boolean) as Record<string, unknown>[];
        const cols: ColumnSpec[] = [
          { key: 'name', header: '氏名', width: 20 },
          ...(readFields.has('account_id') ? [{ key: 'account_name', header: '取引先名', width: 24 }] : []),
          ...(readFields.has('department') ? [{ key: 'department', header: '部署', width: 18 }] : []),
          ...(readFields.has('title') ? [{ key: 'title', header: '役職', width: 16 }] : []),
          ...(readFields.has('email') ? [{ key: 'email', header: 'メール', width: 26 }] : []),
          ...(readFields.has('phone') ? [{ key: 'phone', header: '電話番号', width: 16 }] : []),
          ...(readFields.has('mobile') ? [{ key: 'mobile', header: '携帯電話', width: 16 }] : []),
          { key: 'is_primary', header: '主担当', width: 10 },
          ...(readFields.has('owner_id') ? [{ key: 'owner_name', header: '担当者', width: 16 }] : []),
          ...customCols,
        ];
        return { columns: cols, rows: projected };
      }

      if (entity === 'leads') {
        const rawRows = (await q(
          `select l.id, l.tenant_id, l.version, l.owner_id, l.company_name, l.contact_name, l.title, l.email, l.phone,
                  l.source, l.status, l.estimated_amount, l.notes, u.name as owner_name, l.custom
             from rock.lead l join rock.app_user u on u.id = l.owner_id and u.tenant_id = l.tenant_id
            where l.tenant_id = $1 and l.archived_at is null and ${ownerVisiblePredicate('l.owner_id', '$1', '$2')}
            order by l.touched_at desc, l.id asc limit $3 offset $4`,
          [ctx.tenantId, ctx.userId, limitVal, offsetVal],
        )).rows;
        assertWithinRowLimit(rawRows.length, paged);
        const projected = rawRows.map((r) => {
          const dto = projectRow(ctx, 'Lead', { id: r.id, version: r.version, tenant_id: r.tenant_id ?? ctx.tenantId }, {
            id: String(r.id), company_name: String(r.company_name), contact_name: String(r.contact_name ?? ''),
            title: String(r.title ?? ''), email: String(r.email ?? ''), phone: String(r.phone ?? ''),
            source: String(r.source), status: String(r.status), estimated_amount: Number(r.estimated_amount ?? 0),
            notes: String(r.notes ?? ''), owner_id: String(r.owner_id),
          });
          if (!dto) return null;
          const out: Record<string, unknown> = {
            company_name: dto.company_name, contact_name: dto.contact_name, title: dto.title, email: dto.email,
            phone: dto.phone, source: dto.source, status: dto.status,
            estimated_amount: dto.estimated_amount !== undefined ? Number(dto.estimated_amount) : undefined,
            notes: dto.notes,
            ...(dto.owner_id !== undefined ? { owner_name: r.owner_name } : {}),
          };
          for (const d of customDefs) out[`custom.${d.key}`] = (r.custom ?? {})[d.key] ?? '';
          return out;
        }).filter(Boolean) as Record<string, unknown>[];
        const cols: ColumnSpec[] = [
          { key: 'company_name', header: '会社名', width: 24 },
          { key: 'contact_name', header: '担当者名', width: 18 },
          { key: 'title', header: '役職', width: 16 },
          { key: 'email', header: 'メール', width: 26 },
          { key: 'phone', header: '電話', width: 16 },
          { key: 'source', header: '流入元', width: 14 },
          { key: 'status', header: '状態', width: 14 },
          ...(readFields.has('estimated_amount') ? [{ key: 'estimated_amount', header: '見込金額（円）', width: 16 }] : []),
          ...(readFields.has('owner_id') ? [{ key: 'owner_name', header: '担当者', width: 16 }] : []),
          { key: 'notes', header: 'メモ', width: 28 },
          ...customCols,
        ];
        return { columns: cols, rows: projected };
      }

      // quotes: project core AccessKit fields; tax_total/grand_total follow Quote.total grant, is_adopted follows Quote.status grant.
      const rawRows = (await q(
        `with ${VISIBLE_DEALS}
         select q.id, q.tenant_id, q.version, q.deal_id, q.quote_number, q.title, v.name as deal_name, v.owner_name,
                q.status, q.valid_until, q.notes, q.subtotal, q.discount_total, q.total, q.tax_total, q.grand_total,
                q.is_adopted, q.requires_approval, q.content_revision, q.created_by
           from rock.quote q join v on v.id = q.deal_id
          where q.tenant_id = $1 and q.archived_at is null
          order by q.created_at desc, q.id desc limit $3 offset $4`,
        [ctx.tenantId, ctx.userId, limitVal, offsetVal],
      )).rows;
      assertWithinRowLimit(rawRows.length, paged);
      const projected = rawRows.map((r) => {
        const dto = projectRow(ctx, 'Quote', { id: r.id, version: r.version, tenant_id: r.tenant_id ?? ctx.tenantId }, {
          id: String(r.id), deal_id: String(r.deal_id), quote_number: String(r.quote_number),
          title: String(r.title ?? ''), status: String(r.status), valid_until: String(r.valid_until ?? ''),
          notes: String(r.notes ?? ''), subtotal: Number(r.subtotal ?? 0), discount_total: Number(r.discount_total ?? 0),
          total: Number(r.total ?? 0), requires_approval: Boolean(r.requires_approval),
          content_revision: Number(r.content_revision ?? 1), created_by: String(r.created_by),
        });
        if (!dto) return null;
        return {
          quote_number: dto.quote_number,
          title: dto.title,
          ...(dto.deal_id !== undefined ? { deal_name: r.deal_name, owner_name: r.owner_name } : {}),
          status: dto.status,
          valid_until: dto.valid_until,
          subtotal: dto.subtotal !== undefined ? Number(dto.subtotal) : undefined,
          discount_total: dto.discount_total !== undefined ? Number(dto.discount_total) : undefined,
          total: dto.total !== undefined ? Number(dto.total) : undefined,
          ...(dto.total !== undefined ? { tax_total: Number(r.tax_total ?? 0), grand_total: Number(r.grand_total ?? 0) } : {}),
          ...(dto.status !== undefined ? { is_adopted: Boolean(r.is_adopted) } : {}),
        };
      }).filter(Boolean) as Record<string, unknown>[];
      const cols: ColumnSpec[] = [
        { key: 'quote_number', header: '見積番号', width: 18 },
        { key: 'title', header: '件名', width: 26 },
        ...(readFields.has('deal_id') ? [{ key: 'deal_name', header: '商談名', width: 26 }, { key: 'owner_name', header: '担当者', width: 16 }] : []),
        { key: 'status', header: '状態', width: 14 },
        { key: 'valid_until', header: '有効期限', width: 14 },
        ...(readFields.has('subtotal') ? [{ key: 'subtotal', header: '定価小計（円）', width: 16 }] : []),
        ...(readFields.has('discount_total') ? [{ key: 'discount_total', header: '値引き（円）', width: 14 }] : []),
        ...(readFields.has('total') ? [{ key: 'total', header: '税抜合計（円）', width: 16 }, { key: 'tax_total', header: '消費税（円）', width: 14 }, { key: 'grand_total', header: '税込合計（円）', width: 16 }] : []),
        ...(readFields.has('status') ? [{ key: 'is_adopted', header: '採用見積', width: 10 }] : []),
      ];
      return { columns: cols, rows: projected };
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
    if (paged) summary.addRow({ k: 'ページ', v: `${page} (pageSize=${pageSize})` });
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
