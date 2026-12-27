// Phase C2: Write-capable Public API v1 with scoped bearer tokens, rate limiting (hono-rate-limiter MIT),
// Idempotency-Key persistence, OpenAPI 3.1 spec (hono-openapi MIT), and Scalar API reference UI (@scalar/hono-api-reference MIT).
// All CRM routes reuse existing usecases so AccessKit, Layer-2 visibility, RLS, dto-guard, and audits apply identically.
import { Scalar } from '@scalar/hono-api-reference';
import { type Context, Hono } from 'hono';
import { rateLimiter } from 'hono-rate-limiter';
import { type Db, runWithTenant } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError } from '../access.ts';
import { recordAudit, recordUnknownAuthAttempt } from '../audit.ts';
import { evaluateMcpGate } from '../data-policy.ts';
import { readJson } from '../http.ts';
import { sha256Hex } from '../request-auth.ts';
import { createAccount, createDeal, dealId, getDeal, listAccounts, listDeals, updateDeal } from '../usecases.ts';
import { createContact, listContacts } from './contacts.ts';
import { createTask, listTasks } from './tasks.ts';

const TOKEN_RE = /^rock_pat_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{32,})$/i;
type ApiTokenCtx = Ctx & { tokenId: string; scopes: string[] };

const OPENAPI_DOC = {
  openapi: '3.1.0',
  info: {
    title: 'Rock CRM Public API',
    version: '1.0.0',
    description: 'Scoped bearer-token REST API (api:read / api:write) with AccessKit RBAC, tenant RLS, rate limiting, and Idempotency-Key support.',
  },
  servers: [{ url: '/api/v1' }],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'rock_pat' },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/deals': {
      get: { summary: 'List visible deals', responses: { '200': { description: 'Deal array' } } },
      post: { summary: 'Create a deal (supports Idempotency-Key)', responses: { '201': { description: 'Created deal' } } },
    },
    '/deals/{id}': {
      get: { summary: 'Get visible deal detail', responses: { '200': { description: 'Deal detail' }, '404': { description: 'Not found' } } },
      patch: { summary: 'Update visible deal (supports Idempotency-Key)', responses: { '200': { description: 'Updated deal' } } },
    },
    '/accounts': {
      get: { summary: 'List tenant accounts', responses: { '200': { description: 'Account array' } } },
      post: { summary: 'Create an account (supports Idempotency-Key)', responses: { '201': { description: 'Created account' } } },
    },
    '/contacts': {
      get: { summary: 'List visible contacts', responses: { '200': { description: 'Contact array' } } },
      post: { summary: 'Create a contact (supports Idempotency-Key)', responses: { '201': { description: 'Created contact' } } },
    },
    '/tasks': {
      get: { summary: 'List visible tasks', responses: { '200': { description: 'Task array' } } },
      post: { summary: 'Create a task (supports Idempotency-Key)', responses: { '201': { description: 'Created task' } } },
    },
  },
};

async function resolveApiToken(db: Db, raw: string | undefined): Promise<ApiTokenCtx | null> {
  if (!raw) return null;
  const m = TOKEN_RE.exec(raw);
  if (!m) return null;
  const tenantId = m[1].toLowerCase();
  const hash = sha256Hex(raw);
  return runWithTenant(tenantId, () => db.read(async (q) => {
    const r = (await q(
      `select t.id as token_id, t.scopes, u.id, u.name, u.role_id, sr.name as role_name, sr.is_admin,
              exists (select 1 from rock.sales_role c where c.parent_id = u.role_id and c.tenant_id = u.tenant_id) as manages
         from rock.api_token t
         join rock.app_user u on u.id = t.user_id and u.tenant_id = t.tenant_id
         join rock.sales_role sr on sr.id = u.role_id and sr.tenant_id = u.tenant_id
        where t.tenant_id = $1 and t.token_hash = $2 and t.revoked_at is null and t.expires_at > now() and u.active`,
      [tenantId, hash],
    )).rows[0];
    if (!r) return null;
    const scopes = Array.isArray(r.scopes) ? r.scopes.map(String) : [];
    const roles = ['rep', ...(r.manages ? ['manager'] : []), ...(r.is_admin ? ['admin'] : [])];
    return {
      tenantId,
      userId: String(r.id),
      name: String(r.name),
      roleId: String(r.role_id),
      roleName: String(r.role_name),
      isAdmin: Boolean(r.is_admin),
      roles,
      authMethod: 'api_token' as const,
      tokenId: String(r.token_id),
      scopes,
    };
  }));
}

function bearerFrom(c: Context<AppEnv>): string | undefined {
  const h = c.req.header('authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m?.[1];
}

async function withIdempotency(
  db: Db,
  c: Context<AppEnv>,
  ctx: ApiTokenCtx,
  body: unknown,
  statusOnCreate: 200 | 201,
  exec: () => Promise<unknown>,
) {
  const rawKey = (c.req.header('idempotency-key') ?? '').trim();
  if (!rawKey) {
    const data = await exec();
    return c.json(data, statusOnCreate);
  }
  if (rawKey.length > 128) {
    throw new HttpError(422, 'Idempotency-Key は128文字以内で指定してください。', 'VALIDATION_ERROR');
  }
  const keyHash = sha256Hex(rawKey);
  const requestHash = sha256Hex(JSON.stringify(body ?? null));
  const method = c.req.method.toUpperCase();
  const path = c.req.path;

  // Atomic reservation: delete expired entry if any, then attempt INSERT with status_code=0 (in-progress).
  // Exactly one concurrent caller wins the INSERT; all others either replay the finished response or receive 409.
  const reserved = await db.write(async (q) => {
    await q(
      `delete from rock.api_idempotency_key
        where tenant_id = $1 and token_id = $2 and method = $3 and path = $4 and key_hash = $5 and expires_at <= now()`,
      [ctx.tenantId, ctx.tokenId, method, path, keyHash],
    );
    const ins = await q(
      `insert into rock.api_idempotency_key (tenant_id, token_id, method, path, key_hash, request_hash, status_code, response_json, expires_at)
       values ($1, $2, $3, $4, $5, $6, 0, '{}'::jsonb, now() + interval '24 hours')
       on conflict (tenant_id, token_id, method, path, key_hash) do nothing
       returning id`,
      [ctx.tenantId, ctx.tokenId, method, path, keyHash, requestHash],
    );
    if (ins.rowCount && ins.rows[0]?.id) {
      return { won: true as const, id: String(ins.rows[0].id) };
    }
    const existing = (await q(
      `select request_hash, status_code, response_json
         from rock.api_idempotency_key
        where tenant_id = $1 and token_id = $2 and method = $3 and path = $4 and key_hash = $5`,
      [ctx.tenantId, ctx.tokenId, method, path, keyHash],
    )).rows[0];
    return { won: false as const, existing };
  });

  if (!reserved.won) {
    const ex = reserved.existing;
    if (!ex || Number(ex.status_code) === 0) {
      throw new HttpError(409, '同じ Idempotency-Key の処理が進行中です。', 'IDEMPOTENCY_IN_PROGRESS');
    }
    if (ex.request_hash !== requestHash) {
      throw new HttpError(409, '同じ Idempotency-Key が異なるリクエスト内容で使用されています。', 'IDEMPOTENCY_KEY_CONFLICT');
    }
    return c.json(ex.response_json, ex.status_code as 200 | 201);
  }

  let data: unknown;
  try {
    data = await exec();
  } catch (e) {
    // Release reservation so the client can safely retry after fixing the error.
    await db.write((q) => q('delete from rock.api_idempotency_key where id = $1 and tenant_id = $2', [reserved.id, ctx.tenantId])).catch(() => undefined);
    throw e;
  }
  await db.write((q) => q(
    `update rock.api_idempotency_key set status_code = $3, response_json = $4::jsonb where id = $1 and tenant_id = $2`,
    [reserved.id, ctx.tenantId, statusOnCreate, JSON.stringify(data)],
  ));
  return c.json(data, statusOnCreate);
}

export function mountPublicApi(app: Hono<AppEnv>, db: Db): void {
  const v1 = new Hono<AppEnv>();

  // OpenAPI 3.1 JSON & Scalar interactive reference UI (no tenant data exposed).
  v1.get('/openapi.json', (c) => c.json(OPENAPI_DOC));
  v1.get('/docs', Scalar({ url: '/api/v1/openapi.json', theme: 'default' }));

  // ADR-0006 runtime egress gate + scoped bearer authentication for all /api/v1/* CRM endpoints.
  v1.use('*', async (c, next) => {
    if (c.req.path.endsWith('/openapi.json') || c.req.path.endsWith('/docs')) return next();
    const gate = await evaluateMcpGate(db);
    if (!gate.allowed) {
      throw new HttpError(403, gate.message ?? '外部 API は現在無効です。', gate.reason ?? 'EXTERNAL_API_DISABLED');
    }
    const raw = bearerFrom(c);
    const tokenCtx = await resolveApiToken(db, raw);
    if (!tokenCtx) {
      recordUnknownAuthAttempt('mcp_bearer', c.req.method, c.req.path);
      throw new HttpError(401, '有効な API トークンが必要です。', 'UNAUTHORIZED');
    }
    const isRead = c.req.method === 'GET' || c.req.method === 'HEAD';
    const requiredScope = isRead ? 'api:read' : 'api:write';
    if (!tokenCtx.scopes.includes(requiredScope)) {
      throw new HttpError(403, `この操作にはスコープ ${requiredScope} が必要です。`, 'NO_GRANT');
    }
    // Fail-closed pre-disclosure audit before serving/returning CRM payloads via Public API.
    await runWithTenant(tokenCtx.tenantId, () => db.write((q) => recordAudit(q, tokenCtx, {
      action: 'public_api.request',
      objectType: 'public_api',
      objectId: tokenCtx.tokenId,
      detail: { method: c.req.method, path: c.req.path.slice(0, 120), scope: requiredScope },
    })));
    c.set('ctx', tokenCtx);
    return runWithTenant(tokenCtx.tenantId, () => next());
  });

  // Per-token sliding rate limit powered by hono-rate-limiter (MIT).
  const limitPerMin = (() => {
    const raw = Number(process.env.ROCK_PUBLIC_API_RATE_LIMIT_PER_MIN ?? 60);
    return Number.isInteger(raw) && raw >= 1 && raw <= 10_000 ? raw : 60;
  })();
  v1.use('*', rateLimiter<AppEnv>({
    windowMs: 60_000,
    limit: limitPerMin,
    standardHeaders: 'draft-6',
    keyGenerator: (c) => {
      const ctx = c.get('ctx') as ApiTokenCtx | undefined;
      return ctx?.tokenId ?? c.req.header('x-forwarded-for')?.split(',')[0].trim() ?? 'anon';
    },
    handler: (c) => c.json({ error: 'リクエスト回数の上限を超えました。しばらくしてからお試しください。', code: 'RATE_LIMIT_EXCEEDED' }, 429),
  }));

  v1.get('/deals', async (c) => c.json(await listDeals(db, c.var.ctx)));
  v1.post('/deals', async (c) => {
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 201, () => createDeal(db, c.var.ctx, body));
  });
  v1.get('/deals/:id', async (c) => c.json(await getDeal(db, c.var.ctx, dealId(c.req.param('id')))));
  v1.patch('/deals/:id', async (c) => {
    const id = dealId(c.req.param('id'));
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 200, () => updateDeal(db, c.var.ctx, id, body));
  });

  v1.get('/accounts', async (c) => c.json(await listAccounts(db, c.var.ctx)));
  v1.post('/accounts', async (c) => {
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 201, () => createAccount(db, c.var.ctx, body));
  });

  v1.get('/contacts', async (c) => c.json(await listContacts(db, c.var.ctx, { accountId: c.req.query('accountId'), q: c.req.query('q') })));
  v1.post('/contacts', async (c) => {
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 201, () => createContact(db, c.var.ctx, body));
  });

  v1.get('/tasks', async (c) => c.json(await listTasks(db, c.var.ctx)));
  v1.post('/tasks', async (c) => {
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 201, () => createTask(db, c.var.ctx, body));
  });

  app.route('/v1', v1);
}
