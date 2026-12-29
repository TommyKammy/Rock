// Step 4b-2: Configurable page layouts for standard and custom objects.
import type { Hono } from 'hono';
import type { Db } from '@rock/db';
import { type Ctx, HttpError } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { only, text } from '../validation.ts';

const STD_LAYOUT_KEYS = new Set(['deal', 'account', 'contact', 'lead', 'case', 'contract']);
const OBJECT_KEY_RE = /^(deal|account|contact|lead|case|contract|custom:[a-z][a-z0-9_]{1,39})$/;
const FIELD_REF_RE = /^[a-z][a-z0-9_:.]{0,63}$/;
const SECTION_ID_RE = /^[a-z][a-z0-9_-]{0,39}$/;

type LayoutSection = {
  id: string;
  title: string;
  columns: 1 | 2;
  fields: string[];
};

const LAYOUT_COLS = 'id, object_key, name, sections, is_default, revision, created_at, updated_at';

function layoutDto(row: Record<string, any>) {
  return {
    id: String(row.id),
    objectKey: String(row.object_key),
    name: String(row.name),
    sections: Array.isArray(row.sections) ? row.sections : [],
    isDefault: Boolean(row.is_default),
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateObjectKey(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (!OBJECT_KEY_RE.test(key)) {
    throw new HttpError(422, 'objectKey の形式が正しくありません。', 'VALIDATION_ERROR');
  }
  return key;
}

function validateSections(raw: unknown): LayoutSection[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 12) {
    throw new HttpError(422, 'sections は 1〜12 件の配列で指定してください。', 'VALIDATION_ERROR');
  }
  const seenIds = new Set<string>();
  const out: LayoutSection[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new HttpError(422, 'セクションの形式が正しくありません。', 'VALIDATION_ERROR');
    }
    const obj = item as Record<string, unknown>;
    const id = text(obj.id, 'セクション ID', 40, true).trim();
    if (!SECTION_ID_RE.test(id)) {
      throw new HttpError(422, `セクション ID の形式が正しくありません: ${id}`, 'VALIDATION_ERROR');
    }
    if (seenIds.has(id)) {
      throw new HttpError(422, `セクション ID が重複しています: ${id}`, 'VALIDATION_ERROR');
    }
    seenIds.add(id);
    const title = text(obj.title, 'セクション名', 60, true).trim();
    const columns = obj.columns === 1 ? 1 : obj.columns === 2 ? 2 : (() => {
      throw new HttpError(422, 'columns は 1 または 2 で指定してください。', 'VALIDATION_ERROR');
    })();
    if (!Array.isArray(obj.fields) || obj.fields.length > 40) {
      throw new HttpError(422, 'fields は最大 40 件の配列で指定してください。', 'VALIDATION_ERROR');
    }
    const fields: string[] = [];
    const seenFields = new Set<string>();
    for (const fRaw of obj.fields) {
      if (typeof fRaw !== 'string' || !FIELD_REF_RE.test(fRaw.trim())) {
        throw new HttpError(422, `無効な項目参照です: ${String(fRaw)}`, 'VALIDATION_ERROR');
      }
      const f = fRaw.trim();
      if (!seenFields.has(f)) { seenFields.add(f); fields.push(f); }
    }
    out.push({ id, title, columns, fields });
  }
  return out;
}

async function requireAdmin(db: Db, ctx: Ctx, action: string, objectId = ''): Promise<void> {
  if (!ctx.isAdmin) {
    await throwDenied(
      db,
      ctx,
      { action, objectType: 'page_layout', objectId, detail: { reason: 'NOT_ADMIN' } },
      new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN'),
    );
  }
}

export function mountPageLayouts(app: Hono<AppEnv>, db: Db): void {
  app.get('/page-layouts', async (c) => {
    const ctx = c.var.ctx;
    const rawKey = c.req.query('objectKey')?.trim();
    const objectKey = rawKey ? validateObjectKey(rawKey) : null;
    const items = await db.read(async (q) => {
      const params: unknown[] = [ctx.tenantId];
      let sql = `select ${LAYOUT_COLS} from rock.page_layout where tenant_id = $1`;
      if (objectKey) {
        params.push(objectKey);
        sql += ' and object_key = $2';
      }
      sql += ' order by object_key asc, is_default desc, name asc';
      return (await q(sql, params)).rows.map((row) => layoutDto(row));
    });
    return c.json({ items });
  });

  app.put('/page-layouts/:objectKey', async (c) => {
    const ctx = c.var.ctx;
    const objectKey = validateObjectKey(c.req.param('objectKey'));
    await requireAdmin(db, ctx, 'page_layout.upsert', objectKey);
    const b = only(await readJson(c), ['name', 'sections', 'expectedRevision']);
    const name = b.name === undefined ? 'デフォルト' : text(b.name, 'レイアウト名', 60, true).trim();
    const sections = validateSections(b.sections);
    const expectedRevision = b.expectedRevision === undefined || b.expectedRevision === null
      ? null
      : (typeof b.expectedRevision === 'number' && Number.isSafeInteger(b.expectedRevision) && b.expectedRevision >= 1
          ? b.expectedRevision
          : (() => { throw new HttpError(422, 'expectedRevision は 1 以上の整数で指定してください。', 'VALIDATION_ERROR'); })());

    let saved;
    try {
      saved = await db.write(async (q) => {
        if (!STD_LAYOUT_KEYS.has(objectKey)) {
          const customKey = objectKey.slice('custom:'.length);
          const exists = (await q(
            'select id from rock.custom_object_def where tenant_id = $1 and key = $2 and active = true',
            [ctx.tenantId, customKey],
          )).rowCount;
          if (!exists) throw new HttpError(404, 'カスタムオブジェクトが見つかりません。', 'NOT_FOUND');
        }

        const cur = (await q(
          `select id, revision from rock.page_layout
            where tenant_id = $1 and object_key = $2 and is_default = true
            for update`,
          [ctx.tenantId, objectKey],
        )).rows[0];

        if (cur && expectedRevision !== null && Number(cur.revision) !== expectedRevision) {
          throw new HttpError(409, 'ほかの人が先にレイアウトを更新しました。最新の内容を読み直してください。', 'CONFLICT');
        }

        let row: Record<string, any>;
        if (cur) {
          row = (await q(
            `update rock.page_layout
                set name = $3, sections = $4::jsonb, revision = revision + 1, updated_by = $5, updated_at = now()
              where tenant_id = $1 and id = $2
              returning ${LAYOUT_COLS}`,
            [ctx.tenantId, cur.id, name, JSON.stringify(sections), ctx.userId],
          )).rows[0];
        } else {
          if (expectedRevision !== null) {
            throw new HttpError(409, 'レイアウトが存在しないか削除されています。最新の内容を読み直してください。', 'CONFLICT');
          }
          row = (await q(
            `insert into rock.page_layout (tenant_id, object_key, name, sections, is_default, created_by, updated_by)
             values ($1, $2, $3, $4::jsonb, true, $5, $5)
             returning ${LAYOUT_COLS}`,
            [ctx.tenantId, objectKey, name, JSON.stringify(sections), ctx.userId],
          )).rows[0];
        }
        await recordAudit(q, ctx, {
          action: 'page_layout.upsert',
          objectType: 'page_layout',
          objectId: String(row.id),
          detail: { objectKey, sectionCount: sections.length, revision: Number(row.revision) },
        });
        return layoutDto(row);
      });
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
        throw new HttpError(409, 'ほかの人が先にレイアウトを更新しました。最新の内容を読み直してください。', 'CONFLICT');
      }
      throw err;
    }
    return c.json(saved);
  });

  app.delete('/page-layouts/:objectKey', async (c) => {
    const ctx = c.var.ctx;
    const objectKey = validateObjectKey(c.req.param('objectKey'));
    await requireAdmin(db, ctx, 'page_layout.delete', objectKey);
    const out = await db.write(async (q) => {
      const cur = (await q(
        `select id from rock.page_layout where tenant_id = $1 and object_key = $2 and is_default = true for update`,
        [ctx.tenantId, objectKey],
      )).rows[0];
      if (!cur) throw new HttpError(404, 'レイアウトが見つかりません。', 'NOT_FOUND');
      await q('delete from rock.page_layout where tenant_id = $1 and id = $2', [ctx.tenantId, cur.id]);
      await recordAudit(q, ctx, {
        action: 'page_layout.delete',
        objectType: 'page_layout',
        objectId: String(cur.id),
        detail: { objectKey },
      });
      return { ok: true as const };
    });
    return c.json(out);
  });
}
