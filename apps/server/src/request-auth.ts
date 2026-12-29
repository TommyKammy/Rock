import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { type Db, type Q, runWithTenant } from '@rock/db';
import { TENANT } from '@rock/db/seed';
import { type Ctx, HttpError } from './access.ts';
import { recordAudit, recordUnknownAuthAttempt } from './audit.ts';
import { logServerError, newErrorId } from './error-response.ts';
import type { AppEnv } from './env.ts';
import { resolveUser } from './usecases.ts';
import { ensureTenantPolicyLoaded } from './modules/access-policy.ts';
import { aiWorkerEnabled } from './features.ts';
import { validateDevAuthConfig } from './runtime-config.ts';
import { isUuid } from './validation.ts';

export type AuthMode = 'dev' | 'sso';
export type SessionAuthMethod = 'oidc' | 'saml';

export function getAuthMode(): AuthMode {
  const raw = (process.env.ROCK_AUTH_MODE ?? '').trim().toLowerCase();
  if (!raw || raw === 'dev') return 'dev';
  if (raw === 'sso') return 'sso';
  throw new HttpError(500, '認証モードの設定が正しくありません。');
}

/** Tenant used for SSO logins. Rock's demo has one tenant; tests may override it. */
export function authTenantId(): string {
  const raw = process.env.ROCK_TENANT_ID?.trim();
  if (raw) {
    if (!isUuid(raw)) throw new HttpError(500, 'ROCK_TENANT_ID の設定が正しくありません。');
    return raw;
  }
  return TENANT;
}

/** Public origin/base used in redirect URIs, cookies and SCIM meta.location. */
export function publicUrl(): string {
  const raw = process.env.ROCK_PUBLIC_URL?.trim();
  if (raw) return raw.replace(/\/+$/, '');
  return 'http://127.0.0.1:8790';
}

export function sessionCookieName(): string {
  return process.env.ROCK_SESSION_COOKIE?.trim() || 'rock_session';
}

export function sessionTtlSeconds(): number {
  const raw = process.env.ROCK_SESSION_TTL_SECONDS?.trim();
  if (!raw) return 8 * 60 * 60;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(500, 'ROCK_SESSION_TTL_SECONDS の設定が正しくありません。');
  return n;
}

export function secureCookies(): boolean {
  const raw = process.env.ROCK_SESSION_COOKIE_SECURE?.trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return publicUrl().startsWith('https://');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashSessionToken(token: string): string {
  return sha256Hex(token);
}

/** 32 random bytes (256 bits), URL-safe. Only the SHA-256 hash is stored in the database. */
export function newOpaqueToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ah = createHash('sha256').update(a, 'utf8').digest();
  const bh = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ah, bh);
}

/** Paths that are intentionally reachable without a Rock session. c.req.path includes /api. */
export function isPublicApiPath(path: string): boolean {
  let p = path;
  if (p === '/api') p = '/';
  else if (p.startsWith('/api/')) p = p.slice(4);
  return p === '/auth' || p.startsWith('/auth/') || p === '/scim/v2' || p.startsWith('/scim/v2/') || p === '/mcp' || p === '/v1' || p.startsWith('/v1/');
}

export type SessionRecord = {
  token: string;
  sessionId: string;
  expiresAt: Date;
  ttlSeconds: number;
};

/** Creates a session inside the caller's transaction. The raw token is returned once and never stored. */
export async function createSession(q: Q, opts: {
  tenantId: string; userId: string; authMethod: SessionAuthMethod; provider: string; ttlSeconds?: number;
}): Promise<SessionRecord> {
  const ttlSeconds = opts.ttlSeconds ?? sessionTtlSeconds();
  const token = newOpaqueToken(32);
  const tokenHash = hashSessionToken(token);
  const r = await q(
    `insert into rock.user_session (tenant_id, user_id, token_hash, auth_method, provider, expires_at)
     values ($1, $2, $3, $4, $5, now() + ($6::int * interval '1 second'))
     returning id, expires_at`,
    [opts.tenantId, opts.userId, tokenHash, opts.authMethod, opts.provider, ttlSeconds],
  );
  return { token, sessionId: r.rows[0].id, expiresAt: r.rows[0].expires_at, ttlSeconds };
}

export function setSessionCookie(c: Context<AppEnv>, token: string, ttlSeconds: number): void {
  setCookie(c, sessionCookieName(), token, {
    httpOnly: true, sameSite: 'Lax', path: '/', maxAge: ttlSeconds, secure: secureCookies(),
  });
}

export function clearSessionCookie(c: Context<AppEnv>): void {
  setCookie(c, sessionCookieName(), '', {
    httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 0, secure: secureCookies(),
  });
}

export function readSessionToken(c: Context<AppEnv>): string | undefined {
  return getCookie(c, sessionCookieName());
}

/**
 * Resolves an opaque session token on every request. A session is valid only when
 * its hash exists, it is neither revoked nor expired, and the linked user is active.
 */
export async function resolveSession(db: Db, rawToken: string | undefined): Promise<Ctx | undefined> {
  if (!rawToken || rawToken.length < 32) return undefined;
  const tokenHash = hashSessionToken(rawToken);
  return db.read(async (q) => {
    const row = (await q(
      `select s.id as session_id, s.auth_method, s.provider, u.id, u.tenant_id, u.name, u.email, u.role_id, r.name as role_name, r.is_admin,
         exists (select 1 from rock.sales_role c where c.parent_id = u.role_id and c.tenant_id = u.tenant_id) as manages
         from rock.user_session s
         join rock.app_user u on u.id = s.user_id and u.tenant_id = s.tenant_id
         join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id
        where s.token_hash = $1 and s.revoked_at is null and s.expires_at > now() and u.active`,
      [tokenHash],
    )).rows[0];
    if (!row) return undefined;
    const roles = ['rep', ...(row.manages ? ['manager'] : []), ...(row.is_admin ? ['admin'] : [])];
    return {
      tenantId: row.tenant_id, userId: row.id, name: row.name, roleId: row.role_id, roleName: row.role_name, isAdmin: row.is_admin, roles,
      authMethod: row.auth_method === 'saml' ? 'saml' : 'oidc', sessionId: row.session_id, authProvider: row.provider,
    };
  });
}

export function isUnsafeMethod(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase());
}

/**
 * CSRF defence for cookie-authenticated state changes in SSO mode (CCS v1.0 C-02e).
 * Requires Origin header to be present, non-"null", and strictly equal to ROCK_PUBLIC_URL's origin.
 */
export function assertSameOriginOrCsrf(c: Context<AppEnv>): void {
  const origin = c.req.header('origin');
  if (!origin || origin.trim().toLowerCase() === 'null') {
    throw new HttpError(403, 'リクエスト元を確認できませんでした。');
  }
  const expected = new URL(publicUrl()).origin;
  let parsed: URL;
  try { parsed = new URL(origin); } catch { throw new HttpError(403, 'リクエスト元を確認できませんでした。'); }
  if (parsed.origin !== expected || origin !== expected) {
    throw new HttpError(403, 'リクエスト元を確認できませんでした。');
  }
}

export const AI_WORKER_TOKEN_PREFIX = 'rock_aw_';

/** Detects an AI worker token in Authorization or X-Rock-Form-Token headers (case-insensitive prefix check). */
export function hasAiWorkerTokenHeader(c: Context<AppEnv>): boolean {
  const auth = (c.req.header('authorization') ?? '').trim();
  if (auth && /(?:^|\s)rock_aw_/i.test(auth)) return true;
  const formToken = (c.req.header('x-rock-form-token') ?? '').trim();
  if (formToken && /^rock_aw_/i.test(formToken)) return true;
  return false;
}

/** Paths that belong to the ADR-0008 Stage 2 AI worker API. */
export function isAgentV1Path(path: string): boolean {
  return path === '/api/agent/v1' || path.startsWith('/api/agent/v1/');
}

/** Detects any human credential (session cookie, dev header, or Web-to-Lead form token). */
function hasHumanCredential(c: Context<AppEnv>): boolean {
  const session = readSessionToken(c);
  if (session && session.trim().length > 0) return true;
  const devUser = c.req.header('x-rock-user');
  if (devUser && devUser.trim().length > 0) return true;
  const formToken = c.req.header('x-rock-form-token');
  if (formToken && formToken.trim().length > 0) return true;
  return false;
}

/**
 * Request authentication middleware.
 * - When ROCK_AI_WORKER_ENABLED=true, /api/agent/v1/* bypasses human auth/AccessKit ONLY when no human
 *   credential is present; human cookies, x-rock-user, or x-rock-form-token are rejected with 401.
 * - Rejects any request carrying an AI worker token (`rock_aw_*`) BEFORE public-path dispatch on all
 *   other paths (and on /api/agent/v1/* when the flag is OFF), even when combined with a human credential.
 * - dev: the existing x-rock-user picker (GET /api/users stays public for the picker).
 * - sso: x-rock-user is ignored; only an opaque session cookie is accepted. Public
 *   paths are /api/auth/* and /api/scim/v2/*. Unsafe methods need Origin/CSRF.
 */
export function authMiddleware(db: Db, opts: { enforceDevRuntimeGate?: boolean } = {}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.req.path === '/api/healthz') { await next(); return; }
    // ADR-0008 Stage 2: /api/agent/v1/* accepts ONLY AI worker bearer tokens when the trial flag is ON.
    // Any human session cookie, x-rock-user header, or X-Rock-Form-Token is rejected (even when combined with rock_aw_*).
    if (aiWorkerEnabled() && isAgentV1Path(c.req.path)) {
      if (hasHumanCredential(c)) {
        recordUnknownAuthAttempt('ai_worker_bearer', c.req.method, c.req.path);
        throw new HttpError(401, 'AI担当者用APIでは人の認証情報は使用できません。', 'HUMAN_CREDENTIAL_NOT_ALLOWED');
      }
      await next();
      return;
    }
    // ADR-0008 §2.3: single-point rejection before public path dispatch (blocks /api/*, /api/v1/*, /api/mcp, /api/scim/v2/*, /api/v1/web-to-lead/*).
    if (hasAiWorkerTokenHeader(c)) {
      recordUnknownAuthAttempt('ai_worker_bearer', c.req.method, c.req.path);
      throw new HttpError(401, 'AI担当者用トークンはこの入口では使用できません。', 'AI_WORKER_TOKEN_NOT_ALLOWED');
    }
    const mode = getAuthMode();
    if (isPublicApiPath(c.req.path)) {
      // SCIM sets its own tenant context per bearer token inside its wrapper. Auth routes use the single SSO tenant.
      if (c.req.path.includes('/scim/v2')) { await next(); return; }
      await runWithTenant(authTenantId(), next);
      return;
    }

    if (mode === 'dev') {
      if (opts.enforceDevRuntimeGate && validateDevAuthConfig(process.env).length > 0) {
        throw new HttpError(403, '仮ログインは現在利用できません。有効な合成データ専用宣言と手元環境の設定を確認してください。', 'DEV_AUTH_DISABLED');
      }
      if (c.req.method === 'GET' && c.req.path === '/api/users') { await runWithTenant(authTenantId(), next); return; }
      const id = c.req.header('x-rock-user');
      // app_user / sales_role are directory tables outside RLS; resolveUser runs before the tenant is known.
      const ctx = isUuid(id) ? await resolveUser(db, id) : undefined;
      if (!ctx) {
        if (id && id.trim().length > 0) recordUnknownAuthAttempt('dev_header', c.req.method, c.req.path);
        throw new HttpError(401, '利用者を選んでください。');
      }
      c.set('ctx', ctx);
      await runWithTenant(ctx.tenantId, async () => {
        await ensureTenantPolicyLoaded(db, ctx.tenantId);
        await next();
      });
      return;
    }

    // SSO is single-tenant; the session lookup itself runs inside that tenant so user_session is protected by RLS.
    const rawSessionToken = readSessionToken(c);
    const ctx = await runWithTenant(authTenantId(), () => resolveSession(db, rawSessionToken));
    if (!ctx) {
      if (rawSessionToken && rawSessionToken.length > 0) recordUnknownAuthAttempt('cookie', c.req.method, c.req.path);
      throw new HttpError(401, 'ログインしてください。');
    }
    await runWithTenant(ctx.tenantId, async () => {
      // Proposal apply enforces exact Origin itself in enterProposalApply so it can record ORIGIN_REQUIRED/ORIGIN_MISMATCH denial audits.
      const isProposalApplyRoute = c.req.method.toUpperCase() === 'POST' && /^\/api\/proposals\/[^/]+\/apply$/.test(c.req.path);
      if (isUnsafeMethod(c.req.method) && !isProposalApplyRoute) {
        try { assertSameOriginOrCsrf(c); } catch (err) {
          try {
            await db.write((q) => recordAudit(q, { tenantId: ctx.tenantId, userId: ctx.userId }, {
              actorLabel: 'auth', action: 'auth.csrf_rejected', objectType: 'http_request', outcome: 'denied',
              detail: { method: c.req.method, path: c.req.path },
            }));
          } catch (auditErr) { logServerError(newErrorId(), 'auth.csrf_audit', auditErr); }
          throw err;
        }
      }
      c.set('ctx', ctx);
      await ensureTenantPolicyLoaded(db, ctx.tenantId);
      await next();
    });
  };
}
