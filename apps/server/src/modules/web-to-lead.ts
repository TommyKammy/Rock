// Step 4a-1: Web-to-Lead forms (admin-managed, opt-in disabled by default) and public intake endpoint.
// Enforces Step 0 evaluatePublicApiGate, hashed opaque form tokens, constant-time comparison,
// rate limiting, strict Origin validation, honeypot spam sink, input allow-listing, and atomic audit/outbox writes.
import { randomBytes } from 'node:crypto';
import { type Hono } from 'hono';
import { rateLimiter } from 'hono-rate-limiter';
import { type Db, runWithTenant } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError } from '../access.ts';
import { emitEvent, recordAudit, recordDenied, recordUnknownAuthAttempt, throwDenied } from '../audit.ts';
import { evaluatePublicApiGate } from '../data-policy.ts';
import { readJson, requireId } from '../http.ts';
import { authTenantId, constantTimeEqual, sha256Hex } from '../request-auth.ts';
import { isProduction } from '../runtime-config.ts';
import { amount, bool, email, oneOf, only, text, uuid } from '../validation.ts';
import { LEAD_SOURCES } from './leads.ts';

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const HONEYPOT_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,31}$/;
const FORM_TOKEN_RE = /^rock_w2l_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{32,})$/i;
const FORM_NOT_FOUND = 'Web-to-Lead フォームが見つかりません。';
const MAX_ORIGINS = 10;

const FORM_COLS = [
  'f.id',
  'f.name',
  'f.slug',
  'f.token_prefix',
  'f.default_owner_id',
  'u.name as default_owner_name',
  'f.default_source',
  'f.allowed_origins',
  'f.honeypot_field',
  'f.enabled',
  'f.submission_count',
  'f.last_submitted_at',
  'f.created_at',
  'f.updated_at',
].join(', ');

function newFormToken(tenantId: string): { token: string; tokenHash: string; tokenPrefix: string } {
  const secret = randomBytes(32).toString('base64url');
  const token = `rock_w2l_${tenantId}.${secret}`;
  return {
    token,
    tokenHash: sha256Hex(token),
    tokenPrefix: `rock_w2l_...${secret.slice(0, 6)}`,
  };
}

function validateSlug(raw: unknown): string {
  const v = text(raw, 'スラッグ', 64, true).trim().toLowerCase();
  if (!SLUG_RE.test(v)) {
    throw new HttpError(422, 'スラッグは英小文字・数字・ハイフン・アンダースコア（2〜64文字）で指定してください。', 'VALIDATION_ERROR');
  }
  return v;
}

const LEAD_FIELDS = ['companyName', 'contactName', 'title', 'email', 'phone', 'notes', 'estimatedAmount'] as const;
const RESERVED_HONEYPOT_FIELDS = new Set<string>(LEAD_FIELDS.map((f) => f.toLowerCase()));

function validateHoneypotField(raw: unknown): string {
  if (raw === undefined) return '_hp';
  const v = text(raw, 'ハニーポット項目名', 32, true).trim();
  if (!HONEYPOT_RE.test(v)) {
    throw new HttpError(422, 'ハニーポット項目名は英字または _ で始まる英数字（最大32文字）にしてください。', 'VALIDATION_ERROR');
  }
  if (RESERVED_HONEYPOT_FIELDS.has(v.toLowerCase())) {
    throw new HttpError(422, `ハニーポット項目名に通常の入力項目名（${v}）は使用できません。`, 'VALIDATION_ERROR');
  }
  return v;
}

function validateAllowedOrigins(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ORIGINS) {
    throw new HttpError(422, `許可オリジンは最大${MAX_ORIGINS}件の配列で指定してください。`, 'VALIDATION_ERROR');
  }
  const out = new Set<string>();
  for (const item of raw) {
    const s = text(item, '許可オリジン', 256, true).trim();
    let parsed: URL;
    try {
      parsed = new URL(s);
    } catch {
      throw new HttpError(422, `許可オリジンの URL 形式が正しくありません: ${s}`, 'VALIDATION_ERROR');
    }
    if (isProduction() && parsed.protocol !== 'https:') {
      throw new HttpError(422, '本番環境では HTTPS オリジンのみ許可できます。', 'VALIDATION_ERROR');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new HttpError(422, '許可オリジンは http または https のみ指定できます。', 'VALIDATION_ERROR');
    }
    out.add(parsed.origin);
  }
  return [...out];
}

function formDto(r: Record<string, any>) {
  return {
    id: String(r.id),
    name: String(r.name),
    slug: String(r.slug),
    tokenPrefix: String(r.token_prefix),
    defaultOwnerId: String(r.default_owner_id),
    defaultOwnerName: r.default_owner_name ? String(r.default_owner_name) : null,
    defaultSource: String(r.default_source),
    allowedOrigins: Array.isArray(r.allowed_origins) ? r.allowed_origins.map(String) : [],
    honeypotField: String(r.honeypot_field ?? '_hp'),
    enabled: Boolean(r.enabled),
    submissionCount: Number(r.submission_count ?? 0),
    lastSubmittedAt: r.last_submitted_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function extractFormToken(c: { req: { header: (name: string) => string | undefined } }): string | null {
  const headerToken = c.req.header('x-rock-form-token')?.trim();
  if (headerToken) return headerToken;
  const auth = c.req.header('authorization')?.trim();
  if (auth && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  return null;
}

async function requireAdmin(db: Db, ctx: Ctx, action: string, objectId = ''): Promise<void> {
  if (!ctx.isAdmin) {
    await throwDenied(
      db,
      ctx,
      { action, objectType: 'web_to_lead_form', objectId, detail: { reason: 'NOT_ADMIN' } },
      new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN'),
    );
  }
}

export function mountWebToLead(app: Hono<AppEnv>, db: Db): void {
  // Public intake endpoint under /api/v1/* (bypasses session auth via isPublicApiPath).
  app.use('/v1/web-to-lead/*', rateLimiter<AppEnv>({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-6',
    keyGenerator: (c) => {
      const slug = c.req.param('slug') ?? c.req.path;
      const ip = c.req.header('x-forwarded-for')?.split(',')[0].trim() ?? 'anon';
      return `w2l:${slug}:${ip}`;
    },
    handler: (c) => c.json({ error: '送信回数の上限を超えました。しばらくしてからお試しください。', code: 'RATE_LIMITED' }, 429),
  }));

  app.options('/v1/web-to-lead/:slug', async (c) => {
    const slug = c.req.param('slug').trim().toLowerCase();
    const originHeader = c.req.header('origin')?.trim() ?? '';
    if (!SLUG_RE.test(slug) || !originHeader) {
      return c.json({ error: '許可されていない Origin からの送信です。', code: 'ORIGIN_NOT_ALLOWED' }, 403);
    }
    const tenantId = authTenantId();
    const form = await runWithTenant(tenantId, () => db.read(async (q) => (await q(
      `select allowed_origins, enabled
         from rock.web_to_lead_form
        where tenant_id = $1 and slug = $2`,
      [tenantId, slug],
    )).rows[0]));
    const allowedOrigins = form && Array.isArray(form.allowed_origins) ? form.allowed_origins.map(String) : [];
    if (!form || !form.enabled || !allowedOrigins.includes(originHeader)) {
      return c.json({ error: '許可されていない Origin からの送信です。', code: 'ORIGIN_NOT_ALLOWED' }, 403);
    }
    c.header('Access-Control-Allow-Origin', originHeader);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, X-Rock-Form-Token, Authorization');
    c.header('Access-Control-Max-Age', '600');
    return c.body(null, 204);
  });

  app.post('/v1/web-to-lead/:slug', async (c) => {
    const slug = c.req.param('slug').trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      throw new HttpError(404, FORM_NOT_FOUND, 'NOT_FOUND');
    }

    const rawToken = extractFormToken(c);
    const match = rawToken ? FORM_TOKEN_RE.exec(rawToken) : null;
    if (!rawToken || !match) {
      recordUnknownAuthAttempt('web_to_lead_token', c.req.method, c.req.path);
      throw new HttpError(401, 'フォームトークンが無効です。', 'UNAUTHORIZED');
    }

    const tenantId = match[1]!.toLowerCase();
    const tokenHash = sha256Hex(rawToken);

    const gate = await evaluatePublicApiGate(db, tenantId);
    if (!gate.allowed) {
      const code = gate.reason === 'emergency_stopped'
        ? 'EMERGENCY_STOPPED'
        : gate.reason === 'policy_store_unavailable'
          ? 'SERVICE_UNAVAILABLE'
          : 'PUBLIC_API_DISABLED';
      const status = gate.reason === 'policy_store_unavailable' ? 503 : 403;
      throw new HttpError(status, gate.message ?? '現在 Web-to-Lead 受付は無効です。', code);
    }

    const rawBody = await readJson(c);
    if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
      throw new HttpError(422, '送信データは JSON オブジェクトにしてください。', 'VALIDATION_ERROR');
    }
    const bodyObj = rawBody as Record<string, unknown>;

    const result = await runWithTenant(tenantId, async () => {
      const form = await db.read(async (q) => (await q(
        `select f.id, f.tenant_id, f.slug, f.token_hash, f.default_owner_id, f.default_source,
                f.allowed_origins, f.honeypot_field, f.enabled, u.active as owner_active
           from rock.web_to_lead_form f
           left join rock.app_user u on u.id = f.default_owner_id and u.tenant_id = f.tenant_id
          where f.tenant_id = $1 and f.slug = $2`,
        [tenantId, slug],
      )).rows[0]);

      if (!form || !form.enabled || !constantTimeEqual(String(form.token_hash), tokenHash)) {
        recordUnknownAuthAttempt('web_to_lead_token', c.req.method, c.req.path);
        throw new HttpError(401, 'フォームトークンが無効またはフォームが停止中です。', 'UNAUTHORIZED');
      }

      const originHeader = c.req.header('origin')?.trim() ?? '';
      const allowedOrigins = Array.isArray(form.allowed_origins) ? form.allowed_origins.map(String) : [];
      if (allowedOrigins.length > 0) {
        if (!originHeader || !allowedOrigins.includes(originHeader)) {
          await recordDenied(
            db,
            { tenantId, userId: null },
            'web_to_lead.origin_denied',
            'web_to_lead_form',
            String(form.id),
            { reason: 'ORIGIN_NOT_ALLOWED', slug },
          );
          throw new HttpError(403, '許可されていない Origin からの送信です。', 'ORIGIN_NOT_ALLOWED');
        }
        c.header('Access-Control-Allow-Origin', originHeader);
        c.header('Vary', 'Origin');
      } else if (isProduction() && originHeader) {
        await recordDenied(
          db,
          { tenantId, userId: null },
          'web_to_lead.origin_denied',
          'web_to_lead_form',
          String(form.id),
          { reason: 'ORIGIN_NOT_ALLOWED', slug },
        );
        throw new HttpError(403, '許可オリジンが未設定のためブラウザからの送信を受け付けられません。', 'ORIGIN_NOT_ALLOWED');
      }

      const hpField = String(form.honeypot_field || '_hp');
      const allowedKeys = [...LEAD_FIELDS, hpField];
      const b = only(bodyObj, allowedKeys);

      const hpVal = b[hpField];
      if (hpVal !== undefined && hpVal !== null && String(hpVal).trim() !== '') {
        // Quietly absorb automated spam submissions without creating a lead or leaking honeypot detection.
        return { ok: true as const, accepted: true as const };
      }

      if (!form.owner_active) {
        throw new HttpError(409, 'フォームの初期担当者が無効化されているため受付できません。', 'FORM_OWNER_INACTIVE');
      }

      const companyName = text(b.companyName, '会社名', 120, true);
      const contactName = b.contactName === undefined || b.contactName === null ? '' : text(b.contactName, '担当者名', 80, false);
      const title = b.title === undefined || b.title === null ? '' : text(b.title, '役職', 80, false);
      const emailAddr = b.email === undefined || b.email === null || b.email === '' ? '' : email(b.email, 'メールアドレス', false);
      const phone = b.phone === undefined || b.phone === null ? '' : text(b.phone, '電話番号', 40, false);
      const notes = b.notes === undefined || b.notes === null ? '' : text(b.notes, 'お問い合わせ内容', 2000, false);
      const estimatedAmount = b.estimatedAmount === undefined || b.estimatedAmount === null ? 0 : amount(b.estimatedAmount);

      const actor = { tenantId, userId: null };
      const leadId = await db.write(async (q) => {
        const locked = (await q(
          `select f.id, f.token_hash, f.default_owner_id, f.default_source, f.enabled, u.active as owner_active
             from rock.web_to_lead_form f
             left join rock.app_user u on u.id = f.default_owner_id and u.tenant_id = f.tenant_id
            where f.id = $1 and f.tenant_id = $2
            for update of f`,
          [form.id, tenantId],
        )).rows[0];
        if (!locked || !locked.enabled || !constantTimeEqual(String(locked.token_hash), tokenHash)) {
          recordUnknownAuthAttempt('web_to_lead_token', c.req.method, c.req.path);
          throw new HttpError(401, 'フォームトークンが無効またはフォームが停止中です。', 'UNAUTHORIZED');
        }
        if (!locked.owner_active) {
          throw new HttpError(409, 'フォームの初期担当者が無効化されているため受付できません。', 'FORM_OWNER_INACTIVE');
        }
        const ownerId = String(locked.default_owner_id);
        const source = String(locked.default_source);
        const inserted = (await q(
          `insert into rock.lead (tenant_id, company_name, contact_name, title, email, phone, source, status, estimated_amount, notes, owner_id)
           values ($1, $2, $3, $4, $5, $6, $7, 'new', $8, $9, $10)
           returning id`,
          [tenantId, companyName, contactName, title, emailAddr, phone, source, estimatedAmount, notes, ownerId],
        )).rows[0];
        const createdId = String(inserted.id);
        await q(
          `update rock.web_to_lead_form
              set submission_count = submission_count + 1,
                  last_submitted_at = now(),
                  updated_at = now()
            where id = $1 and tenant_id = $2`,
          [locked.id, tenantId],
        );
        await recordAudit(q, actor, {
          actorLabel: 'web_to_lead',
          action: 'web_to_lead.submit',
          objectType: 'lead',
          objectId: createdId,
          detail: { formId: String(locked.id), slug, source, ownerId },
        });
        await emitEvent(q, actor, {
          type: 'lead.created',
          aggregateType: 'lead',
          aggregateId: createdId,
          payload: { source, status: 'new', ownerId, formSlug: slug },
        });
        return createdId;
      });
      return { ok: true as const, accepted: true as const, leadId };
    });

    return c.json(result, 201);
  });

  app.on(['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD'], '/v1/web-to-lead/:slug', (c) => {
    c.header('Allow', 'POST, OPTIONS');
    return c.json({ error: '許可されていないメソッドです。', code: 'METHOD_NOT_ALLOWED' }, 405);
  });

  // Admin-only management endpoints
  app.get('/web-to-lead/forms', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(db, ctx, 'web_to_lead_form.list');
    const items = await db.read(async (q) => (await q(
      `select ${FORM_COLS}
         from rock.web_to_lead_form f
         left join rock.app_user u on u.id = f.default_owner_id and u.tenant_id = f.tenant_id
        where f.tenant_id = $1
        order by f.created_at desc, f.id desc`,
      [ctx.tenantId],
    )).rows.map(formDto));
    return c.json({ items });
  });

  app.post('/web-to-lead/forms', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(db, ctx, 'web_to_lead_form.create');
    const b = only(await readJson(c), ['name', 'slug', 'defaultOwnerId', 'defaultSource', 'allowedOrigins', 'honeypotField', 'enabled']);
    const name = text(b.name, 'フォーム名', 80, true);
    const slug = validateSlug(b.slug);
    const defaultOwnerId = uuid(b.defaultOwnerId, '初期担当者');
    const defaultSource = b.defaultSource === undefined ? 'web' : oneOf(b.defaultSource, LEAD_SOURCES, '流入元');
    const allowedOrigins = validateAllowedOrigins(b.allowedOrigins);
    const honeypotField = validateHoneypotField(b.honeypotField);
    const enabled = b.enabled === undefined ? false : bool(b.enabled, '有効');
    const generated = newFormToken(ctx.tenantId);

    const created = await db.write(async (q) => {
      const owner = (await q(
        'select id, active from rock.app_user where tenant_id = $1 and id = $2',
        [ctx.tenantId, defaultOwnerId],
      )).rows[0];
      if (!owner || !owner.active) {
        throw new HttpError(422, '初期担当者には同一テナントの有効な利用者を指定してください。', 'VALIDATION_ERROR');
      }
      const dup = (await q(
        'select 1 from rock.web_to_lead_form where tenant_id = $1 and slug = $2',
        [ctx.tenantId, slug],
      )).rowCount;
      if (dup) {
        throw new HttpError(409, '同じスラッグのフォームが既に存在します。', 'SLUG_CONFLICT');
      }
      const ins = (await q(
        `insert into rock.web_to_lead_form
           (tenant_id, name, slug, token_hash, token_prefix, default_owner_id, default_source, allowed_origins, honeypot_field, enabled, created_by, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $11)
         returning id`,
        [ctx.tenantId, name, slug, generated.tokenHash, generated.tokenPrefix, defaultOwnerId, defaultSource, allowedOrigins, honeypotField, enabled, ctx.userId],
      )).rows[0];
      const row = (await q(
        `select ${FORM_COLS}
           from rock.web_to_lead_form f
           left join rock.app_user u on u.id = f.default_owner_id and u.tenant_id = f.tenant_id
          where f.tenant_id = $1 and f.id = $2`,
        [ctx.tenantId, ins.id],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'web_to_lead_form.create',
        objectType: 'web_to_lead_form',
        objectId: String(ins.id),
        detail: { slug, enabled, originCount: allowedOrigins.length },
      });
      return formDto(row);
    });
    return c.json({ ...created, token: generated.token }, 201);
  });

  app.patch('/web-to-lead/forms/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), FORM_NOT_FOUND);
    await requireAdmin(db, ctx, 'web_to_lead_form.update', id);
    const b = only(await readJson(c), ['name', 'defaultOwnerId', 'defaultSource', 'allowedOrigins', 'honeypotField', 'enabled']);

    const saved = await db.write(async (q) => {
      const cur = (await q(
        'select id, name, default_owner_id, default_source, allowed_origins, honeypot_field, enabled from rock.web_to_lead_form where id = $1 and tenant_id = $2 for update',
        [id, ctx.tenantId],
      )).rows[0];
      if (!cur) throw new HttpError(404, FORM_NOT_FOUND);
      const nextName = b.name === undefined ? String(cur.name) : text(b.name, 'フォーム名', 80, true);
      const nextOwnerId = b.defaultOwnerId === undefined ? String(cur.default_owner_id) : uuid(b.defaultOwnerId, '初期担当者');
      const nextSource = b.defaultSource === undefined ? String(cur.default_source) : oneOf(b.defaultSource, LEAD_SOURCES, '流入元');
      const nextOrigins = b.allowedOrigins === undefined
        ? (Array.isArray(cur.allowed_origins) ? cur.allowed_origins.map(String) : [])
        : validateAllowedOrigins(b.allowedOrigins);
      const nextHp = b.honeypotField === undefined ? String(cur.honeypot_field) : validateHoneypotField(b.honeypotField);
      const nextEnabled = b.enabled === undefined ? Boolean(cur.enabled) : bool(b.enabled, '有効');
      if (b.defaultOwnerId !== undefined) {
        const owner = (await q(
          'select id, active from rock.app_user where tenant_id = $1 and id = $2',
          [ctx.tenantId, nextOwnerId],
        )).rows[0];
        if (!owner || !owner.active) {
          throw new HttpError(422, '初期担当者には同一テナントの有効な利用者を指定してください。', 'VALIDATION_ERROR');
        }
      }
      await q(
        `update rock.web_to_lead_form
            set name = $2,
                default_owner_id = $3,
                default_source = $4,
                allowed_origins = $5::text[],
                honeypot_field = $6,
                enabled = $7,
                updated_by = $8,
                updated_at = now()
          where id = $1 and tenant_id = $9`,
        [id, nextName, nextOwnerId, nextSource, nextOrigins, nextHp, nextEnabled, ctx.userId, ctx.tenantId],
      );
      const row = (await q(
        `select ${FORM_COLS}
           from rock.web_to_lead_form f
           left join rock.app_user u on u.id = f.default_owner_id and u.tenant_id = f.tenant_id
          where f.tenant_id = $1 and f.id = $2`,
        [ctx.tenantId, id],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'web_to_lead_form.update',
        objectType: 'web_to_lead_form',
        objectId: id,
        detail: { enabled: nextEnabled, originCount: nextOrigins.length },
      });
      return formDto(row);
    });
    return c.json(saved);
  });

  app.post('/web-to-lead/forms/:id/rotate-token', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), FORM_NOT_FOUND);
    await requireAdmin(db, ctx, 'web_to_lead_form.rotate_token', id);
    const generated = newFormToken(ctx.tenantId);

    const saved = await db.write(async (q) => {
      const upd = await q(
        `update rock.web_to_lead_form
            set token_hash = $2,
                token_prefix = $3,
                updated_by = $4,
                updated_at = now()
          where id = $1 and tenant_id = $5
          returning id`,
        [id, generated.tokenHash, generated.tokenPrefix, ctx.userId, ctx.tenantId],
      );
      if (!upd.rowCount) throw new HttpError(404, FORM_NOT_FOUND);
      const row = (await q(
        `select ${FORM_COLS}
           from rock.web_to_lead_form f
           left join rock.app_user u on u.id = f.default_owner_id and u.tenant_id = f.tenant_id
          where f.tenant_id = $1 and f.id = $2`,
        [ctx.tenantId, id],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'web_to_lead_form.rotate_token',
        objectType: 'web_to_lead_form',
        objectId: id,
      });
      return formDto(row);
    });
    return c.json({ ...saved, token: generated.token });
  });

  app.delete('/web-to-lead/forms/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), FORM_NOT_FOUND);
    await requireAdmin(db, ctx, 'web_to_lead_form.delete', id);
    await db.write(async (q) => {
      const r = await q(
        'delete from rock.web_to_lead_form where id = $1 and tenant_id = $2 returning id',
        [id, ctx.tenantId],
      );
      if (!r.rowCount) throw new HttpError(404, FORM_NOT_FOUND);
      await recordAudit(q, ctx, {
        action: 'web_to_lead_form.delete',
        objectType: 'web_to_lead_form',
        objectId: id,
      });
    });
    return c.json({ ok: true });
  });
}
