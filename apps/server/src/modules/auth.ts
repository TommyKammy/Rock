import { readFileSync } from 'node:fs';
import { inflateRawSync, inflateSync } from 'node:zlib';
import type { Context, Hono } from 'hono';
import * as oidc from 'openid-client';
import { SAML, ValidateInResponseTo, type CacheItem, type CacheProvider, type Profile } from '@node-saml/node-saml';
import type { Db, Q } from '@rock/db';
import { HttpError } from '../access.ts';
import { emitAuditWriteAlert, emitEvent, recordAudit, type AuditOutcome } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import {
  assertSameOriginOrCsrf, authTenantId, clearSessionCookie, createSession, getAuthMode, hashSessionToken,
  publicUrl, readSessionToken, setSessionCookie, sha256Hex,
  type SessionRecord,
} from '../request-auth.ts';
import { jsonError, logServerError, newErrorId } from '../error-response.ts';
import { isTestIdpUrl, isProduction, testIdpAllowed } from '../runtime-config.ts';
import { safeRequest } from '../ai-safe-http.ts';
import type dns from 'node:dns';

function authError(c: Context<AppEnv>, status: number, error: string, code: string, cause?: unknown, context?: string): Response {
  const errorId = newErrorId();
  logServerError(errorId, context ?? `auth ${c.req.method} ${c.req.path}`, cause ?? error, { status, code });
  return jsonError(c, status, error, code, { errorId, alreadyLogged: true });
}

const OIDC_TX_TTL_MINUTES = 10;
const SAML_TX_TTL_MINUTES = 10;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function env(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined ? undefined : v.trim();
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === '') return fallback;
  const v = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new Error('invalid boolean environment value');
}

function parseNonNegativeIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid integer environment value');
  return n;
}

function loginSuccessRedirect(): string {
  const raw = env('ROCK_LOGIN_SUCCESS_REDIRECT');
  if (raw && raw.startsWith('/') && !raw.startsWith('//')) return raw;
  return '/';
}

const ALLOWED_OIDC_IDP_ERRORS = new Set([
  'access_denied', 'invalid_request', 'unauthorized_client', 'unsupported_response_type',
  'invalid_scope', 'server_error', 'temporarily_unavailable', 'login_required',
  'interaction_required', 'consent_required', 'account_selection_required',
]);

async function auditAuthFailure(db: Db, tenantId: string, action: string, outcome: AuditOutcome, detail: Record<string, unknown>): Promise<void> {
  try {
    await db.write((q) => recordAudit(q, { tenantId, userId: null }, {
      actorLabel: 'auth', action, objectType: 'auth', outcome, detail: { operation: 'auth', ...detail },
    }));
  } catch (e) {
    const errorId = newErrorId();
    logServerError(errorId, 'auth.audit', e, { action, outcome });
    emitAuditWriteAlert(errorId, 'auth.audit', { action, outcome });
  }
}

// ---------------------------------------------------------------------------
// OIDC

type OidcConfig = {
  tenantId: string; issuer: string; clientId: string; clientSecret: string; scopes: string; redirectUri: string;
};

function oidcConfig(): OidcConfig {
  const tenantId = authTenantId();
  const issuerRaw = env('ROCK_OIDC_ISSUER');
  const clientId = env('ROCK_OIDC_CLIENT_ID');
  if (!issuerRaw || !clientId) throw new Error('ROCK_OIDC_ISSUER and ROCK_OIDC_CLIENT_ID are required');
  let issuerUrl: URL;
  try { issuerUrl = new URL(issuerRaw); } catch { throw new Error('ROCK_OIDC_ISSUER is not a URL'); }
  if (issuerUrl.protocol !== 'https:' && !(issuerUrl.protocol === 'http:' && isLoopbackHost(issuerUrl.hostname))) {
    throw new Error('ROCK_OIDC_ISSUER must be HTTPS (loopback HTTP is allowed for tests)');
  }
  if (isTestIdpUrl(issuerRaw) && !testIdpAllowed()) {
    throw new Error('Test/local/non-HTTPS OIDC IdP is allowed only when ROCK_ENV=test');
  }
  const issuer = issuerRaw.replace(/\/+$/, '');
  const clientSecret = process.env.ROCK_OIDC_CLIENT_SECRET ?? '';
  const scopes = env('ROCK_OIDC_SCOPES') || 'openid profile email';
  if (!scopes.split(/\s+/).includes('openid')) throw new Error('ROCK_OIDC_SCOPES must include openid');
  const redirectUri = env('ROCK_OIDC_REDIRECT_URI') || publicUrl() + '/api/auth/oidc/callback';
  return { tenantId, issuer, clientId, clientSecret, scopes, redirectUri };
}

export function oidcAllowedHosts(issuerUrl: URL): string[] {
  const extra = (process.env.ROCK_OIDC_ALLOWED_HOSTS ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  return [issuerUrl.host.toLowerCase(), ...extra];
}

export function buildOidcSafeFetch(issuerUrl: URL, lookupImpl?: typeof dns.lookup): (urlInput: string, init?: { method?: string; headers?: Record<string, string> | Headers | [string, string][]; body?: unknown; redirect?: string; signal?: AbortSignal }) => Promise<Response> {
  const allowedHosts = oidcAllowedHosts(issuerUrl);
  return async (urlInput, init) => {
    const urlStr = typeof urlInput === 'string' ? urlInput : String(urlInput);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((value, key) => { headers[key] = value; });
      } else if (Array.isArray(init.headers)) {
        for (const [key, value] of init.headers as [string, string][]) headers[key] = value;
      } else {
        for (const [key, value] of Object.entries(init.headers as Record<string, string>)) headers[key] = String(value);
      }
    }
    let body: string | Buffer | undefined;
    if (init?.body instanceof URLSearchParams) {
      body = init.body.toString();
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
        headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      }
    } else if (typeof init?.body === 'string') {
      body = init.body;
    } else if (Buffer.isBuffer(init?.body)) {
      body = init.body;
    } else if (init?.body instanceof Uint8Array) {
      body = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
    } else if (init?.body instanceof ArrayBuffer) {
      body = Buffer.from(init.body);
    } else if (init?.body !== undefined && init?.body !== null) {
      throw new TypeError('Unsupported OIDC request body type');
    }
    if (body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
      headers['content-length'] = String(Buffer.isBuffer(body) ? body.length : Buffer.byteLength(body));
    }
    const res = await safeRequest(urlStr, {
      method: init?.method ?? 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
      timeoutMs: 15_000,
      maxBytes: 2 * 1024 * 1024,
      ...(init?.signal ? { signal: init.signal } : {}),
      policy: { allowedHosts, allowExplicitLoopback: !isProduction(), rejectRedirects: true },
      ...(lookupImpl ? { lookupImpl } : {}),
    });
    const resHeaders = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) resHeaders.append(k, item);
      } else {
        resHeaders.set(k, v);
      }
    }
    const nullBodyStatus = res.status === 101 || res.status === 204 || res.status === 205 || res.status === 304;
    return new Response(nullBodyStatus ? null : res.body, { status: res.status, headers: resHeaders });
  };
}

async function oidcClientConfig(cfg: OidcConfig): Promise<oidc.Configuration> {
  const issuerUrl = new URL(cfg.issuer);
  const execute: Array<(config: oidc.Configuration) => void> = [oidc.enableNonRepudiationChecks];
  if (issuerUrl.protocol === 'http:') execute.unshift(oidc.allowInsecureRequests);
  const clientAuth = cfg.clientSecret ? oidc.ClientSecretBasic(cfg.clientSecret) : oidc.None();
  const customFetch = buildOidcSafeFetch(issuerUrl);
  const config = await oidc.discovery(issuerUrl, cfg.clientId, cfg.clientSecret || undefined, clientAuth, {
    execute,
    [oidc.customFetch]: customFetch,
  });
  config[oidc.customFetch] = customFetch;
  return config;
}

type LinkResult =
  | { denied: true; reason: string }
  | { denied: false; userId: string; session: SessionRecord; linkedNow: boolean };

/**
 * Resolves a stable OIDC subject identifier (CCS v1.0 C-02c / 6).
 * For Microsoft Entra ID tokens that carry both `tid` and `oid`, uses `entra:<tid>:<oid>`
 * and preserves the raw `sub` as `legacySub` for one-time migration of existing pairwise rows.
 */
export function resolveOidcSubject(claims: Record<string, unknown>): { subject: string; legacySub?: string } {
  const rawSub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
  const tid = typeof claims.tid === 'string' ? claims.tid.trim() : '';
  const oid = typeof claims.oid === 'string' ? claims.oid.trim() : '';
  if (tid && oid && tid.length <= 128 && oid.length <= 128) {
    const stable = `entra:${tid}:${oid}`;
    return rawSub && rawSub !== stable ? { subject: stable, legacySub: rawSub } : { subject: stable };
  }
  return { subject: rawSub };
}

export async function linkOidcIdentity(
  q: Q,
  tenantId: string,
  issuer: string,
  subject: string,
  email: string,
  emailVerified: unknown,
  legacySub?: string,
): Promise<LinkResult> {
  let existing = (await q(
    `select ui.id, ui.user_id, ui.tenant_id, u.active, u.tenant_id as user_tenant
       from rock.user_identity ui join rock.app_user u on u.id = ui.user_id
      where ui.provider = 'oidc' and ui.issuer = $1 and ui.subject = $2`,
    [issuer, subject],
  )).rows[0];
  let migratedFromLegacy = false;
  if (!existing && legacySub && legacySub !== subject) {
    existing = (await q(
      `select ui.id, ui.user_id, ui.tenant_id, u.active, u.tenant_id as user_tenant
         from rock.user_identity ui join rock.app_user u on u.id = ui.user_id
        where ui.provider = 'oidc' and ui.issuer = $1 and ui.subject = $2`,
      [issuer, legacySub],
    )).rows[0];
    if (existing) migratedFromLegacy = true;
  }
  let userId: string;
  let linkedNow = false;
  if (existing) {
    if (existing.tenant_id !== tenantId || existing.user_tenant !== tenantId || !existing.active) {
      return { denied: true, reason: 'identity_user_inactive_or_other_tenant' };
    }
    userId = existing.user_id;
    if (migratedFromLegacy) {
      await q('update rock.user_identity set subject = $2, last_login_at = now() where id = $1', [existing.id, subject]);
    } else {
      await q('update rock.user_identity set last_login_at = now() where id = $1', [existing.id]);
    }
  } else {
    if (!email) return { denied: true, reason: 'email_missing' };
    // Entra does not send email_verified. An explicit false (or any non-true value) is rejected;
    // an absent claim is accepted only for first-link email matching and documented as residual risk.
    if (emailVerified === false || (emailVerified !== undefined && emailVerified !== true)) {
      return { denied: true, reason: 'email_unverified' };
    }
    const matches = (await q(
      'select id, active from rock.app_user where tenant_id = $1 and lower(email) = lower($2)',
      [tenantId, email],
    )).rows;
    if (matches.length !== 1) return { denied: true, reason: matches.length === 0 ? 'no_matching_user' : 'ambiguous_email' };
    if (!matches[0].active) return { denied: true, reason: 'user_inactive' };
    userId = matches[0].id;
    const inserted = await q(
      `insert into rock.user_identity (tenant_id, user_id, provider, issuer, subject, email, last_login_at)
       values ($1, $2, 'oidc', $3, $4, $5, now())
       on conflict (provider, issuer, subject) do nothing returning id`,
      [tenantId, userId, issuer, subject, email],
    );
    if (!inserted.rowCount) {
      const again = (await q(
        `select ui.user_id, ui.tenant_id, u.active, u.tenant_id as user_tenant
           from rock.user_identity ui join rock.app_user u on u.id = ui.user_id
          where ui.provider = 'oidc' and ui.issuer = $1 and ui.subject = $2`,
        [issuer, subject],
      )).rows[0];
      if (!again || again.tenant_id !== tenantId || again.user_tenant !== tenantId || !again.active || again.user_id !== userId) {
        return { denied: true, reason: 'identity_conflict' };
      }
    } else {
      linkedNow = true;
    }
  }
  const session = await createSession(q, { tenantId, userId, authMethod: 'oidc', provider: issuer });
  await recordAudit(q, { tenantId, userId }, {
    actorLabel: 'auth', action: 'auth.login', objectType: 'user_session', objectId: session.sessionId, outcome: 'success',
    detail: { provider: 'oidc', issuer, subject, linkedNow },
  });
  await emitEvent(q, { tenantId, userId }, {
    type: 'auth.login_succeeded', aggregateType: 'user', aggregateId: userId,
    payload: { provider: 'oidc', issuer, subject },
  });
  return { denied: false, userId, session, linkedNow };
}

// ---------------------------------------------------------------------------
// SAML

type SamlConfig = {
  tenantId: string; entryPoint: string; issuer: string; idpCert: string; idpIssuer: string; acsUrl: string;
  wantAuthnResponseSigned: boolean; acceptedClockSkewMs: number;
};

function samlConfig(): SamlConfig {
  const tenantId = authTenantId();
  const entryPoint = env('ROCK_SAML_ENTRY_POINT');
  const idpIssuer = env('ROCK_SAML_IDP_ISSUER');
  if (!entryPoint || !idpIssuer) throw new Error('ROCK_SAML_ENTRY_POINT and ROCK_SAML_IDP_ISSUER are required');
  if (!testIdpAllowed() && (isTestIdpUrl(entryPoint) || (/^https?:\/\//i.test(idpIssuer) && isTestIdpUrl(idpIssuer)))) {
    throw new Error('Test/local/non-HTTPS SAML IdP is allowed only when ROCK_ENV=test');
  }
  let idpCert = process.env.ROCK_SAML_IDP_CERT ?? '';
  const certFile = env('ROCK_SAML_IDP_CERT_FILE');
  if (!idpCert && certFile) idpCert = readFileSync(certFile, 'utf8');
  if (!idpCert) throw new Error('ROCK_SAML_IDP_CERT or ROCK_SAML_IDP_CERT_FILE is required');
  if (!idpCert.includes('\n')) idpCert = idpCert.replace(/\\n/g, '\n');
  const base = publicUrl();
  const issuer = env('ROCK_SAML_ISSUER') || base + '/api/auth/saml/metadata';
  const acsUrl = env('ROCK_SAML_ACS_URL') || base + '/api/auth/saml/acs';
  const wantAuthnResponseSigned = parseBoolEnv(env('ROCK_SAML_WANT_AUTHN_RESPONSE_SIGNED'), true);
  const acceptedClockSkewMs = parseNonNegativeIntEnv(env('ROCK_SAML_ACCEPTED_CLOCK_SKEW_MS'), 0);
  return { tenantId, entryPoint, issuer, idpCert, idpIssuer, acsUrl, wantAuthnResponseSigned, acceptedClockSkewMs };
}

/** DB-backed node-saml cache: request IDs live in auth_transaction and are consumed with a CAS update. */
function samlCacheProvider(db: Db, tenantId: string): CacheProvider {
  const consume = async (key: string | null): Promise<string | null> => {
    if (!key) return null;
    const r = await db.write((q) => q(
      `update rock.auth_transaction set consumed_at = now()
        where state_hash = $1 and provider = 'saml' and tenant_id = $2 and consumed_at is null and expires_at > now()
        returning created_at`,
      [sha256Hex(key), tenantId],
    ));
    return r.rows[0] ? new Date(r.rows[0].created_at).toISOString() : null;
  };
  return {
    async saveAsync(key: string, value: string): Promise<CacheItem | null> {
      await db.write((q) => q(
        `insert into rock.auth_transaction (tenant_id, provider, state_hash, payload, expires_at)
         values ($1, 'saml', $2, $3::jsonb, now() + ($4::int * interval '1 minute'))
         on conflict (state_hash) do nothing`,
        [tenantId, sha256Hex(key), JSON.stringify({ requestId: key }), SAML_TX_TTL_MINUTES],
      ));
      return { value, createdAt: Date.now() };
    },
    async getAsync(key: string): Promise<string | null> {
      const r = await db.read((q) => q(
        `select created_at from rock.auth_transaction
          where state_hash = $1 and provider = 'saml' and tenant_id = $2 and consumed_at is null and expires_at > now()`,
        [sha256Hex(key), tenantId],
      ));
      return r.rows[0] ? new Date(r.rows[0].created_at).toISOString() : null;
    },
    async removeAsync(key: string | null): Promise<string | null> { return consume(key); },
    async consumeAsync(key: string): Promise<string | null> { return consume(key); },
  };
}

function makeSaml(cfg: SamlConfig, db: Db): SAML {
  return new SAML({
    callbackUrl: cfg.acsUrl,
    entryPoint: cfg.entryPoint,
    issuer: cfg.issuer,
    idpCert: cfg.idpCert,
    audience: cfg.issuer,
    idpIssuer: cfg.idpIssuer,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: SAML_TX_TTL_MINUTES * 60 * 1000,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: cfg.wantAuthnResponseSigned,
    acceptedClockSkewMs: cfg.acceptedClockSkewMs,
    cacheProvider: samlCacheProvider(db, cfg.tenantId),
  });
}

function extractSamlRequestId(authorizeUrl: string): string | null {
  try {
    const u = new URL(authorizeUrl);
    const encoded = u.searchParams.get('SAMLRequest');
    if (!encoded) return null;
    const raw = Buffer.from(encoded, 'base64');
    let xml: string;
    try { xml = inflateRawSync(raw).toString('utf8'); } catch { xml = inflateSync(raw).toString('utf8'); }
    const m = xml.match(/\bID="([^"]+)"/);
    return m ? m[1] : null;
  } catch { return null; }
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function attrValue(attrs: string, name: string): string | null {
  const dq = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*"([^"]*)"');
  const sq = new RegExp("(?:^|\\s)" + name + "\\s*=\\s*'([^']*)'");
  const m = attrs.match(dq) || attrs.match(sq);
  return m ? decodeXmlEntities(m[1]) : null;
}

function tagTexts(xml: string, localName: string): string[] {
  const re = new RegExp('<(?:[A-Za-z_][\\w.-]*:)?' + localName + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?' + localName + '>', 'g');
  const out: string[] = [];
  for (const m of xml.matchAll(re)) out.push(decodeXmlEntities(m[1].replace(/<[^>]+>/g, '').trim()));
  return out;
}

function sameUrl(a: string, b: string): boolean {
  try { return new URL(a).href === new URL(b).href; } catch { return false; }
}

type HostCheck = { ok: true } | { ok: false; reason: string };

function checkSamlHost(rawXml: string, verifiedXml: string, profile: Profile, cfg: SamlConfig): HostCheck {
  // SHA-1 signatures/digests are accepted by node-saml 5.2.0; reject them explicitly.
  if (/(?:SignatureMethod|DigestMethod)[^>]*Algorithm="[^"]*(?:sha1|SHA1)[^"]*"/.test(rawXml)) {
    return { ok: false, reason: 'weak_signature_algorithm' };
  }
  const responseTag = rawXml.match(/<(?:[A-Za-z_][\w.-]*:)?Response\b([^>]*)>/);
  if (!responseTag) return { ok: false, reason: 'response_missing' };
  const destination = attrValue(responseTag[1], 'Destination');
  if (!destination || !sameUrl(destination, cfg.acsUrl)) return { ok: false, reason: 'destination_mismatch' };

  const scdTags = [...verifiedXml.matchAll(/<(?:[A-Za-z_][\w.-]*:)?SubjectConfirmationData\b([^>]*)>/g)].map((m) => m[1]);
  if (scdTags.length === 0) return { ok: false, reason: 'recipient_missing' };
  const recipients = scdTags.map((t) => attrValue(t, 'Recipient'));
  if (recipients.some((r) => !r || !sameUrl(r, cfg.acsUrl))) return { ok: false, reason: 'recipient_mismatch' };

  if (profile.issuer !== cfg.idpIssuer) return { ok: false, reason: 'issuer_mismatch' };
  const rawIssuers = tagTexts(rawXml, 'Issuer');
  const verifiedIssuers = tagTexts(verifiedXml, 'Issuer');
  if (verifiedIssuers.length === 0 || verifiedIssuers.some((i) => i !== cfg.idpIssuer)) return { ok: false, reason: 'issuer_mismatch' };
  if (rawIssuers.some((i) => i !== cfg.idpIssuer)) return { ok: false, reason: 'issuer_mismatch' };

  const audiences = tagTexts(verifiedXml, 'Audience');
  if (!audiences.includes(cfg.issuer)) return { ok: false, reason: 'audience_mismatch' };

  if (typeof profile.inResponseTo !== 'string' || !profile.inResponseTo) return { ok: false, reason: 'in_response_to_missing' };
  const rawInResponseTo = attrValue(responseTag[1], 'InResponseTo');
  if (rawInResponseTo && rawInResponseTo !== profile.inResponseTo) return { ok: false, reason: 'in_response_to_mismatch' };

  if (typeof profile.nameID !== 'string' || !profile.nameID.trim()) return { ok: false, reason: 'missing_nameid' };
  const nameId = profile.nameID.trim();
  if (EMAIL_RE.test(nameId)) {
    const attrEmail = extractAttributeEmail(profile);
    const lowerNameId = nameId.toLowerCase();
    // mock-idp's samlCommentInjection turns alice@example into alice@example.evil.example.
    // node-saml returns the full concatenated NameID; reject a suffix/prefix mismatch with the signed email attribute.
    if (attrEmail && attrEmail !== lowerNameId && (lowerNameId.startsWith(attrEmail + '.') || attrEmail.startsWith(lowerNameId + '.'))) {
      return { ok: false, reason: 'nameid_email_mismatch' };
    }
  }
  return { ok: true };
}

function extractAssertionId(verifiedXml: string): string | null {
  const m = verifiedXml.match(/<(?:[A-Za-z_][\w.-]*:)?Assertion\b([^>]*)>/);
  if (!m) return null;
  return attrValue(m[1], 'ID');
}

function replayExpiry(verifiedXml: string): string {
  const m = verifiedXml.match(/\bNotOnOrAfter\s*=\s*"([^"]+)"/);
  if (m) {
    const t = Date.parse(m[1]);
    if (Number.isFinite(t) && t > Date.now()) return new Date(t).toISOString();
  }
  return new Date(Date.now() + 60 * 60 * 1000).toISOString();
}

function extractAttributeEmail(profile: Profile): string | null {
  const attrs = (profile.attributes ?? {}) as Record<string, unknown>;
  const keys = Object.keys(attrs);
  const preferred = keys.filter((k) => {
    const l = k.toLowerCase();
    return l === 'email' || l === 'mail' || l === 'emailaddress' || l.endsWith('/emailaddress') || l === 'urn:oid:0.9.2342.19200300.100.1.3';
  });
  for (const key of preferred) {
    const raw = attrs[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === 'string' && EMAIL_RE.test(value.trim())) return value.trim().toLowerCase();
  }
  const convenience = (profile as unknown as { email?: unknown; mail?: unknown }).email ?? (profile as unknown as { mail?: unknown }).mail;
  if (typeof convenience === 'string' && EMAIL_RE.test(convenience.trim())) return convenience.trim().toLowerCase();
  return null;
}

function extractSamlEmail(profile: Profile): string | null {
  const attr = extractAttributeEmail(profile);
  if (attr) return attr;
  if (typeof profile.nameID === 'string' && EMAIL_RE.test(profile.nameID.trim())) return profile.nameID.trim().toLowerCase();
  return null;
}

function classifySamlError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes('invalid document signature') || msg.includes('invalid signature')) return 'invalid_signature';
  if (msg.includes('unknown saml issuer')) return 'issuer_mismatch';
  if (msg.includes('audience mismatch')) return 'audience_mismatch';
  if (msg.includes('inresponseto')) return 'in_response_to_invalid';
  if (msg.includes('not yet valid')) return 'not_yet_valid';
  if (msg.includes('no valid subject confirmation')) return 'expired_or_subject_confirmation';
  if (msg.includes('missing samlid') || msg.includes('missing nameid')) return 'missing_nameid';
  if (msg.includes('status')) return 'idp_error_status';
  return 'validation_failed';
}

async function linkSamlIdentity(q: Q, tenantId: string, issuer: string, subject: string, email: string | null, assertionId: string): Promise<LinkResult> {
  const existing = (await q(
    `select ui.id, ui.user_id, ui.tenant_id, u.active, u.tenant_id as user_tenant
       from rock.user_identity ui join rock.app_user u on u.id = ui.user_id
      where ui.provider = 'saml' and ui.issuer = $1 and ui.subject = $2`,
    [issuer, subject],
  )).rows[0];
  let userId: string;
  let linkedNow = false;
  if (existing) {
    if (existing.tenant_id !== tenantId || existing.user_tenant !== tenantId || !existing.active) {
      return { denied: true, reason: 'identity_user_inactive_or_other_tenant' };
    }
    userId = existing.user_id;
    await q('update rock.user_identity set last_login_at = now() where id = $1', [existing.id]);
  } else {
    if (!email) return { denied: true, reason: 'email_missing' };
    const matches = (await q(
      'select id, active from rock.app_user where tenant_id = $1 and lower(email) = lower($2)',
      [tenantId, email],
    )).rows;
    if (matches.length !== 1) return { denied: true, reason: matches.length === 0 ? 'no_matching_user' : 'ambiguous_email' };
    if (!matches[0].active) return { denied: true, reason: 'user_inactive' };
    userId = matches[0].id;
    const inserted = await q(
      `insert into rock.user_identity (tenant_id, user_id, provider, issuer, subject, email, last_login_at)
       values ($1, $2, 'saml', $3, $4, $5, now())
       on conflict (provider, issuer, subject) do nothing returning id`,
      [tenantId, userId, issuer, subject, email],
    );
    if (!inserted.rowCount) {
      const again = (await q(
        `select ui.user_id, ui.tenant_id, u.active, u.tenant_id as user_tenant
           from rock.user_identity ui join rock.app_user u on u.id = ui.user_id
          where ui.provider = 'saml' and ui.issuer = $1 and ui.subject = $2`,
        [issuer, subject],
      )).rows[0];
      if (!again || again.tenant_id !== tenantId || again.user_tenant !== tenantId || !again.active || again.user_id !== userId) {
        return { denied: true, reason: 'identity_conflict' };
      }
    } else {
      linkedNow = true;
    }
  }
  const session = await createSession(q, { tenantId, userId, authMethod: 'saml', provider: issuer });
  await recordAudit(q, { tenantId, userId }, {
    actorLabel: 'auth', action: 'auth.login', objectType: 'user_session', objectId: session.sessionId, outcome: 'success',
    detail: { provider: 'saml', issuer, subject, assertionId, linkedNow },
  });
  await emitEvent(q, { tenantId, userId }, {
    type: 'auth.login_succeeded', aggregateType: 'user', aggregateId: userId,
    payload: { provider: 'saml', issuer, subject },
  });
  return { denied: false, userId, session, linkedNow };
}

// ---------------------------------------------------------------------------
// Routes

export function mountAuth(app: Hono<AppEnv>, db: Db): void {
  // Public, non-sensitive discovery for the web shell: which login buttons should it offer?
  app.get('/auth/providers', (c) => {
    let mode: 'dev' | 'sso' = 'dev';
    try { mode = getAuthMode(); } catch { mode = 'dev'; }
    let oidcOk = false; let samlOk = false;
    if (mode === 'sso') {
      try { oidcConfig(); oidcOk = true; } catch { oidcOk = false; }
      try { samlConfig(); samlOk = true; } catch { samlOk = false; }
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ mode, oidc: oidcOk, saml: samlOk });
  });
  app.get('/auth/oidc/login', async (c) => {
    const tenantId = authTenantId();
    let cfg: OidcConfig;
    let client: oidc.Configuration;
    try {
      cfg = oidcConfig();
      client = await oidcClientConfig(cfg);
    } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', reason: 'configuration_or_discovery_error' });
      return authError(c, 503, 'IDプロバイダーに接続できません。', 'OIDC_UNAVAILABLE', err, 'auth.oidc.login.discovery');
    }
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const challenge = await oidc.calculatePKCECodeChallenge(verifier);
    const authUrl = oidc.buildAuthorizationUrl(client, {
      redirect_uri: cfg.redirectUri, scope: cfg.scopes, code_challenge: challenge, code_challenge_method: 'S256', state, nonce,
    });
    try {
      await db.write(async (q) => {
        await q(
          `insert into rock.auth_transaction (tenant_id, provider, state_hash, payload, expires_at)
           values ($1, 'oidc', $2, $3::jsonb, now() + ($4::int * interval '1 minute'))`,
          [tenantId, sha256Hex(state), JSON.stringify({ nonce, codeVerifier: verifier, redirectUri: cfg.redirectUri, scope: cfg.scopes }), OIDC_TX_TTL_MINUTES],
        );
        await recordAudit(q, { tenantId, userId: null }, {
          actorLabel: 'auth', action: 'auth.oidc.login_started', objectType: 'auth_transaction', outcome: 'success', detail: { provider: 'oidc', issuer: cfg.issuer },
        });
      });
    } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', reason: 'transaction_store_failed' });
      return authError(c, 503, 'ログインを開始できません。', 'OIDC_LOGIN_START_FAILED', err, 'auth.oidc.login.tx_store');
    }
    c.header('Cache-Control', 'no-store');
    return c.redirect(authUrl.href, 302);
  });

  app.get('/auth/oidc/callback', async (c) => {
    const tenantId = authTenantId();
    const state = c.req.query('state') ?? '';
    const code = c.req.query('code') ?? '';
    const idpError = c.req.query('error');
    if (idpError) {
      const safeErrorCode = ALLOWED_OIDC_IDP_ERRORS.has(idpError) ? idpError : 'other_idp_error';
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', reason: 'idp_error', errorCode: safeErrorCode });
      return authError(c, 401, 'ログインに失敗しました。', 'OIDC_LOGIN_FAILED');
    }
    if (!state || !code) {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', reason: 'missing_parameters' });
      return authError(c, 401, 'ログインに失敗しました。', 'OIDC_LOGIN_FAILED');
    }
    let cfg: OidcConfig;
    try { cfg = oidcConfig(); } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', reason: 'configuration_error' });
      return authError(c, 503, 'IDプロバイダーに接続できません。', 'OIDC_UNAVAILABLE', err, 'auth.oidc.callback.config');
    }
    const stateHash = sha256Hex(state);
    let tx: any;
    try {
      tx = await db.write(async (q) => {
        const r = await q(
          `update rock.auth_transaction set consumed_at = now()
            where state_hash = $1 and provider = 'oidc' and tenant_id = $2 and consumed_at is null and expires_at > now()
            returning id, payload`,
          [stateHash, tenantId],
        );
        return r.rows[0];
      });
    } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', reason: 'transaction_store_failed' });
      return authError(c, 500, 'ログインに失敗しました。', 'OIDC_LOGIN_FAILED', err, 'auth.oidc.callback.tx_store');
    }
    if (!tx) {
      let reason = 'unknown_state';
      try {
        const old = (await db.read((q) => q('select consumed_at, expires_at from rock.auth_transaction where state_hash = $1 and provider = $2', [stateHash, 'oidc']))).rows[0];
        if (old) reason = old.consumed_at ? 'state_replayed' : 'state_expired';
      } catch { /* reason stays unknown_state */ }
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', issuer: cfg.issuer, reason });
      return authError(c, 401, 'ログインに失敗しました。', 'OIDC_LOGIN_FAILED');
    }
    const payload = (tx.payload ?? {}) as { nonce?: unknown; codeVerifier?: unknown; redirectUri?: unknown };
    if (typeof payload.nonce !== 'string' || typeof payload.codeVerifier !== 'string' || typeof payload.redirectUri !== 'string') {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', issuer: cfg.issuer, reason: 'transaction_payload_invalid' });
      return authError(c, 401, 'ログインに失敗しました。', 'OIDC_LOGIN_FAILED');
    }
    let tokens: oidc.TokenEndpointResponse & oidc.TokenEndpointResponseHelpers;
    try {
      const client = await oidcClientConfig(cfg);
      tokens = await oidc.authorizationCodeGrant(client, new URL(c.req.url), {
        pkceCodeVerifier: payload.codeVerifier, expectedState: state, expectedNonce: payload.nonce, idTokenExpected: true,
      });
    } catch (err) {
      const e = err as { name?: string; code?: string };
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', {
        provider: 'oidc', issuer: cfg.issuer, reason: 'token_or_id_token_validation_failed', errorName: e.name ?? 'Error', errorCode: e.code ?? null,
      });
      return authError(c, 401, 'ログインに失敗しました。', 'OIDC_LOGIN_FAILED');
    }
    const claims = tokens.claims();
    if (!claims || typeof claims.sub !== 'string' || !claims.sub || typeof claims.iss !== 'string' || claims.iss !== cfg.issuer) {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', issuer: cfg.issuer, reason: 'invalid_id_token_claims' });
      return authError(c, 401, 'ログインに失敗しました。', 'OIDC_LOGIN_FAILED');
    }
    const issuer = claims.iss;
    const { subject, legacySub } = resolveOidcSubject(claims as Record<string, unknown>);
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    let linked: LinkResult;
    try {
      linked = await db.write((q) => linkOidcIdentity(q, tenantId, issuer, subject, email, claims.email_verified, legacySub));
    } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'failure', { provider: 'oidc', issuer, subject, reason: 'identity_store_failed' });
      return authError(c, 500, 'ログインに失敗しました。', 'OIDC_LOGIN_FAILED', err, 'auth.oidc.callback.identity_link');
    }
    if (linked.denied) {
      await auditAuthFailure(db, tenantId, 'auth.oidc.login_failed', 'denied', { provider: 'oidc', issuer, subject, reason: linked.reason });
      return authError(c, 403, 'このアカウントではログインできません。', 'AUTH_FORBIDDEN');
    }
    setSessionCookie(c, linked.session.token, linked.session.ttlSeconds);
    c.header('Cache-Control', 'no-store');
    return c.redirect(loginSuccessRedirect(), 302);
  });

  app.get('/auth/saml/login', async (c) => {
    const tenantId = authTenantId();
    let cfg: SamlConfig;
    try { cfg = samlConfig(); } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', reason: 'configuration_error' });
      return authError(c, 503, 'SAML の設定が不足しています。', 'SAML_NOT_CONFIGURED', err, 'auth.saml.login.config');
    }
    try {
      const saml = makeSaml(cfg, db);
      const url = await saml.getAuthorizeUrlAsync('', undefined);
      const requestId = extractSamlRequestId(url);
      if (!requestId) throw new Error('request id missing');
      await db.write(async (q) => {
        await q(
          `update rock.auth_transaction set payload = payload || $3::jsonb
            where state_hash = $1 and provider = 'saml' and tenant_id = $2 and consumed_at is null`,
          [sha256Hex(requestId), tenantId, JSON.stringify({ requestId })],
        );
        await recordAudit(q, { tenantId, userId: null }, {
          actorLabel: 'auth', action: 'auth.saml.login_started', objectType: 'auth_transaction', outcome: 'success', detail: { provider: 'saml', issuer: cfg.idpIssuer },
        });
      });
      c.header('Cache-Control', 'no-store');
      return c.redirect(url, 302);
    } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer: cfg.idpIssuer, reason: 'login_start_failed' });
      return authError(c, 503, 'ログインを開始できません。', 'SAML_LOGIN_START_FAILED', err, 'auth.saml.login.start');
    }
  });

  app.post('/auth/saml/acs', async (c) => {
    const tenantId = authTenantId();
    let cfg: SamlConfig;
    try { cfg = samlConfig(); } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', reason: 'configuration_error' });
      return authError(c, 503, 'ログインに失敗しました。', 'SAML_NOT_CONFIGURED', err, 'auth.saml.acs.config');
    }
    let form: Record<string, unknown>;
    try { form = await c.req.parseBody(); } catch {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer: cfg.idpIssuer, reason: 'invalid_form_body' });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    const raw = form.SAMLResponse;
    if (typeof raw !== 'string' || !raw) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer: cfg.idpIssuer, reason: 'missing_saml_response' });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    const rawXml = Buffer.from(raw, 'base64').toString('utf8');
    if (/<!DOCTYPE|<!ENTITY/i.test(rawXml)) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer: cfg.idpIssuer, reason: 'doctype_or_entity_rejected' });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    let validation: Awaited<ReturnType<SAML['validatePostResponseAsync']>>;
    try {
      validation = await makeSaml(cfg, db).validatePostResponseAsync({ SAMLResponse: raw });
    } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer: cfg.idpIssuer, reason: classifySamlError(err) });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    const profile = validation.profile;
    if (!profile) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer: cfg.idpIssuer, reason: 'missing_profile' });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    let verifiedXml: string;
    try {
      const getAssertionXml = (profile as unknown as { getAssertionXml?: () => string }).getAssertionXml;
      if (typeof getAssertionXml !== 'function') throw new Error('missing getAssertionXml');
      verifiedXml = getAssertionXml.call(profile);
    } catch {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer: cfg.idpIssuer, reason: 'verified_assertion_unavailable' });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    const hostCheck = checkSamlHost(rawXml, verifiedXml, profile, cfg);
    if (!hostCheck.ok) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer: cfg.idpIssuer, reason: hostCheck.reason });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    const assertionId = extractAssertionId(verifiedXml);
    const issuer = profile.issuer as string;
    const subject = profile.nameID as string;
    if (!assertionId) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer, reason: 'missing_assertion_id' });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    let replayRecorded = false;
    try {
      replayRecorded = await db.write(async (q) => {
        const r = await q(
          `insert into rock.saml_replay (tenant_id, issuer, assertion_id, expires_at)
           values ($1, $2, $3, $4::timestamptz)
           on conflict (issuer, assertion_id) do nothing returning id`,
          [tenantId, issuer, assertionId, replayExpiry(verifiedXml)],
        );
        return Boolean(r.rowCount);
      });
    } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer, reason: 'replay_store_failed' });
      return authError(c, 500, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED', err, 'auth.saml.acs.replay_store');
    }
    if (!replayRecorded) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'denied', { provider: 'saml', issuer, assertionId, reason: 'assertion_replayed' });
      return authError(c, 401, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED');
    }
    const email = extractSamlEmail(profile);
    let linked: LinkResult;
    try {
      linked = await db.write((q) => linkSamlIdentity(q, tenantId, issuer, subject, email, assertionId));
    } catch (err) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'failure', { provider: 'saml', issuer, subject, reason: 'identity_store_failed' });
      return authError(c, 500, 'ログインに失敗しました。', 'SAML_LOGIN_FAILED', err, 'auth.saml.acs.identity_link');
    }
    if (linked.denied) {
      await auditAuthFailure(db, tenantId, 'auth.saml.login_failed', 'denied', { provider: 'saml', issuer, subject, reason: linked.reason });
      return authError(c, 403, 'このアカウントではログインできません。', 'AUTH_FORBIDDEN');
    }
    setSessionCookie(c, linked.session.token, linked.session.ttlSeconds);
    c.header('Cache-Control', 'no-store');
    return c.redirect(loginSuccessRedirect(), 302);
  });

  app.post('/auth/logout', async (c) => {
    if (getAuthMode() === 'sso') {
      try { assertSameOriginOrCsrf(c); } catch (err) {
        if (err instanceof HttpError) {
          await auditAuthFailure(db, authTenantId(), 'auth.csrf_rejected', 'denied', { method: 'POST', path: '/api/auth/logout' });
          return authError(c, err.status, err.message, err.code || 'CSRF_REJECTED');
        }
        throw err;
      }
    }
    const raw = readSessionToken(c);
    if (raw) {
      try {
        await db.write(async (q) => {
          const r = await q(
            `update rock.user_session set revoked_at = now()
              where token_hash = $1 and revoked_at is null returning id, tenant_id, user_id`,
            [hashSessionToken(raw)],
          );
          if (r.rows[0]) {
            await recordAudit(q, { tenantId: r.rows[0].tenant_id, userId: r.rows[0].user_id }, {
              actorLabel: 'auth', action: 'auth.logout', objectType: 'user_session', objectId: r.rows[0].id, outcome: 'success', detail: {},
            });
          }
        });
      } catch (err) {
        clearSessionCookie(c);
        c.header('Cache-Control', 'no-store');
        return authError(c, 500, 'ログアウト処理で問題が起きました。もう一度お試しください。', 'LOGOUT_FAILED', err, 'auth.logout');
      }
    }
    clearSessionCookie(c);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true });
  });
}
