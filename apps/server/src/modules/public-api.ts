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
import { evaluatePublicApiGate } from '../data-policy.ts';
import { readJson } from '../http.ts';
import { sha256Hex } from '../request-auth.ts';
import { createAccount, createDeal, dealId, getDeal, listAccounts, listDeals, updateDeal } from '../usecases.ts';
import { createContact, listContacts } from './contacts.ts';
import { createTask, listTasks } from './tasks.ts';

const TOKEN_RE = /^rock_pat_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{32,})$/i;
type ApiTokenCtx = Ctx & { tokenId: string; scopes: string[] };

const UUID_SCHEMA = { type: 'string', format: 'uuid' };
const IDEMPOTENCY_PARAM = {
  name: 'Idempotency-Key',
  in: 'header',
  required: false,
  description: 'Optional idempotency key (max 128 chars). Replies are cached atomically for 24h replay window; expired keys are purged lazily on reuse.',
  schema: { type: 'string', maxLength: 128 },
};

const OPENAPI_DOC = {
  openapi: '3.1.0',
  info: {
    title: 'Rock CRM Public API',
    version: '1.0.0',
    description: 'Scoped bearer-token REST API (api:read / api:write) with AccessKit RBAC, tenant RLS, rate limiting, and atomic Idempotency-Key support.',
  },
  servers: [{ url: '/api/v1' }],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'rock_pat' },
    },
    schemas: {
      GenericObject: { type: 'object', additionalProperties: true },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/deals': {
      get: { summary: 'List visible deals', responses: { '200': { description: 'Deal array' } } },
      post: {
        summary: 'Create a deal',
        parameters: [IDEMPOTENCY_PARAM],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/GenericObject' } } } },
        responses: { '201': { description: 'Created deal' }, '409': { description: 'Idempotency conflict' }, '429': { description: 'Rate limit exceeded' } },
      },
    },
    '/deals/{id}': {
      get: {
        summary: 'Get visible deal detail',
        parameters: [{ name: 'id', in: 'path', required: true, schema: UUID_SCHEMA }],
        responses: { '200': { description: 'Deal detail' }, '404': { description: 'Not found' } },
      },
      patch: {
        summary: 'Update visible deal',
        parameters: [{ name: 'id', in: 'path', required: true, schema: UUID_SCHEMA }, IDEMPOTENCY_PARAM],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/GenericObject' } } } },
        responses: { '200': { description: 'Updated deal' }, '409': { description: 'Version or idempotency conflict' } },
      },
    },
    '/accounts': {
      get: { summary: 'List tenant accounts', responses: { '200': { description: 'Account array' } } },
      post: {
        summary: 'Create an account',
        parameters: [IDEMPOTENCY_PARAM],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/GenericObject' } } } },
        responses: { '201': { description: 'Created account' } },
      },
    },
    '/contacts': {
      get: { summary: 'List visible contacts', responses: { '200': { description: 'Contact array' } } },
      post: {
        summary: 'Create a contact',
        parameters: [IDEMPOTENCY_PARAM],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/GenericObject' } } } },
        responses: { '201': { description: 'Created contact' } },
      },
    },
    '/tasks': {
      get: { summary: 'List visible tasks', responses: { '200': { description: 'Task array' } } },
      post: {
        summary: 'Create a task',
        parameters: [IDEMPOTENCY_PARAM],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/GenericObject' } } } },
        responses: { '201': { description: 'Created task' } },
      },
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
  exec: (txDb: Db) => Promise<unknown>,
  onReplay: (cached: Record<string, any>) => Promise<unknown>,
) {
  const rawKey = (c.req.header('idempotency-key') ?? '').trim();
  if (!rawKey) {
    const data = await exec(db);
    return c.json(data, statusOnCreate);
  }
  if (rawKey.length > 128) {
    throw new HttpError(422, 'Idempotency-Key は128文字以内で指定してください。', 'VALIDATION_ERROR');
  }
  const keyHash = sha256Hex(rawKey);
  const requestHash = sha256Hex(JSON.stringify(body ?? null));
  const method = c.req.method.toUpperCase();
  const path = c.req.path;

  // Single-transaction atomic idempotency: reservation, business mutation, and stored response commit or roll back together.
  const outcome = await db.write(async (q) => {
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
    if (!ins.rowCount || !ins.rows[0]?.id) {
      const existing = (await q(
        `select request_hash, status_code, response_json
           from rock.api_idempotency_key
          where tenant_id = $1 and token_id = $2 and method = $3 and path = $4 and key_hash = $5`,
        [ctx.tenantId, ctx.tokenId, method, path, keyHash],
      )).rows[0];
      return { replayed: true as const, existing };
    }
    const idemId = String(ins.rows[0].id);
    // Run the usecase inside this SAME DB transaction; any thrown error rolls back both mutation and reservation.
    const txDb: Db = {
      ...db,
      read: (fn) => fn(q),
      write: (fn) => fn(q),
      app: undefined,
    };
    const data = await exec(txDb);
    await q(
      `update rock.api_idempotency_key set status_code = $3, response_json = $4::jsonb where id = $1 and tenant_id = $2`,
      [idemId, ctx.tenantId, statusOnCreate, JSON.stringify(data)],
    );
    return { replayed: false as const, data };
  });

  if (outcome.replayed) {
    const ex = outcome.existing;
    if (!ex || Number(ex.status_code) === 0) {
      throw new HttpError(409, '同じ Idempotency-Key の処理が進行中です。', 'IDEMPOTENCY_IN_PROGRESS');
    }
    if (ex.request_hash !== requestHash) {
      throw new HttpError(409, '同じ Idempotency-Key が異なるリクエスト内容で使用されています。', 'IDEMPOTENCY_KEY_CONFLICT');
    }
    // Revalidate live visibility and AccessKit field projection before disclosing cached JSON.
    const reprojected = await onReplay((ex.response_json ?? {}) as Record<string, any>);
    return c.json(reprojected, ex.status_code as 200 | 201);
  }
  return c.json(outcome.data, statusOnCreate);
}

export function mountPublicApi(app: Hono<AppEnv>, db: Db): void {
  const v1 = new Hono<AppEnv>();

  // OpenAPI 3.1 JSON & Scalar interactive reference UI (no tenant data exposed).
  v1.get('/openapi.json', (c) => c.json(OPENAPI_DOC));
  v1.get('/docs', Scalar({ url: '/api/v1/openapi.json', theme: 'default' }));

  // Channel-separated egress gate (decoupled from AI/MCP) + scoped bearer auth for all /api/v1/* CRM endpoints.
  v1.use('*', async (c, next) => {
    if (c.req.path.endsWith('/openapi.json') || c.req.path.endsWith('/docs')) return next();
    const envGate = await evaluatePublicApiGate(db);
    if (!envGate.allowed) {
      throw new HttpError(403, envGate.message ?? '外部 API は現在無効です。', envGate.reason === 'emergency_stopped' ? 'EMERGENCY_STOPPED' : 'EXTERNAL_API_DISABLED');
    }
    const raw = bearerFrom(c);
    const tokenCtx = await resolveApiToken(db, raw);
    if (!tokenCtx) {
      recordUnknownAuthAttempt('mcp_bearer', c.req.method, c.req.path);
      throw new HttpError(401, '有効な API トークンが必要です。', 'UNAUTHORIZED');
    }
    const tenantGate = await evaluatePublicApiGate(db, tokenCtx.tenantId);
    if (!tenantGate.allowed) {
      throw new HttpError(403, tenantGate.message ?? 'このテナントの業務 Public API 連携は有効ではありません。', tenantGate.reason === 'emergency_stopped' ? 'EMERGENCY_STOPPED' : 'EXTERNAL_API_DISABLED');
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

  const replayDeal = async (ctx: Ctx, cached: Record<string, any>) => {
    const id = dealId(String(cached.id ?? ''));
    return getDeal(db, ctx, id);
  };
  const replayAccount = async (ctx: Ctx, cached: Record<string, any>) => {
    const targetId = String(cached.id ?? '');
    const items = await listAccounts(db, ctx);
    const found = items.find((item) => String(item.id) === targetId);
    if (!found) throw new HttpError(404, '取引先が見つかりません。');
    return found;
  };
  const replayContact = async (ctx: Ctx, cached: Record<string, any>) => {
    const targetId = String(cached.id ?? '');
    const items = await listContacts(db, ctx, {});
    const found = items.find((item) => String(item.id) === targetId);
    if (!found) throw new HttpError(404, '担当者が見つかりません。');
    return found;
  };
  const replayTask = async (ctx: Ctx, cached: Record<string, any>) => {
    const targetId = String(cached.id ?? '');
    const items = await listTasks(db, ctx);
    const found = items.find((item) => String(item.id) === targetId);
    if (!found) throw new HttpError(404, 'タスクが見つかりません。');
    return found;
  };

  v1.get('/deals', async (c) => c.json(await listDeals(db, c.var.ctx)));
  v1.post('/deals', async (c) => {
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 201, (txDb) => createDeal(txDb, c.var.ctx, body), (cached) => replayDeal(c.var.ctx, cached));
  });
  v1.get('/deals/:id', async (c) => c.json(await getDeal(db, c.var.ctx, dealId(c.req.param('id')))));
  v1.patch('/deals/:id', async (c) => {
    const id = dealId(c.req.param('id'));
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 200, (txDb) => updateDeal(txDb, c.var.ctx, id, body), (cached) => replayDeal(c.var.ctx, cached));
  });

  v1.get('/accounts', async (c) => c.json(await listAccounts(db, c.var.ctx)));
  v1.post('/accounts', async (c) => {
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 201, (txDb) => createAccount(txDb, c.var.ctx, body), (cached) => replayAccount(c.var.ctx, cached));
  });

  v1.get('/contacts', async (c) => c.json(await listContacts(db, c.var.ctx, { accountId: c.req.query('accountId'), q: c.req.query('q') })));
  v1.post('/contacts', async (c) => {
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 201, (txDb) => createContact(txDb, c.var.ctx, body), (cached) => replayContact(c.var.ctx, cached));
  });

  v1.get('/tasks', async (c) => c.json(await listTasks(db, c.var.ctx)));
  v1.post('/tasks', async (c) => {
    const body = await readJson(c);
    return withIdempotency(db, c, c.var.ctx as ApiTokenCtx, body, 201, (txDb) => createTask(txDb, c.var.ctx, body), (cached) => replayTask(c.var.ctx, cached));
  });

  app.route('/v1', v1);
}
