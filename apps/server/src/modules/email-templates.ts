// Step 4a-2: Reusable email templates (shared/private) and visibility-checked placeholder rendering.
import { type Hono } from 'hono';
import { type Db } from '@rock/db';
import { type Ctx, HttpError, dealReadablePredicate, ownerVisiblePredicate } from '../access.ts';
import { dealAccessValues, projectRow } from '../authz.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import { readJson, requireId } from '../http.ts';
import { bool, oneOf, only, text, uuid } from '../validation.ts';

export const EMAIL_TEMPLATE_CATEGORIES = ['general', 'proposal', 'follow_up', 'quote', 'renewal', 'support'] as const;
const TEMPLATE_NOT_FOUND = 'メールテンプレートが見つかりません。';
const PLACEHOLDER_RE = /\{\{\s*(account\.name|contact\.name|deal\.name|deal\.amount|sender\.name)\s*\}\}/g;

const TEMPLATE_COLS = [
  't.id',
  't.name',
  't.category',
  't.subject_template',
  't.body_template',
  't.shared',
  't.created_by',
  'u.name as created_by_name',
  't.created_at',
  't.updated_at',
].join(', ');

function isManagerOrAdmin(ctx: Ctx): boolean {
  return Boolean(ctx.isAdmin || ctx.roles?.includes('manager'));
}

function templateDto(r: Record<string, any>) {
  return {
    id: String(r.id),
    name: String(r.name),
    category: String(r.category),
    subjectTemplate: String(r.subject_template),
    bodyTemplate: String(r.body_template),
    shared: Boolean(r.shared),
    createdBy: String(r.created_by),
    createdByName: r.created_by_name ? String(r.created_by_name) : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function renderLiteral(template: string, values: Record<string, string>): string {
  return template.replace(PLACEHOLDER_RE, (_, key: string) => values[key] ?? '');
}

function isUniqueViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === '23505');
}

export function mountEmailTemplates(app: Hono<AppEnv>, db: Db): void {
  app.get('/email-templates', async (c) => {
    const ctx = c.var.ctx;
    const categoryFilter = c.req.query('category')?.trim();
    const category = categoryFilter && categoryFilter !== 'all'
      ? oneOf(categoryFilter, EMAIL_TEMPLATE_CATEGORIES, 'カテゴリ')
      : null;

    const items = await db.read(async (q) => {
      const params: unknown[] = [ctx.tenantId, ctx.userId];
      let sql = `select ${TEMPLATE_COLS}
                   from rock.email_template t
                   left join rock.app_user u on u.id = t.created_by and u.tenant_id = t.tenant_id
                  where t.tenant_id = $1 and (t.shared = true or t.created_by = $2)`;
      if (category) {
        params.push(category);
        sql += ` and t.category = $${params.length}`;
      }
      sql += ' order by t.shared desc, t.category asc, t.name asc';
      return (await q(sql, params)).rows.map((row) => templateDto(row));
    });
    return c.json({ items });
  });

  app.post('/email-templates', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['name', 'category', 'subjectTemplate', 'bodyTemplate', 'shared']);
    const name = text(b.name, 'テンプレート名', 80, true).trim();
    const category = b.category === undefined ? 'general' : oneOf(b.category, EMAIL_TEMPLATE_CATEGORIES, 'カテゴリ');
    const subjectTemplate = text(b.subjectTemplate, '件名テンプレート', 200, true).trim();
    const bodyTemplate = text(b.bodyTemplate, '本文テンプレート', 8000, true);
    const shared = b.shared === undefined ? false : bool(b.shared, '共有テンプレート');

    if (shared && !isManagerOrAdmin(ctx)) {
      await throwDenied(
        db,
        ctx,
        { action: 'email_template.create', objectType: 'email_template', detail: { reason: 'NOT_MANAGER', shared: true } },
        new HttpError(403, '共有テンプレートの作成には上長または管理者の権限が必要です。', 'NO_GRANT'),
      );
    }

    try {
      const created = await db.write(async (q) => {
        const inserted = (await q(
          `insert into rock.email_template (tenant_id, name, category, subject_template, body_template, shared, created_by, updated_by)
           values ($1, $2, $3, $4, $5, $6, $7, $7)
           returning id`,
          [ctx.tenantId, name, category, subjectTemplate, bodyTemplate, shared, ctx.userId],
        )).rows[0];
        const row = (await q(
          `select ${TEMPLATE_COLS}
             from rock.email_template t
             left join rock.app_user u on u.id = t.created_by and u.tenant_id = t.tenant_id
            where t.id = $1 and t.tenant_id = $2`,
          [inserted.id, ctx.tenantId],
        )).rows[0];
        await recordAudit(q, ctx, {
          action: 'email_template.create',
          objectType: 'email_template',
          objectId: String(inserted.id),
          detail: { category, shared },
        });
        return templateDto(row);
      });
      return c.json(created, 201);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new HttpError(409, '同じ名前のテンプレートがすでに存在します。', 'CONFLICT');
      }
      throw err;
    }
  });

  app.patch('/email-templates/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), TEMPLATE_NOT_FOUND);
    const b = only(await readJson(c), ['name', 'category', 'subjectTemplate', 'bodyTemplate', 'shared']);

    try {
      const saved = await db.write(async (q) => {
        const cur = (await q(
          `select id, name, category, subject_template, body_template, shared, created_by
             from rock.email_template
            where id = $1 and tenant_id = $2
            for update`,
          [id, ctx.tenantId],
        )).rows[0];
        if (!cur) throw new HttpError(404, TEMPLATE_NOT_FOUND, 'NOT_FOUND');
        if (!ctx.isAdmin && String(cur.created_by) !== ctx.userId) {
          throw new HttpError(403, 'このテンプレートを編集する権限がありません。', 'NO_GRANT');
        }
        const nextName = b.name === undefined ? String(cur.name) : text(b.name, 'テンプレート名', 80, true).trim();
        const nextCategory = b.category === undefined ? String(cur.category) : oneOf(b.category, EMAIL_TEMPLATE_CATEGORIES, 'カテゴリ');
        const nextSubject = b.subjectTemplate === undefined ? String(cur.subject_template) : text(b.subjectTemplate, '件名テンプレート', 200, true).trim();
        const nextBody = b.bodyTemplate === undefined ? String(cur.body_template) : text(b.bodyTemplate, '本文テンプレート', 8000, true);
        const nextShared = b.shared === undefined ? Boolean(cur.shared) : bool(b.shared, '共有テンプレート');
        if (nextShared && !Boolean(cur.shared) && !isManagerOrAdmin(ctx)) {
          throw new HttpError(403, 'テンプレートの共有設定には上長または管理者の権限が必要です。', 'NO_GRANT');
        }

        await q(
          `update rock.email_template
              set name = $3,
                  category = $4,
                  subject_template = $5,
                  body_template = $6,
                  shared = $7,
                  updated_by = $8,
                  updated_at = now()
            where id = $1 and tenant_id = $2`,
          [id, ctx.tenantId, nextName, nextCategory, nextSubject, nextBody, nextShared, ctx.userId],
        );
        const row = (await q(
          `select ${TEMPLATE_COLS}
             from rock.email_template t
             left join rock.app_user u on u.id = t.created_by and u.tenant_id = t.tenant_id
            where t.id = $1 and t.tenant_id = $2`,
          [id, ctx.tenantId],
        )).rows[0];
        await recordAudit(q, ctx, {
          action: 'email_template.update',
          objectType: 'email_template',
          objectId: id,
          detail: { category: nextCategory, shared: nextShared },
        });
        return templateDto(row);
      });
      return c.json(saved);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new HttpError(409, '同じ名前のテンプレートがすでに存在します。', 'CONFLICT');
      }
      throw err;
    }
  });

  app.delete('/email-templates/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), TEMPLATE_NOT_FOUND);
    const result = await db.write(async (q) => {
      const cur = (await q(
        `select id, created_by, shared from rock.email_template where id = $1 and tenant_id = $2 for update`,
        [id, ctx.tenantId],
      )).rows[0];
      if (!cur) throw new HttpError(404, TEMPLATE_NOT_FOUND, 'NOT_FOUND');
      if (!ctx.isAdmin && String(cur.created_by) !== ctx.userId) {
        throw new HttpError(403, 'このテンプレートを削除する権限がありません。', 'NO_GRANT');
      }
      await q('delete from rock.email_template where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
      await recordAudit(q, ctx, {
        action: 'email_template.delete',
        objectType: 'email_template',
        objectId: id,
        detail: { shared: Boolean(cur.shared) },
      });
      return { ok: true as const };
    });
    return c.json(result);
  });

  app.post('/email-templates/:id/render', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), TEMPLATE_NOT_FOUND);
    const b = only(await readJson(c), ['dealId', 'contactId']);
    const dealId = b.dealId === undefined || b.dealId === null || b.dealId === '' ? null : uuid(b.dealId, '商談');
    const contactId = b.contactId === undefined || b.contactId === null || b.contactId === '' ? null : uuid(b.contactId, '担当者');

    const rendered = await db.read(async (q) => {
      const tpl = (await q(
        `select id, name, subject_template, body_template, shared, created_by
           from rock.email_template
          where id = $1 and tenant_id = $2 and (shared = true or created_by = $3)`,
        [id, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!tpl) throw new HttpError(404, TEMPLATE_NOT_FOUND, 'NOT_FOUND');

      let dealName = '';
      let dealAmount = '';
      let accountName = '';
      let dealAccountId: string | null = null;
      if (dealId) {
        const deal = (await q(
          `select d.id, d.tenant_id, d.account_id, a.name as account_name, d.owner_id, d.name, d.stage,
                  d.amount, d.close_date, d.next_step, d.primary_contact_id, d.lost_reason, d.management_note, d.version
             from rock.deal d
             join rock.account a on a.id = d.account_id and a.tenant_id = d.tenant_id
            where d.id = $1 and d.tenant_id = $2 and d.archived_at is null
              and ${dealReadablePredicate('d', '$2', '$3')}`,
          [dealId, ctx.tenantId, ctx.userId],
        )).rows[0];
        if (!deal) throw new HttpError(404, '商談が見つかりません。', 'NOT_FOUND');
        const projected = projectRow(
          ctx,
          'Deal',
          { id: String(deal.id), version: Number(deal.version), tenant_id: String(deal.tenant_id) },
          dealAccessValues(deal),
        );
        if (!projected) throw new HttpError(403, 'この商談を読む権限がありません。', 'NO_GRANT');
        dealName = projected.name !== undefined ? String(projected.name) : '';
        if (projected.amount !== undefined && projected.amount !== null) {
          dealAmount = `¥${Number(projected.amount).toLocaleString('ja-JP')}`;
        }
        accountName = String(deal.account_name ?? '');
        dealAccountId = String(deal.account_id);
      }

      let contactName = '';
      if (contactId) {
        const contact = (await q(
          `select c.id, c.account_id, c.name, a.name as account_name
             from rock.contact c
             join rock.account a on a.id = c.account_id and a.tenant_id = c.tenant_id
            where c.id = $1 and c.tenant_id = $2 and c.archived_at is null
              and ${ownerVisiblePredicate('c.owner_id', '$2', '$3')}`,
          [contactId, ctx.tenantId, ctx.userId],
        )).rows[0];
        if (!contact) throw new HttpError(404, '担当者が見つかりません。', 'NOT_FOUND');
        if (dealAccountId && String(contact.account_id) !== dealAccountId) {
          throw new HttpError(404, '担当者が見つかりません。', 'NOT_FOUND');
        }
        contactName = String(contact.name ?? '');
        if (!accountName) accountName = String(contact.account_name ?? '');
      }

      const values: Record<string, string> = {
        'account.name': accountName,
        'contact.name': contactName,
        'deal.name': dealName,
        'deal.amount': dealAmount,
        'sender.name': ctx.name ?? '',
      };
      return {
        templateId: String(tpl.id),
        templateName: String(tpl.name),
        subject: renderLiteral(String(tpl.subject_template), values),
        body: renderLiteral(String(tpl.body_template), values),
      };
    });

    return c.json(rendered);
  });
}
