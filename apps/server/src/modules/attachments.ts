// Phase B3: Secure file attachments backed by @aws-sdk/client-s3 (Apache-2.0) and presigned URLs.
// Enforces strict MIME + extension allowlists, 20 MiB max size, server-generated storage keys,
// parent Layer-2 visibility + AccessKit checks on every operation, nosniff + attachment headers,
// and fail-closed 503 when storage is not configured (local dir forbidden in production).
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, normalize, resolve } from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError, VISIBLE_DEALS, WRITABLE_DEAL_PREDICATE, ownerVisiblePredicate } from '../access.ts';
import { recordAudit } from '../audit.ts';
import { assertAllowed } from '../authz.ts';
import { logServerError, newErrorId } from '../error-response.ts';
import { requireId } from '../http.ts';
import { isProduction } from '../runtime-config.ts';
import { withLockConflictDb } from '../lock-conflict.ts';
import { isUuid, oneOf } from '../validation.ts';
import { lockContactHierarchy } from './relations.ts';

export const ATTACHMENT_OBJECT_TYPES = ['deal', 'account', 'contact', 'quote'] as const;
export type AttachmentObjectType = (typeof ATTACHMENT_OBJECT_TYPES)[number];
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024; // 20 MiB

const ALLOWED_TYPES: Record<string, readonly string[]> = {
  'application/pdf': ['.pdf'],
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'text/csv': ['.csv'],
  'text/plain': ['.txt'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['.pptx'],
};

const NOT_FOUND = '添付ファイルが見つかりません。';
const PARENT_NOT_FOUND = '対象レコードが見つかりません。';

export type AttachmentStorageAdapter = {
  backend: 's3' | 'local';
  put: (key: string, body: Uint8Array, contentType: string) => Promise<void>;
  get: (key: string) => Promise<Uint8Array>;
  del: (key: string) => Promise<void>;
  presignGet?: (key: string, fileName: string, contentType: string, expiresInSeconds: number) => Promise<string>;
};

let storageForTest: AttachmentStorageAdapter | undefined;

/** Test seam only: inject an in-memory storage adapter without contacting S3 or disk. */
export function setAttachmentStorageForTest(adapter: AttachmentStorageAdapter | undefined): void {
  storageForTest = adapter;
}

function getStorageAdapter(): AttachmentStorageAdapter {
  if (storageForTest) return storageForTest;
  const bucket = process.env.ROCK_S3_BUCKET?.trim() ?? '';
  if (bucket) {
    const region = process.env.ROCK_S3_REGION?.trim() || 'us-east-1';
    const endpoint = process.env.ROCK_S3_ENDPOINT?.trim() || undefined;
    const accessKeyId = process.env.ROCK_S3_ACCESS_KEY_ID?.trim() ?? '';
    const secretAccessKey = process.env.ROCK_S3_SECRET_ACCESS_KEY ?? '';
    const forcePathStyle = ['1', 'true', 'yes'].includes((process.env.ROCK_S3_FORCE_PATH_STYLE ?? '').trim().toLowerCase());
    const client = new S3Client({
      region,
      ...(endpoint ? { endpoint } : {}),
      ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
      forcePathStyle,
    });
    return {
      backend: 's3',
      put: async (key, body, contentType) => {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
      },
      get: async (key) => {
        const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!res.Body) throw new Error('S3_EMPTY_BODY');
        return new Uint8Array(await res.Body.transformToByteArray());
      },
      del: async (key) => {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      },
      presignGet: async (key, fileName, contentType, expiresInSeconds) => getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          ResponseContentType: contentType,
          ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        }),
        { expiresIn: expiresInSeconds },
      ),
    };
  }

  const localDir = process.env.ROCK_ATTACHMENT_LOCAL_DIR?.trim() ?? '';
  if (localDir && !isProduction(process.env)) {
    const root = resolve(localDir);
    const safePath = (key: string) => {
      const target = resolve(join(root, normalize(key).replace(/^(\.\.(\/|\\|$))+/, '')));
      if (!target.startsWith(`${root}/`)) throw new Error('PATH_TRAVERSAL_BLOCKED');
      return target;
    };
    return {
      backend: 'local',
      put: async (key, body) => {
        const filePath = safePath(key);
        const dir = filePath.slice(0, filePath.lastIndexOf('/'));
        await mkdir(dir, { recursive: true });
        await writeFile(filePath, body);
      },
      get: async (key) => new Uint8Array(await readFile(safePath(key))),
      del: async (key) => { await unlink(safePath(key)).catch(() => undefined); },
    };
  }

  throw new HttpError(503, '添付ファイルストレージが設定されていません。', 'ATTACHMENT_STORAGE_NOT_CONFIGURED');
}

export function sanitizeFileName(raw: string): string {
  const base = String(raw ?? '')
    .replaceAll('\\', '/')
    .split('/')
    .pop() ?? '';
  const cleaned = base.replace(/[\x00-\x1F\x7F<>:"|?*]/g, '').trim();
  const clamped = cleaned.slice(0, 180);
  if (!clamped || clamped === '.' || clamped === '..') {
    throw new HttpError(422, 'ファイル名が正しくありません。', 'VALIDATION_ERROR');
  }
  return clamped;
}

function validateFileMeta(fileName: string, contentType: string, sizeBytes: number): { fileName: string; contentType: string } {
  const safeName = sanitizeFileName(fileName);
  const mime = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  const allowedExts = ALLOWED_TYPES[mime];
  if (!allowedExts) {
    throw new HttpError(422, 'この形式のファイルはアップロードできません。', 'VALIDATION_ERROR');
  }
  const lower = safeName.toLowerCase();
  if (!allowedExts.some((ext) => lower.endsWith(ext))) {
    throw new HttpError(422, 'ファイル拡張子とMIMEタイプが一致しません。', 'VALIDATION_ERROR');
  }
  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_ATTACHMENT_BYTES) {
    throw new HttpError(422, 'ファイルサイズは1バイト〜20MBまでです。', 'VALIDATION_ERROR');
  }
  return { fileName: safeName, contentType: mime };
}

function verifyMagicBytes(contentType: string, bytes: Uint8Array): boolean {
  if (contentType === 'application/pdf') {
    return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d; // %PDF-
  }
  if (contentType === 'image/png') {
    return bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  }
  if (contentType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (contentType === 'image/webp') {
    return bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  }
  if (contentType.startsWith('application/vnd.openxmlformats-officedocument.')) {
    return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07); // ZIP (PK)
  }
  return true; // text/csv, text/plain
}

function attachmentDto(row: Record<string, any>) {
  return {
    id: row.id,
    objectType: row.object_type,
    objectId: row.object_id,
    uploaderId: row.uploader_id,
    uploaderName: row.uploader_name ?? '',
    fileName: row.file_name,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes),
    createdAt: row.created_at,
  };
}

/** Verifies AccessKit permission AND Layer-2 visibility on the parent record. Missing/invisible -> 404. */
async function assertParentAccess(q: Q, ctx: Ctx, objectType: AttachmentObjectType, objectId: string, mode: 'read' | 'write', lock = false, rejectAnonymized = false): Promise<void> {
  if (!isUuid(objectId)) throw new HttpError(404, PARENT_NOT_FOUND);
  const op = mode === 'read' ? 'read' : 'update';
  if (objectType === 'deal') {
    assertAllowed(ctx, 'Deal', op);
    const r = mode === 'write'
      ? await q(`select d.id from rock.deal d where d.id = $3 and d.tenant_id = $1 and d.archived_at is null and ${WRITABLE_DEAL_PREDICATE}`, [ctx.tenantId, ctx.userId, objectId])
      : await q(`with ${VISIBLE_DEALS} select id from v where id = $3`, [ctx.tenantId, ctx.userId, objectId]);
    if (!r.rows[0]) throw new HttpError(404, PARENT_NOT_FOUND);
    return;
  }
  if (objectType === 'account') {
    assertAllowed(ctx, 'Account', op);
    const r = await q(
      `select id, (${ownerVisiblePredicate('owner_id', '$1', '$2')}) as can_edit from rock.account where id = $3 and tenant_id = $1 and archived_at is null${lock && mode === 'write' ? ' for key share' : ''}`,
      [ctx.tenantId, ctx.userId, objectId],
    );
    if (!r.rows[0]) throw new HttpError(404, PARENT_NOT_FOUND);
    if (mode === 'write' && !r.rows[0].can_edit) throw new HttpError(403, 'この取引先に添付する権限がありません。', 'NO_GRANT');
    return;
  }
  if (objectType === 'contact') {
    assertAllowed(ctx, 'Contact', op);
    const r = await q(
      `select id, anonymized_at from rock.contact where id = $3 and tenant_id = $1 and archived_at is null and ${ownerVisiblePredicate('owner_id', '$1', '$2')}${lock && mode === 'write' ? ' for key share' : ''}`,
      [ctx.tenantId, ctx.userId, objectId],
    );
    if (!r.rows[0]) throw new HttpError(404, PARENT_NOT_FOUND);
    if (rejectAnonymized && r.rows[0].anonymized_at !== null && r.rows[0].anonymized_at !== undefined) {
      throw new HttpError(422, '匿名化済みの担当者は変更・関連付けできません。新しく担当者を登録してください。', 'CONTACT_ANONYMIZED');
    }
    return;
  }
  // quote
  assertAllowed(ctx, 'Quote', op);
  const r = mode === 'write'
    ? await q(
      `select q.id from rock.quote q join rock.deal d on d.id = q.deal_id and d.tenant_id = q.tenant_id
        where q.id = $3 and q.tenant_id = $1 and q.archived_at is null and d.archived_at is null and ${WRITABLE_DEAL_PREDICATE}`,
      [ctx.tenantId, ctx.userId, objectId],
    )
    : await q(
      `with ${VISIBLE_DEALS}
       select q.id from rock.quote q join v on v.id = q.deal_id
        where q.id = $3 and q.tenant_id = $1 and q.archived_at is null`,
      [ctx.tenantId, ctx.userId, objectId],
    );
  if (!r.rows[0]) throw new HttpError(404, PARENT_NOT_FOUND);
}

export function mountAttachments(app: Hono<AppEnv>, db: Db): void {
  app.get('/attachments', async (c) => {
    const ctx = c.var.ctx;
    const objectType = oneOf(c.req.query('objectType'), ATTACHMENT_OBJECT_TYPES, '対象種別') as AttachmentObjectType;
    const objectId = requireId(c.req.query('objectId') ?? '', PARENT_NOT_FOUND);
    const items = await db.read(async (q) => {
      await assertParentAccess(q, ctx, objectType, objectId, 'read');
      const records = (await q(
        `select a.id, a.object_type, a.object_id, a.uploader_id, u.name as uploader_name,
                a.file_name, a.content_type, a.size_bytes, a.storage_backend, a.sha256, a.created_at
           from rock.attachment a
           join rock.app_user u on u.id = a.uploader_id and u.tenant_id = a.tenant_id
          where a.tenant_id = $1 and a.object_type = $2 and a.object_id = $3 and a.status = 'ready'
          order by a.created_at desc, a.id desc`,
        [ctx.tenantId, objectType, objectId],
      )).rows;
      return records.map(attachmentDto);
    });
    return c.json({ items });
  });

  app.post('/attachments', async (c) => {
    const ctx = c.var.ctx;
    const storage = getStorageAdapter();
    let form: FormData;
    try { form = await c.req.formData(); }
    catch { throw new HttpError(400, 'multipart/form-data でファイルを送信してください。', 'BAD_REQUEST'); }

    const objectType = oneOf(String(form.get('objectType') ?? ''), ATTACHMENT_OBJECT_TYPES, '対象種別') as AttachmentObjectType;
    const objectId = requireId(String(form.get('objectId') ?? ''), PARENT_NOT_FOUND);
    const file = form.get('file');
    if (!(file instanceof File)) {
      throw new HttpError(422, 'ファイルを指定してください。', 'VALIDATION_ERROR');
    }
    const meta = validateFileMeta(file.name, file.type, file.size);
    await db.read((q) => assertParentAccess(q, ctx, objectType, objectId, 'write', false, true));

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength !== file.size || bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new HttpError(422, 'ファイルサイズが不正です。', 'VALIDATION_ERROR');
    }
    if (!verifyMagicBytes(meta.contentType, bytes)) {
      throw new HttpError(422, 'ファイルの内容と拡張子/MIMEタイプが一致しません。', 'VALIDATION_ERROR');
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const attachmentId = randomUUID();
    const storageKey = `${ctx.tenantId}/${objectType}/${objectId}/${attachmentId}`;

    await storage.put(storageKey, bytes, meta.contentType);
    let saved: Record<string, any>;
    try {
      const writeDb = withLockConflictDb(db, `${c.req.method} ${c.req.path}`);
      saved = await writeDb.write(async (q) => {
        if (objectType === 'contact') {
          // Acquire contact hierarchy lock before contact FOR KEY SHARE so global order matches account merge and handover.
          await lockContactHierarchy(q, ctx.tenantId);
        }
        await assertParentAccess(q, ctx, objectType, objectId, 'write', true, true);
        const inserted = (await q(
          `insert into rock.attachment (id, tenant_id, object_type, object_id, uploader_id, file_name, content_type, size_bytes, storage_key, storage_backend, sha256, status)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'ready')
           returning id, object_type, object_id, uploader_id, file_name, content_type, size_bytes, storage_backend, sha256, created_at`,
          [attachmentId, ctx.tenantId, objectType, objectId, ctx.userId, meta.fileName, meta.contentType, bytes.byteLength, storageKey, storage.backend, sha256],
        )).rows[0];
        await recordAudit(q, ctx, {
          action: 'attachment.upload',
          objectType: 'attachment',
          objectId: inserted.id,
          detail: { parentType: objectType, parentId: objectId, contentType: meta.contentType, sizeBytes: bytes.byteLength },
        });
        return attachmentDto(inserted);
      });
    } catch (e) {
      // Clean up orphaned object if DB commit fails.
      await storage.del(storageKey).catch((delErr) => logServerError(newErrorId(), 'attachment.cleanup_orphan', delErr, { attachmentId }));
      throw e;
    }
    return c.json(saved, 201);
  });

  app.get('/attachments/:id/download', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), NOT_FOUND);
    const storage = getStorageAdapter();
    const rec = await db.read(async (q) => {
      const r = (await q(
        `select id, object_type, object_id, file_name, content_type, size_bytes, storage_key, storage_backend
           from rock.attachment
          where id = $1 and tenant_id = $2 and status = 'ready'`,
        [id, ctx.tenantId],
      )).rows[0];
      if (!r) throw new HttpError(404, NOT_FOUND);
      await assertParentAccess(q, ctx, r.object_type as AttachmentObjectType, String(r.object_id), 'read');
      return r;
    });
    if (rec.storage_backend !== storage.backend) {
      throw new HttpError(503, '現在のストレージ設定とファイルの保存先が一致しません。', 'ATTACHMENT_BACKEND_MISMATCH');
    }
    const bytes = await storage.get(String(rec.storage_key));
    await db.write((q) => recordAudit(q, ctx, {
      action: 'attachment.download',
      objectType: 'attachment',
      objectId: id,
      detail: { parentType: rec.object_type, parentId: rec.object_id, sizeBytes: Number(rec.size_bytes) },
    }));
    const encoded = encodeURIComponent(String(rec.file_name));
    return new Response(Buffer.from(bytes), {
      status: 200,
      headers: {
        'Content-Type': String(rec.content_type),
        'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  });

  app.delete('/attachments/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), NOT_FOUND);
    const storage = getStorageAdapter();
    const rec = await db.write(async (q) => {
      const r = (await q(
        `select id, object_type, object_id, storage_key, storage_backend
           from rock.attachment
          where id = $1 and tenant_id = $2 and status = 'ready' for update`,
        [id, ctx.tenantId],
      )).rows[0];
      if (!r) throw new HttpError(404, NOT_FOUND);
      await assertParentAccess(q, ctx, r.object_type as AttachmentObjectType, String(r.object_id), 'write');
      if (r.storage_backend !== storage.backend) {
        throw new HttpError(503, '現在のストレージ設定とファイルの保存先が一致しません。', 'ATTACHMENT_BACKEND_MISMATCH');
      }
      await q("update rock.attachment set status = 'deleted', deleted_at = now() where id = $1 and tenant_id = $2", [id, ctx.tenantId]);
      await recordAudit(q, ctx, {
        action: 'attachment.delete',
        objectType: 'attachment',
        objectId: id,
        detail: { parentType: r.object_type, parentId: r.object_id },
      });
      return { storageKey: String(r.storage_key) };
    });
    let storageDeleted = true;
    try {
      await storage.del(rec.storageKey);
    } catch (e) {
      storageDeleted = false;
      logServerError(newErrorId(), 'attachment.delete_storage', e, { attachmentId: id });
    }
    return c.json({ ok: true, storageDeleted });
  });
}
