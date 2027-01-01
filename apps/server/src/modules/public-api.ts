// Phase C2: Write-capable Public API v1 with scoped bearer tokens, rate limiting (hono-rate-limiter MIT),
// Idempotency-Key persistence, OpenAPI 3.1 spec, and a self-hosted strict-CSP API reference UI (no external CDN or inline scripts).
// All CRM routes reuse existing usecases so AccessKit, Layer-2 visibility, RLS, dto-guard, and audits apply identically.
import { type Context, Hono } from 'hono';
import { rateLimiter } from 'hono-rate-limiter';
import { type Db, runWithTenant } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { type Ctx, HttpError } from '../access.ts';
import { recordAudit, recordUnknownAuthAttempt, throwDenied } from '../audit.ts';
import { evaluatePublicApiGate } from '../data-policy.ts';
import { readJson } from '../http.ts';
import { convertLockConflictError } from '../lock-conflict.ts';
import { sha256Hex } from '../request-auth.ts';
import { createAccount, createDeal, dealId, getDeal, listAccounts, listDeals, updateDeal } from '../usecases.ts';
import { createContact, listContacts } from './contacts.ts';
import { createTask, listTasks } from './tasks.ts';
import { ensureTenantPolicyLoaded } from './access-policy.ts';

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
  let reserved = false;
  let outcome: { replayed: true; existing: any } | { replayed: false; data: unknown };
  try {
    outcome = await db.write(async (q) => {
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
      reserved = true;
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
  } catch (e) {
    if (reserved) convertLockConflictError(e, `${method} ${path}`);
    throw e;
  }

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

const API_DOCS_HTML = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Rock CRM Public API Reference</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; line-height: 1.5; }
    body { margin: 0; padding: 24px; max-width: 960px; margin-inline: auto; }
    header { border-bottom: 1px solid color-mix(in srgb, currentColor 18%, transparent); padding-bottom: 16px; margin-bottom: 24px; }
    h1 { margin: 0 0 4px; font-size: 1.5rem; }
    .meta { opacity: 0.75; font-size: 0.9rem; margin: 0; }
    .card { border: 1px solid color-mix(in srgb, currentColor 18%, transparent); border-radius: 8px; padding: 14px 16px; margin-bottom: 14px; }
    .op-head { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
    .badge { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.75rem; font-weight: 700; padding: 2px 8px; border-radius: 4px; border: 1px solid currentColor; text-transform: uppercase; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.85rem; }
    pre { overflow-x: auto; padding: 10px; border-radius: 6px; background: color-mix(in srgb, currentColor 8%, transparent); margin: 8px 0 0; }
    label { display: block; font-size: 0.85rem; font-weight: 600; margin: 10px 0 4px; }
    input, select, textarea { width: 100%; box-sizing: border-box; font: inherit; padding: 6px 8px; border-radius: 6px; border: 1px solid color-mix(in srgb, currentColor 28%, transparent); background: transparent; color: inherit; }
    textarea { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; min-height: 88px; }
    button { margin-top: 12px; padding: 8px 14px; border-radius: 6px; border: 1px solid currentColor; background: transparent; color: inherit; cursor: pointer; font-weight: 600; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
    .muted { opacity: 0.75; font-size: 0.85rem; }
  </style>
</head>
<body>
  <main id="app">
    <p>OpenAPI 仕様を読み込み中です…</p>
    <noscript>
      <p>JavaScript が無効な場合は <a href="/api/v1/openapi.json">OpenAPI 3.1 JSON</a> を直接参照してください。</p>
    </noscript>
  </main>
  <script type="module" src="/api/v1/docs/app.js"></script>
</body>
</html>`;

const API_DOCS_JS = `const root = document.getElementById('app');

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === 'className') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function renderList(title, items) {
  if (!items.length) return null;
  return el('div', {}, [
    el('div', { className: 'muted', text: title }),
    el('ul', {}, items.map((item) => el('li', { text: item }))),
  ]);
}

async function main() {
  if (!root) return;
  const res = await fetch('/api/v1/openapi.json', { headers: { accept: 'application/json' } });
  if (!res.ok) {
    root.replaceChildren(el('p', { text: 'OpenAPI 仕様の取得に失敗しました: HTTP ' + res.status }));
    return;
  }
  const spec = await res.json();
  const basePath = (spec.servers && spec.servers[0] && typeof spec.servers[0].url === 'string')
    ? spec.servers[0].url.replace(/\\/$/, '')
    : '/api/v1';

  const header = el('header', {}, [
    el('h1', { text: spec.info?.title || 'Rock CRM Public API' }),
    el('p', { className: 'meta', text: 'Version ' + (spec.info?.version || '-') + ' — OpenAPI ' + (spec.openapi || '3.1.0') }),
    spec.info?.description ? el('p', { text: spec.info.description }) : null,
    el('p', { className: 'muted', text: '認証方式: Bearer トークン（スコープ: api:read / api:write）。仕様 JSON: ' }),
  ]);
  header.lastElementChild?.append(el('a', { href: '/api/v1/openapi.json', text: '/api/v1/openapi.json' }));

  const operations = [];
  const pathCards = [];
  for (const [pathKey, methods] of Object.entries(spec.paths || {})) {
    for (const [method, op] of Object.entries(methods || {})) {
      const upper = method.toUpperCase();
      operations.push({ method: upper, path: pathKey });
      const params = (op.parameters || []).map((p) => {
        const req = p.required ? ' (required)' : '';
        const desc = p.description ? ' — ' + p.description : '';
        return p.in + ' ' + p.name + req + desc;
      });
      const responses = Object.entries(op.responses || {}).map(([code, detail]) =>
        code + ': ' + (detail && detail.description ? detail.description : '')
      );
      const bodyNote = op.requestBody ? ['application/json'] : [];
      pathCards.push(el('section', { className: 'card' }, [
        el('div', { className: 'op-head' }, [
          el('span', { className: 'badge', text: upper }),
          el('code', { text: basePath + pathKey }),
          op.summary ? el('span', { className: 'muted', text: op.summary }) : null,
        ]),
        renderList('Parameters', params),
        renderList('Request Body', bodyNote),
        renderList('Responses', responses),
      ]));
    }
  }

  const methodSelect = el('select', { id: 'try-method' }, [
    ...['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].map((m) => el('option', { value: m, text: m })),
  ]);
  const pathInput = el('input', {
    id: 'try-path',
    type: 'text',
    value: operations[0] ? basePath + operations[0].path : basePath + '/deals',
    placeholder: '/api/v1/deals',
  });
  const tokenInput = el('input', {
    id: 'try-token',
    type: 'password',
    autocomplete: 'off',
    placeholder: '任意: Bearer トークン',
  });
  const idemInput = el('input', {
    id: 'try-idem',
    type: 'text',
    autocomplete: 'off',
    placeholder: '任意: Idempotency-Key',
  });
  const bodyInput = el('textarea', {
    id: 'try-body',
    placeholder: '{"name": "Example"}',
  });
  const outputPre = el('pre', { text: 'まだリクエストは送信されていません。' });
  const sendBtn = el('button', { type: 'submit', text: '送信（同一オリジン）' });

  const form = el('form', { className: 'card' }, [
    el('h2', { text: 'インタラクティブ試行（同一オリジン）' }),
    el('p', { className: 'muted', text: 'トークンはブラウザのメモリ上でのみ使用し、保存しません。' }),
    el('div', { className: 'grid' }, [
      el('div', {}, [el('label', { for: 'try-method', text: 'Method' }), methodSelect]),
      el('div', {}, [el('label', { for: 'try-path', text: 'Path' }), pathInput]),
    ]),
    el('div', { className: 'grid' }, [
      el('div', {}, [el('label', { for: 'try-token', text: 'Bearer Token' }), tokenInput]),
      el('div', {}, [el('label', { for: 'try-idem', text: 'Idempotency-Key' }), idemInput]),
    ]),
    el('label', { for: 'try-body', text: 'JSON Body（POST/PATCH/PUT）' }),
    bodyInput,
    sendBtn,
    outputPre,
  ]);

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const targetPath = pathInput.value.trim();
    if (!targetPath.startsWith('/api/v1/')) {
      outputPre.textContent = '同一オリジンの /api/v1/ パスのみ送信できます。';
      return;
    }
    const method = methodSelect.value;
    const headers = { accept: 'application/json' };
    const token = tokenInput.value.trim();
    if (token) headers.authorization = 'Bearer ' + token;
    const idem = idemInput.value.trim();
    if (idem) headers['idempotency-key'] = idem;

    const init = { method, headers };
    if (method !== 'GET' && method !== 'HEAD') {
      const rawBody = bodyInput.value.trim();
      if (rawBody) {
        headers['content-type'] = 'application/json';
        init.body = rawBody;
      }
    }
    outputPre.textContent = '送信中…';
    try {
      const resp = await fetch(targetPath, init);
      const text = await resp.text();
      let formatted = text;
      try { formatted = JSON.stringify(JSON.parse(text), null, 2); } catch { /* leave raw */ }
      outputPre.textContent = 'HTTP ' + resp.status + ' ' + resp.statusText + '\\n\\n' + formatted;
    } catch (err) {
      outputPre.textContent = '通信エラー: ' + (err && err.message ? err.message : String(err));
    }
  });

  const rawDetails = el('details', { className: 'card' }, [
    el('summary', { text: 'OpenAPI 3.1 JSON を表示' }),
    el('pre', { text: JSON.stringify(spec, null, 2) }),
  ]);

  root.replaceChildren(
    header,
    el('h2', { text: 'Endpoints' }),
    ...pathCards,
    form,
    rawDetails,
  );
}

main().catch((err) => {
  if (root) root.replaceChildren(el('p', { text: '初期化エラー: ' + (err && err.message ? err.message : String(err)) }));
});
`;

export function mountPublicApi(app: Hono<AppEnv>, db: Db): void {
  const v1 = new Hono<AppEnv>();

  // OpenAPI 3.1 JSON & self-hosted strict-CSP interactive reference UI (no tenant data, CDN, or inline script).
  v1.get('/openapi.json', (c) => c.json(OPENAPI_DOC));
  v1.get('/docs', (c) => c.html(API_DOCS_HTML));
  v1.get('/docs/app.js', (c) => {
    c.header('Content-Type', 'application/javascript; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=300');
    return c.body(API_DOCS_JS);
  });

  // Channel-separated egress gate (decoupled from AI/MCP) + scoped bearer auth for all /api/v1/* CRM endpoints.
  v1.use('*', async (c, next) => {
    if (c.req.path === '/api/v1/openapi.json' || c.req.path === '/api/v1/docs' || c.req.path === '/api/v1/docs/app.js') return next();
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
    c.set('ctx', tokenCtx);
    return runWithTenant(tokenCtx.tenantId, async () => {
      await ensureTenantPolicyLoaded(db, tokenCtx.tenantId);
      const tenantGate = await evaluatePublicApiGate(db, tokenCtx.tenantId);
      if (!tenantGate.allowed) {
        const errCode = tenantGate.reason === 'emergency_stopped' ? 'EMERGENCY_STOPPED' : 'EXTERNAL_API_DISABLED';
        await throwDenied(db, tokenCtx, {
          action: 'public_api.request',
          objectType: 'public_api',
          objectId: tokenCtx.tokenId,
          detail: { method: c.req.method, path: c.req.path.slice(0, 120), reason: tenantGate.reason },
        }, new HttpError(403, tenantGate.message ?? 'このテナントの業務 Public API 連携は有効ではありません。', errCode));
      }
      const isRead = c.req.method === 'GET' || c.req.method === 'HEAD';
      const requiredScope = isRead ? 'api:read' : 'api:write';
      if (!tokenCtx.scopes.includes(requiredScope)) {
        await throwDenied(db, tokenCtx, {
          action: 'public_api.request',
          objectType: 'public_api',
          objectId: tokenCtx.tokenId,
          detail: { method: c.req.method, path: c.req.path.slice(0, 120), reason: 'NO_GRANT', requiredScope },
        }, new HttpError(403, `この操作にはスコープ ${requiredScope} が必要です。`, 'NO_GRANT'));
      }
      // Fail-closed pre-disclosure audit before serving/returning CRM payloads via Public API.
      await db.write((q) => recordAudit(q, tokenCtx, {
        action: 'public_api.request',
        objectType: 'public_api',
        objectId: tokenCtx.tokenId,
        detail: { method: c.req.method, path: c.req.path.slice(0, 120), scope: requiredScope },
      }));
      return next();
    });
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
