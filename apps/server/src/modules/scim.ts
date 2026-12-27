import { randomUUID } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { type Db, type Q, runWithTenant } from '@rock/db';
import { emitEvent, recordAudit, recordUnknownAuthAttempt, type AuditOutcome } from '../audit.ts';
import type { AppEnv } from '../env.ts';
import { constantTimeEqual, publicUrl } from '../request-auth.ts';
import { ERROR_ID_HEADER, logServerError, newErrorId } from '../error-response.ts';
import { isUuid } from '../validation.ts';
import { syncUserRolesFromScimGroups } from './scim-roles.ts';

const SCIM_CT = 'application/scim+json; charset=utf-8';
const SCHEMA_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const SCHEMA_ENTERPRISE = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User';
const SCHEMA_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const SCHEMA_PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const SCHEMA_LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const SCHEMA_ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const SCHEMA_SPC = 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class ScimProblem extends Error {
  status: number;
  scimType?: string;
  constructor(status: number, message: string, scimType?: string) { super(message); this.status = status; this.scimType = scimType; }
}

function scimResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status, headers: { 'content-type': SCIM_CT, ...headers },
  });
}

function scimError(status: number, detail: string, scimType?: string, headers: Record<string, string> = {}, errorId = newErrorId(), opts: { cause?: unknown; context?: string; alreadyLogged?: boolean } = {}): Response {
  if (!opts.alreadyLogged) {
    logServerError(errorId, opts.context ?? 'scim', opts.cause ?? detail, { status, ...(scimType ? { scimType } : {}) });
  }
  return scimResponse(status, { schemas: [SCHEMA_ERROR], status: String(status), ...(scimType ? { scimType } : {}), detail }, { [ERROR_ID_HEADER]: errorId, ...headers });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isUniqueViolation(e: unknown): boolean {
  return Boolean(e) && typeof e === 'object' && (e as { code?: string }).code === '23505';
}

function iso(v: unknown): string {
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date().toISOString();
}

function scimBaseUrl(): string {
  return publicUrl() + '/api/scim/v2';
}

function actorFor(tenantId: string) {
  return { tenantId, userId: null };
}

async function auditScimFailure(db: Db, tenantId: string, action: string, outcome: AuditOutcome, objectType: string, objectId: string, detail: Record<string, unknown>): Promise<void> {
  try {
    await db.write((q) => recordAudit(q, actorFor(tenantId), { actorLabel: 'scim', action, objectType, objectId, outcome, detail }));
  } catch (e) {
    logServerError(newErrorId(), 'scim.audit', e, { action, outcome, objectType });
  }
}

async function auditScimRead(db: Db, tenantId: string, action: string, objectType: string, objectId: string, detail: Record<string, unknown>): Promise<void> {
  try {
    await db.write((q) => recordAudit(q, actorFor(tenantId), { actorLabel: 'scim', action, objectType, objectId, outcome: 'success', detail }));
  } catch (e) {
    logServerError(newErrorId(), 'scim.read_audit', e, { action, objectType });
  }
}

// ---------------------------------------------------------------------------
// Bearer token -> tenant. The token is the only source of tenant identity.

function scimTokenMap(): Map<string, string> {
  const out = new Map<string, string>();
  const raw = process.env.ROCK_SCIM_TOKENS?.trim();
  if (raw) {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new ScimProblem(503, 'SCIM token configuration is invalid'); }
    if (!isPlainObject(parsed)) throw new ScimProblem(503, 'SCIM token configuration is invalid');
    for (const [token, tenantId] of Object.entries(parsed)) {
      if (token && typeof tenantId === 'string' && isUuid(tenantId)) out.set(token, tenantId);
    }
  }
  const single = process.env.ROCK_SCIM_TOKEN?.trim();
  const singleTenant = process.env.ROCK_SCIM_TENANT_ID?.trim();
  if (single && singleTenant && isUuid(singleTenant)) out.set(single, singleTenant);
  return out;
}

function authenticateScim(c: Context<AppEnv>): string {
  const header = c.req.header('authorization') ?? '';
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) throw new ScimProblem(401, 'Missing or invalid bearer token');
  const provided = m[1].trim();
  if (!provided) throw new ScimProblem(401, 'Missing or invalid bearer token');
  for (const [token, tenantId] of scimTokenMap()) {
    if (constantTimeEqual(provided, token)) return tenantId;
  }
  throw new ScimProblem(401, 'Missing or invalid bearer token');
}

// ---------------------------------------------------------------------------
// Input parsing

function parseScimBool(v: unknown, fallback?: boolean): boolean {
  if (v === undefined) {
    if (fallback !== undefined) return fallback;
    throw new ScimProblem(400, 'Boolean value is required', 'invalidValue');
  }
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true') return true;
    if (s === 'false') return false;
  }
  throw new ScimProblem(400, 'Invalid boolean value', 'invalidValue');
}

function asString(v: unknown, label: string, required = true): string {
  if (typeof v !== 'string') throw new ScimProblem(400, label + ' must be a string', 'invalidValue');
  const s = v.trim();
  if (required && !s) throw new ScimProblem(400, label + ' is required', 'invalidValue');
  return s;
}

function parseExternalId(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw new ScimProblem(400, 'externalId must be a string', 'invalidValue');
  return v.trim() || null;
}

function parseEmails(body: Record<string, unknown>): string | null {
  const emails = body.emails;
  if (emails === undefined || emails === null) return null;
  if (!Array.isArray(emails)) throw new ScimProblem(400, 'emails must be an array', 'invalidValue');
  const objects = emails.filter(isPlainObject);
  const chosen = objects.find((e) => e.primary === true) ?? objects.find((e) => typeof e.type === 'string' && e.type.toLowerCase() === 'work') ?? objects[0];
  if (!chosen || chosen.value === undefined || chosen.value === null || chosen.value === '') return null;
  if (typeof chosen.value !== 'string') throw new ScimProblem(400, 'email value must be a string', 'invalidValue');
  const value = chosen.value.trim().toLowerCase();
  if (!value) return null;
  if (!EMAIL_RE.test(value)) throw new ScimProblem(400, 'Invalid email address', 'invalidValue');
  return value;
}

function splitName(full: string): { given: string; family: string } {
  const s = full.trim();
  if (!s) return { given: '', family: '' };
  const i = s.indexOf(' ');
  if (i < 0) return { given: s, family: '' };
  return { given: s.slice(0, i), family: s.slice(i + 1).trim() };
}

function deriveName(body: Record<string, unknown>, userName: string): string {
  const name = isPlainObject(body.name) ? body.name : {};
  const given = typeof name.givenName === 'string' ? name.givenName.trim() : '';
  const family = typeof name.familyName === 'string' ? name.familyName.trim() : '';
  const formatted = typeof name.formatted === 'string' ? name.formatted.trim() : '';
  const display = typeof body.displayName === 'string' ? body.displayName.trim() : '';
  return [given, family].filter(Boolean).join(' ') || formatted || display || userName;
}

function parseJsonBody(c: Context<AppEnv>): Promise<Record<string, unknown>> {
  return c.req.json().then((v: unknown) => {
    if (!isPlainObject(v)) throw new ScimProblem(400, 'Request body must be a JSON object', 'invalidSyntax');
    return v;
  }).catch((e: unknown) => {
    if (e instanceof ScimProblem) throw e;
    throw new ScimProblem(400, 'Request body is not valid JSON', 'invalidSyntax');
  });
}

// ---------------------------------------------------------------------------
// User mapping

const USER_SELECT = `select u.id, u.tenant_id, u.role_id, u.name, u.sort, u.email, u.title, u.active, u.external_id, u.user_name, u.created_at,
  r.is_admin as role_is_admin
  from rock.app_user u join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id`;

type UserRow = {
  id: string; tenant_id: string; role_id: string; name: string; sort: number; email: string | null; title: string;
  active: boolean; external_id: string | null; user_name: string | null; created_at: unknown; role_is_admin: boolean;
};

async function findScimUser(q: Q, tenantId: string, id: string): Promise<UserRow | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await q(USER_SELECT + ' where u.tenant_id = $1 and u.id = $2 and u.user_name is not null', [tenantId, id]);
  return r.rows[0] as UserRow | undefined;
}

function userResource(row: UserRow, baseUrl: string): Record<string, unknown> {
  const fullName = row.name ?? '';
  const parts = splitName(fullName);
  const out: Record<string, unknown> = {
    schemas: [SCHEMA_USER],
    id: row.id,
    userName: row.user_name,
    name: { formatted: fullName, givenName: parts.given, familyName: parts.family },
    displayName: fullName,
    active: row.active,
    title: row.title ?? '',
    meta: {
      resourceType: 'User', created: iso(row.created_at), lastModified: iso(row.created_at),
      location: baseUrl + '/Users/' + row.id,
    },
  };
  if (row.external_id !== null && row.external_id !== undefined) out.externalId = row.external_id;
  if (row.email) out.emails = [{ value: row.email, type: 'work', primary: true }];
  return out;
}

async function defaultRoleId(q: Q, tenantId: string): Promise<string> {
  const configured = process.env.ROCK_SCIM_DEFAULT_ROLE_ID?.trim();
  if (configured) {
    if (!isUuid(configured)) throw new ScimProblem(503, 'ROCK_SCIM_DEFAULT_ROLE_ID is invalid');
    const r = await q('select id, is_admin from rock.sales_role where id = $1 and tenant_id = $2', [configured, tenantId]);
    if (!r.rows[0] || r.rows[0].is_admin) throw new ScimProblem(503, 'SCIM default role must be a non-admin role of the tenant');
    return r.rows[0].id;
  }
  const leaf = await q(
    `select r.id from rock.sales_role r
      where r.tenant_id = $1 and r.is_admin = false
        and not exists (select 1 from rock.sales_role c where c.parent_id = r.id and c.tenant_id = r.tenant_id)
      order by r.sort desc, r.id desc limit 1`,
    [tenantId],
  );
  if (leaf.rows[0]) return leaf.rows[0].id;
  const any = await q('select id from rock.sales_role where tenant_id = $1 and is_admin = false order by sort desc, id desc limit 1', [tenantId]);
  if (any.rows[0]) return any.rows[0].id;
  throw new ScimProblem(503, 'No non-admin role is available for SCIM users');
}

async function nextSort(q: Q, tenantId: string): Promise<number> {
  const r = await q('select coalesce(max(sort), 0) + 1 as next from rock.app_user where tenant_id = $1', [tenantId]);
  return Number(r.rows[0].next);
}

async function revokeUserSessions(q: Q, tenantId: string, userId: string): Promise<void> {
  await q('update rock.user_session set revoked_at = now() where tenant_id = $1 and user_id = $2 and revoked_at is null', [tenantId, userId]);
}

type UserState = {
  id: string; userName: string; externalId: string | null; email: string | null; name: string; active: boolean; title: string;
  roleId: string; roleIsAdmin: boolean; createdAt: unknown;
};

function stateFromRow(row: UserRow): UserState {
  return {
    id: row.id, userName: row.user_name ?? '', externalId: row.external_id, email: row.email, name: row.name,
    active: row.active, title: row.title ?? '', roleId: row.role_id, roleIsAdmin: row.role_is_admin, createdAt: row.created_at,
  };
}

function stateFromCreate(body: Record<string, unknown>): Omit<UserState, 'id' | 'roleId' | 'roleIsAdmin' | 'createdAt'> {
  const userName = asString(body.userName, 'userName');
  return {
    userName, externalId: parseExternalId(body.externalId), email: parseEmails(body), name: deriveName(body, userName),
    active: parseScimBool(body.active, true), title: typeof body.title === 'string' ? body.title.trim() : '',
  };
}

function applyUserPatch(state: UserState, operations: unknown[]): UserState {
  const next: UserState = { ...state };
  const initial = splitName(next.name);
  let given = initial.given;
  let family = initial.family;
  let formatted = next.name;
  let namePartsTouched = false;
  let displayTouched = false;

  const applyAttr = (rawPath: string, value: unknown): void => {
    const p = rawPath;
    const lower = p.toLowerCase();
    if (p === 'active') { next.active = parseScimBool(value); return; }
    if (p === 'displayName') {
      if (typeof value !== 'string') throw new ScimProblem(400, 'displayName must be a string', 'invalidValue');
      formatted = value.trim(); displayTouched = true; return;
    }
    if (p === 'name.givenName') {
      if (typeof value !== 'string') throw new ScimProblem(400, 'name.givenName must be a string', 'invalidValue');
      given = value.trim(); namePartsTouched = true; return;
    }
    if (p === 'name.familyName') {
      if (typeof value !== 'string') throw new ScimProblem(400, 'name.familyName must be a string', 'invalidValue');
      family = value.trim(); namePartsTouched = true; return;
    }
    if (p === 'name.formatted') {
      if (typeof value !== 'string') throw new ScimProblem(400, 'name.formatted must be a string', 'invalidValue');
      formatted = value.trim(); const parts = splitName(formatted); given = parts.given; family = parts.family; namePartsTouched = true; return;
    }
    if (p === 'name') {
      if (!isPlainObject(value)) throw new ScimProblem(400, 'name must be an object', 'invalidValue');
      if (typeof value.givenName === 'string') { given = value.givenName.trim(); namePartsTouched = true; }
      if (typeof value.familyName === 'string') { family = value.familyName.trim(); namePartsTouched = true; }
      if (typeof value.formatted === 'string') {
        formatted = value.formatted.trim();
        if (!namePartsTouched) { const parts = splitName(formatted); given = parts.given; family = parts.family; }
      }
      return;
    }
    if (p === 'title') {
      if (value === null || value === undefined) { next.title = ''; return; }
      if (typeof value !== 'string') throw new ScimProblem(400, 'title must be a string', 'invalidValue');
      next.title = value.trim(); return;
    }
    if (p === 'externalId') { next.externalId = parseExternalId(value); return; }
    if (p === 'userName') { next.userName = asString(value, 'userName'); return; }
    if (p === 'emails') { next.email = parseEmails({ emails: value }); return; }
    if (/^emails\[/i.test(p)) {
      if (value === null || value === undefined || value === '') { next.email = null; return; }
      if (typeof value !== 'string') throw new ScimProblem(400, 'email value must be a string', 'invalidValue');
      const email = value.trim().toLowerCase();
      if (email && !EMAIL_RE.test(email)) throw new ScimProblem(400, 'Invalid email address', 'invalidValue');
      next.email = email || null; return;
    }
    if (lower.startsWith(SCHEMA_ENTERPRISE.toLowerCase() + ':')) return; // accepted, not stored (app_user has no columns)
    throw new ScimProblem(400, 'Unsupported PATCH path: ' + p, 'invalidPath');
  };

  for (const rawOp of operations) {
    if (!isPlainObject(rawOp)) throw new ScimProblem(400, 'Each PATCH operation must be an object', 'invalidSyntax');
    const op = String(rawOp.op ?? '').toLowerCase();
    if (!['add', 'replace', 'remove'].includes(op)) throw new ScimProblem(400, 'Unsupported PATCH op: ' + String(rawOp.op), 'invalidSyntax');
    const path = typeof rawOp.path === 'string' ? rawOp.path : '';
    const value = rawOp.value;
    if (!path) {
      if (op === 'remove') continue;
      if (!isPlainObject(value)) throw new ScimProblem(400, 'PATCH without path needs an object value', 'invalidValue');
      for (const [key, val] of Object.entries(value)) applyAttr(key, val);
      continue;
    }
    if (op === 'remove') {
      if (path === 'title') next.title = '';
      else if (path === 'externalId') next.externalId = null;
      else if (path === 'emails' || /^emails\[/i.test(path)) next.email = null;
      else if (path.toLowerCase().startsWith(SCHEMA_ENTERPRISE.toLowerCase() + ':')) { /* ignore */ }
      else throw new ScimProblem(400, 'Unsupported PATCH remove path: ' + path, 'invalidPath');
      continue;
    }
    applyAttr(path, value);
  }
  if (namePartsTouched) next.name = [given, family].filter(Boolean).join(' ') || formatted || next.name;
  else if (displayTouched) next.name = formatted || next.name;
  return next;
}

// ---------------------------------------------------------------------------
// Group mapping

type GroupRow = { id: string; tenant_id: string; role_id: string | null; display_name: string; external_id: string | null; created_at: unknown; updated_at: unknown };
type MemberRow = { group_id: string; id: string; user_name: string | null; name: string };

async function findScimGroup(q: Q, tenantId: string, id: string): Promise<GroupRow | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await q('select id, tenant_id, role_id, display_name, external_id, created_at, updated_at from rock.scim_group where tenant_id = $1 and id = $2', [tenantId, id]);
  return r.rows[0] as GroupRow | undefined;
}

async function loadGroupMembers(q: Q, tenantId: string, groupIds: string[]): Promise<Map<string, MemberRow[]>> {
  const out = new Map<string, MemberRow[]>();
  if (groupIds.length === 0) return out;
  const r = await q(
    `select m.group_id, u.id, u.user_name, u.name
       from rock.scim_group_member m join rock.app_user u on u.id = m.user_id and u.tenant_id = m.tenant_id
      where m.tenant_id = $1 and m.group_id = any($2::uuid[])
      order by u.sort, u.id`,
    [tenantId, groupIds],
  );
  for (const row of r.rows as MemberRow[]) {
    const list = out.get(row.group_id) ?? [];
    list.push(row);
    out.set(row.group_id, list);
  }
  return out;
}

function groupResource(row: GroupRow, members: MemberRow[], baseUrl: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    schemas: [SCHEMA_GROUP],
    id: row.id,
    displayName: row.display_name,
    members: members.map((m) => ({ value: m.id, display: m.user_name ?? m.name, $ref: baseUrl + '/Users/' + m.id })),
    meta: {
      resourceType: 'Group', created: iso(row.created_at), lastModified: iso(row.updated_at),
      location: baseUrl + '/Groups/' + row.id,
    },
  };
  if (row.external_id !== null && row.external_id !== undefined) out.externalId = row.external_id;
  return out;
}

async function roleIdForGroupName(q: Q, tenantId: string, displayName: string): Promise<string | null> {
  const r = await q('select id from rock.sales_role where tenant_id = $1 and name = $2 and is_admin = false order by sort, id limit 1', [tenantId, displayName]);
  return r.rows[0]?.id ?? null;
}

function parseMemberIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ScimProblem(400, 'members must be an array', 'invalidValue');
  const ids: string[] = [];
  for (const item of raw) {
    const value = typeof item === 'string' ? item : isPlainObject(item) ? item.value : undefined;
    if (typeof value !== 'string' || !isUuid(value)) throw new ScimProblem(400, 'Unknown member id', 'invalidValue');
    if (!ids.includes(value)) ids.push(value);
  }
  return ids;
}

async function resolveActiveMembers(q: Q, tenantId: string, raw: unknown): Promise<string[]> {
  const ids = parseMemberIds(raw);
  for (const id of ids) {
    const r = await q('select 1 from rock.app_user where id = $1 and tenant_id = $2 and user_name is not null', [id, tenantId]);
    if (!r.rowCount) throw new ScimProblem(400, 'Unknown member: ' + id, 'invalidValue');
  }
  return ids;
}

type GroupState = { id: string; displayName: string; externalId: string | null; roleId: string | null; memberIds: string[]; createdAt: unknown; updatedAt: unknown };

async function groupStateFromRow(q: Q, tenantId: string, row: GroupRow): Promise<GroupState> {
  const members = await loadGroupMembers(q, tenantId, [row.id]);
  return {
    id: row.id, displayName: row.display_name, externalId: row.external_id, roleId: row.role_id,
    memberIds: (members.get(row.id) ?? []).map((m) => m.id), createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

async function applyGroupPatch(q: Q, tenantId: string, state: GroupState, operations: unknown[]): Promise<GroupState> {
  const next: GroupState = { ...state, memberIds: [...state.memberIds] };
  let displayChanged = false;
  const applyAttr = async (rawPath: string, value: unknown): Promise<void> => {
    if (rawPath === 'displayName') { next.displayName = asString(value, 'displayName'); displayChanged = true; return; }
    if (rawPath === 'externalId') { next.externalId = parseExternalId(value); return; }
    if (rawPath === 'members') { next.memberIds = await resolveActiveMembers(q, tenantId, value); return; }
    throw new ScimProblem(400, 'Unsupported PATCH path: ' + rawPath, 'invalidPath');
  };
  for (const rawOp of operations) {
    if (!isPlainObject(rawOp)) throw new ScimProblem(400, 'Each PATCH operation must be an object', 'invalidSyntax');
    const op = String(rawOp.op ?? '').toLowerCase();
    if (!['add', 'replace', 'remove'].includes(op)) throw new ScimProblem(400, 'Unsupported PATCH op: ' + String(rawOp.op), 'invalidSyntax');
    const path = typeof rawOp.path === 'string' ? rawOp.path : '';
    const value = rawOp.value;
    if (!path) {
      if (op === 'remove') continue;
      if (!isPlainObject(value)) throw new ScimProblem(400, 'PATCH without path needs an object value', 'invalidValue');
      for (const [key, val] of Object.entries(value)) await applyAttr(key, val);
      continue;
    }
    if (op === 'remove') {
      if (path === 'externalId') { next.externalId = null; continue; }
      if (path === 'members') {
        const gone = new Set(parseMemberIds(value));
        next.memberIds = next.memberIds.filter((id) => !gone.has(id));
        continue;
      }
      const filtered = path.match(/^members\[value\s+eq\s+"([^"]+)"\]$/i);
      if (filtered) {
        if (!isUuid(filtered[1])) throw new ScimProblem(400, 'Unknown member id', 'invalidValue');
        next.memberIds = next.memberIds.filter((id) => id !== filtered[1]);
        continue;
      }
      throw new ScimProblem(400, 'Unsupported PATCH remove path: ' + path, 'invalidPath');
    }
    if (path === 'members') {
      const ids = await resolveActiveMembers(q, tenantId, value);
      if (op === 'add') {
        for (const id of ids) if (!next.memberIds.includes(id)) next.memberIds.push(id);
      } else {
        next.memberIds = ids;
      }
      continue;
    }
    await applyAttr(path, value);
  }
  if (displayChanged) next.roleId = await roleIdForGroupName(q, tenantId, next.displayName);
  return next;
}

// ---------------------------------------------------------------------------
// Filters and pagination

type ScimFilter = { attr: string; op: 'eq' | 'sw' | 'co'; value: string };

function parseScimFilter(raw: string): ScimFilter {
  const m = raw.trim().match(/^([A-Za-z][A-Za-z0-9_.]*)\s+(eq|sw|co)\s+(?:"((?:[^"\\]|\\.)*)"|(true|false))$/i);
  if (!m) throw new ScimProblem(400, 'Unsupported filter: ' + raw, 'invalidFilter');
  const value = m[3] !== undefined ? m[3].replace(/\\(.)/g, '$1') : m[4];
  return { attr: m[1].toLowerCase(), op: m[2].toLowerCase() as ScimFilter['op'], value };
}

function addParam(params: unknown[], value: unknown): string {
  params.push(value);
  return '$' + params.length;
}

function userFilterSql(filter: ScimFilter, params: unknown[]): string {
  const { attr, op, value } = filter;
  const like = (col: string): string => {
    const p = addParam(params, op === 'eq' ? value : op === 'sw' ? value + '%' : '%' + value + '%');
    return op === 'eq' ? 'lower(' + col + ') = lower(' + p + ')' : 'lower(' + col + ') like lower(' + p + ')';
  };
  if (attr === 'username') return like('u.user_name');
  if (attr === 'externalid') {
    const p = addParam(params, op === 'eq' ? value : op === 'sw' ? value + '%' : '%' + value + '%');
    return op === 'eq' ? 'u.external_id = ' + p : 'u.external_id like ' + p;
  }
  if (attr === 'emails.value' || attr === 'email') return like('u.email');
  if (attr === 'displayname' || attr === 'name.formatted') return like('u.name');
  if (attr === 'id') return 'u.id::text = ' + addParam(params, value);
  if (attr === 'active') return 'u.active = ' + addParam(params, parseScimBool(value));
  throw new ScimProblem(400, 'Unsupported filter attribute: ' + attr, 'invalidFilter');
}

function groupFilterSql(filter: ScimFilter, params: unknown[]): string {
  const { attr, op, value } = filter;
  const like = (col: string): string => {
    const p = addParam(params, op === 'eq' ? value : op === 'sw' ? value + '%' : '%' + value + '%');
    return op === 'eq' ? 'lower(' + col + ') = lower(' + p + ')' : 'lower(' + col + ') like lower(' + p + ')';
  };
  if (attr === 'displayname') return like('g.display_name');
  if (attr === 'externalid') {
    const p = addParam(params, op === 'eq' ? value : op === 'sw' ? value + '%' : '%' + value + '%');
    return op === 'eq' ? 'g.external_id = ' + p : 'g.external_id like ' + p;
  }
  if (attr === 'id') return 'g.id::text = ' + addParam(params, value);
  throw new ScimProblem(400, 'Unsupported filter attribute: ' + attr, 'invalidFilter');
}

function pagination(c: Context<AppEnv>): { startIndex: number; count: number } {
  const rawStart = c.req.query('startIndex');
  const rawCount = c.req.query('count');
  let startIndex = rawStart === undefined ? 1 : Number.parseInt(rawStart, 10);
  if (!Number.isFinite(startIndex) || startIndex < 1) startIndex = 1;
  let count = rawCount === undefined ? 100 : Number.parseInt(rawCount, 10);
  if (!Number.isFinite(count)) count = 100;
  count = Math.max(0, Math.min(200, count));
  return { startIndex, count };
}

// ---------------------------------------------------------------------------
// Route handlers

async function listUsers(c: Context<AppEnv>, db: Db, tenantId: string): Promise<Response> {
  const params: unknown[] = [tenantId];
  const clauses = ['u.tenant_id = $1', 'u.user_name is not null'];
  const rawFilter = c.req.query('filter');
  if (rawFilter) clauses.push(userFilterSql(parseScimFilter(rawFilter), params));
  const where = clauses.join(' and ');
  const { startIndex, count } = pagination(c);
  const baseUrl = scimBaseUrl();
  const result = await db.read(async (q) => {
    const total = Number((await q('select count(*)::int as n from rock.app_user u where ' + where, params)).rows[0].n);
    const limitParam = addParam(params, count);
    const offsetParam = addParam(params, startIndex - 1);
    const rows = (await q(USER_SELECT + ' where ' + where + ' order by u.sort, u.id limit ' + limitParam + ' offset ' + offsetParam, params)).rows as UserRow[];
    return { total, rows };
  });
  await auditScimRead(db, tenantId, 'scim.user.list', 'app_user', '', { totalResults: result.total, returned: result.rows.length });
  return scimResponse(200, {
    schemas: [SCHEMA_LIST], totalResults: result.total, startIndex, itemsPerPage: result.rows.length,
    Resources: result.rows.map((r) => userResource(r, baseUrl)),
  });
}

async function createUser(c: Context<AppEnv>, db: Db, tenantId: string): Promise<Response> {
  const body = await parseJsonBody(c);
  const fields = stateFromCreate(body);
  const baseUrl = scimBaseUrl();
  try {
    const row = await db.write(async (q) => {
      const roleId = await defaultRoleId(q, tenantId);
      const sort = await nextSort(q, tenantId);
      const r = await q(
        `insert into rock.app_user (id, tenant_id, role_id, name, sort, email, title, active, external_id, user_name)
         values ($10, $1, $2, $3, $4, $5, $6, $7, $8, $9)
         returning id, tenant_id, role_id, name, sort, email, title, active, external_id, user_name, created_at`,
        [tenantId, roleId, fields.name, sort, fields.email, fields.title, fields.active, fields.externalId, fields.userName, randomUUID()],
      );
      const created: UserRow = {
        id: r.rows[0].id, tenant_id: r.rows[0].tenant_id, role_id: r.rows[0].role_id, name: r.rows[0].name,
        sort: r.rows[0].sort, email: r.rows[0].email, title: r.rows[0].title, active: r.rows[0].active,
        external_id: r.rows[0].external_id, user_name: r.rows[0].user_name, created_at: r.rows[0].created_at,
        role_is_admin: false,
      };
      await recordAudit(q, actorFor(tenantId), {
        actorLabel: 'scim', action: 'scim.user.create', objectType: 'app_user', objectId: created.id, outcome: 'success',
        detail: { userName: created.user_name, externalId: created.external_id, active: created.active },
      });
      await emitEvent(q, actorFor(tenantId), {
        type: 'scim.user.created', aggregateType: 'app_user', aggregateId: created.id,
        payload: { userName: created.user_name, externalId: created.external_id, active: created.active },
      });
      return created;
    });
    const resource = userResource(row, baseUrl);
    return scimResponse(201, resource, { location: baseUrl + '/Users/' + row.id });
  } catch (e) {
    if (isUniqueViolation(e)) {
      await auditScimFailure(db, tenantId, 'scim.user.create', 'failure', 'app_user', '', { reason: 'conflict', userName: fields.userName });
      throw new ScimProblem(409, 'A user with this userName, email or externalId already exists', 'uniqueness');
    }
    throw e;
  }
}

async function getUser(c: Context<AppEnv>, db: Db, tenantId: string, id: string): Promise<Response> {
  const row = await db.read((q) => findScimUser(q, tenantId, id));
  if (!row) throw new ScimProblem(404, 'User not found');
  await auditScimRead(db, tenantId, 'scim.user.read', 'app_user', id, {});
  return scimResponse(200, userResource(row, scimBaseUrl()));
}

async function replaceUser(c: Context<AppEnv>, db: Db, tenantId: string, id: string): Promise<Response> {
  const body = await parseJsonBody(c);
  const fields = stateFromCreate(body);
  const existing = await db.read((q) => findScimUser(q, tenantId, id));
  if (!existing) throw new ScimProblem(404, 'User not found');
  if (existing.role_is_admin && !fields.active) {
    await auditScimFailure(db, tenantId, 'scim.user.update', 'denied', 'app_user', id, { reason: 'admin_protected' });
    throw new ScimProblem(403, 'Admin users cannot be deactivated through SCIM');
  }
  const baseUrl = scimBaseUrl();
  try {
    const row = await db.write(async (q) => {
      const r = await q(
        `update rock.app_user set name = $3, email = $4, title = $5, active = $6, external_id = $7, user_name = $8
          where id = $1 and tenant_id = $2 and user_name is not null
          returning id, tenant_id, role_id, name, sort, email, title, active, external_id, user_name, created_at`,
        [id, tenantId, fields.name, fields.email, fields.title, fields.active, fields.externalId, fields.userName],
      );
      if (!r.rows[0]) throw new ScimProblem(404, 'User not found');
      if (!fields.active) await revokeUserSessions(q, tenantId, id);
      const updated: UserRow = {
        id: r.rows[0].id, tenant_id: r.rows[0].tenant_id, role_id: r.rows[0].role_id, name: r.rows[0].name,
        sort: r.rows[0].sort, email: r.rows[0].email, title: r.rows[0].title, active: r.rows[0].active,
        external_id: r.rows[0].external_id, user_name: r.rows[0].user_name, created_at: r.rows[0].created_at,
        role_is_admin: existing.role_is_admin,
      };
      await recordAudit(q, actorFor(tenantId), {
        actorLabel: 'scim', action: 'scim.user.update', objectType: 'app_user', objectId: id, outcome: 'success',
        detail: { userName: updated.user_name, externalId: updated.external_id, active: updated.active, sessionsRevoked: !fields.active },
      });
      await emitEvent(q, actorFor(tenantId), {
        type: 'scim.user.updated', aggregateType: 'app_user', aggregateId: id,
        payload: { userName: updated.user_name, externalId: updated.external_id, active: updated.active },
      });
      return updated;
    });
    return scimResponse(200, userResource(row, baseUrl));
  } catch (e) {
    if (isUniqueViolation(e)) {
      await auditScimFailure(db, tenantId, 'scim.user.update', 'failure', 'app_user', id, { reason: 'conflict', userName: fields.userName });
      throw new ScimProblem(409, 'A user with this userName, email or externalId already exists', 'uniqueness');
    }
    throw e;
  }
}

async function patchUser(c: Context<AppEnv>, db: Db, tenantId: string, id: string): Promise<Response> {
  const body = await parseJsonBody(c);
  const operations = body.Operations;
  if (!Array.isArray(operations)) throw new ScimProblem(400, 'PATCH requires Operations[]', 'invalidSyntax');
  const existing = await db.read((q) => findScimUser(q, tenantId, id));
  if (!existing) throw new ScimProblem(404, 'User not found');
  const next = applyUserPatch(stateFromRow(existing), operations);
  if (existing.role_is_admin && !next.active) {
    await auditScimFailure(db, tenantId, 'scim.user.update', 'denied', 'app_user', id, { reason: 'admin_protected' });
    throw new ScimProblem(403, 'Admin users cannot be deactivated through SCIM');
  }
  const baseUrl = scimBaseUrl();
  try {
    const row = await db.write(async (q) => {
      const r = await q(
        `update rock.app_user set name = $3, email = $4, title = $5, active = $6, external_id = $7, user_name = $8
          where id = $1 and tenant_id = $2 and user_name is not null
          returning id, tenant_id, role_id, name, sort, email, title, active, external_id, user_name, created_at`,
        [id, tenantId, next.name, next.email, next.title, next.active, next.externalId, next.userName],
      );
      if (!r.rows[0]) throw new ScimProblem(404, 'User not found');
      if (!next.active) await revokeUserSessions(q, tenantId, id);
      const updated: UserRow = {
        id: r.rows[0].id, tenant_id: r.rows[0].tenant_id, role_id: r.rows[0].role_id, name: r.rows[0].name,
        sort: r.rows[0].sort, email: r.rows[0].email, title: r.rows[0].title, active: r.rows[0].active,
        external_id: r.rows[0].external_id, user_name: r.rows[0].user_name, created_at: r.rows[0].created_at,
        role_is_admin: existing.role_is_admin,
      };
      await recordAudit(q, actorFor(tenantId), {
        actorLabel: 'scim', action: 'scim.user.update', objectType: 'app_user', objectId: id, outcome: 'success',
        detail: { userName: updated.user_name, externalId: updated.external_id, active: updated.active, sessionsRevoked: !next.active },
      });
      await emitEvent(q, actorFor(tenantId), {
        type: 'scim.user.updated', aggregateType: 'app_user', aggregateId: id,
        payload: { userName: updated.user_name, externalId: updated.external_id, active: updated.active },
      });
      return updated;
    });
    return scimResponse(200, userResource(row, baseUrl));
  } catch (e) {
    if (isUniqueViolation(e)) {
      await auditScimFailure(db, tenantId, 'scim.user.update', 'failure', 'app_user', id, { reason: 'conflict', userName: next.userName });
      throw new ScimProblem(409, 'A user with this userName, email or externalId already exists', 'uniqueness');
    }
    throw e;
  }
}

async function deleteUser(c: Context<AppEnv>, db: Db, tenantId: string, id: string): Promise<Response> {
  const existing = await db.read((q) => findScimUser(q, tenantId, id));
  if (!existing) throw new ScimProblem(404, 'User not found');
  if (existing.role_is_admin) {
    await auditScimFailure(db, tenantId, 'scim.user.delete', 'denied', 'app_user', id, { reason: 'admin_protected' });
    throw new ScimProblem(403, 'Admin users cannot be deactivated through SCIM');
  }
  await db.write(async (q) => {
    const r = await q(
      `update rock.app_user set active = false, user_name = null, external_id = null
        where id = $1 and tenant_id = $2 and user_name is not null returning id`,
      [id, tenantId],
    );
    if (!r.rows[0]) throw new ScimProblem(404, 'User not found');
    await revokeUserSessions(q, tenantId, id);
    await recordAudit(q, actorFor(tenantId), {
      actorLabel: 'scim', action: 'scim.user.delete', objectType: 'app_user', objectId: id, outcome: 'success',
      detail: { logicalDelete: true, sessionsRevoked: true },
    });
    await emitEvent(q, actorFor(tenantId), {
      type: 'scim.user.deleted', aggregateType: 'app_user', aggregateId: id, payload: { logicalDelete: true },
    });
  });
  return scimResponse(204, undefined);
}

async function listGroups(c: Context<AppEnv>, db: Db, tenantId: string): Promise<Response> {
  const params: unknown[] = [tenantId];
  const clauses = ['g.tenant_id = $1'];
  const rawFilter = c.req.query('filter');
  if (rawFilter) clauses.push(groupFilterSql(parseScimFilter(rawFilter), params));
  const where = clauses.join(' and ');
  const { startIndex, count } = pagination(c);
  const baseUrl = scimBaseUrl();
  const result = await db.read(async (q) => {
    const total = Number((await q('select count(*)::int as n from rock.scim_group g where ' + where, params)).rows[0].n);
    const limitParam = addParam(params, count);
    const offsetParam = addParam(params, startIndex - 1);
    const rows = (await q(
      'select g.id, g.tenant_id, g.role_id, g.display_name, g.external_id, g.created_at, g.updated_at from rock.scim_group g where ' + where + ' order by g.created_at, g.id limit ' + limitParam + ' offset ' + offsetParam,
      params,
    )).rows as GroupRow[];
    const members = await loadGroupMembers(q, tenantId, rows.map((r) => r.id));
    return { total, rows, members };
  });
  await auditScimRead(db, tenantId, 'scim.group.list', 'scim_group', '', { totalResults: result.total, returned: result.rows.length });
  return scimResponse(200, {
    schemas: [SCHEMA_LIST], totalResults: result.total, startIndex, itemsPerPage: result.rows.length,
    Resources: result.rows.map((r) => groupResource(r, result.members.get(r.id) ?? [], baseUrl)),
  });
}

async function getGroup(c: Context<AppEnv>, db: Db, tenantId: string, id: string): Promise<Response> {
  const result = await db.read(async (q) => {
    const row = await findScimGroup(q, tenantId, id);
    if (!row) return null;
    const members = await loadGroupMembers(q, tenantId, [row.id]);
    return groupResource(row, members.get(row.id) ?? [], scimBaseUrl());
  });
  if (!result) throw new ScimProblem(404, 'Group not found');
  await auditScimRead(db, tenantId, 'scim.group.read', 'scim_group', id, {});
  return scimResponse(200, result);
}

async function createGroup(c: Context<AppEnv>, db: Db, tenantId: string): Promise<Response> {
  const body = await parseJsonBody(c);
  const displayName = asString(body.displayName, 'displayName');
  const externalId = parseExternalId(body.externalId);
  const baseUrl = scimBaseUrl();
  try {
    const resource = await db.write(async (q) => {
      const memberIds = await resolveActiveMembers(q, tenantId, body.members);
      const roleId = await roleIdForGroupName(q, tenantId, displayName);
      const r = await q(
        `insert into rock.scim_group (tenant_id, role_id, display_name, external_id)
         values ($1, $2, $3, $4) returning id, tenant_id, role_id, display_name, external_id, created_at, updated_at`,
        [tenantId, roleId, displayName, externalId],
      );
      const row = r.rows[0] as GroupRow;
      for (const userId of memberIds) {
        await q('insert into rock.scim_group_member (group_id, user_id, tenant_id) values ($1, $2, $3)', [row.id, userId, tenantId]);
      }
      if (memberIds.length) await syncUserRolesFromScimGroups(q, tenantId, memberIds);
      await recordAudit(q, actorFor(tenantId), {
        actorLabel: 'scim', action: 'scim.group.create', objectType: 'scim_group', objectId: row.id, outcome: 'success',
        detail: { displayName, roleId, memberIds },
      });
      await emitEvent(q, actorFor(tenantId), {
        type: 'scim.group.created', aggregateType: 'scim_group', aggregateId: row.id,
        payload: { displayName, roleId, memberIds },
      });
      const members = await loadGroupMembers(q, tenantId, [row.id]);
      return groupResource(row, members.get(row.id) ?? [], baseUrl);
    });
    return scimResponse(201, resource, { location: baseUrl + '/Groups/' + String(resource.id) });
  } catch (e) {
    if (isUniqueViolation(e)) {
      await auditScimFailure(db, tenantId, 'scim.group.create', 'failure', 'scim_group', '', { reason: 'role_already_linked', displayName });
      throw new ScimProblem(409, 'A group is already linked to this role', 'uniqueness');
    }
    throw e;
  }
}

async function replaceGroup(c: Context<AppEnv>, db: Db, tenantId: string, id: string): Promise<Response> {
  const body = await parseJsonBody(c);
  const displayName = asString(body.displayName, 'displayName');
  const externalId = parseExternalId(body.externalId);
  const existing = await db.read((q) => findScimGroup(q, tenantId, id));
  if (!existing) throw new ScimProblem(404, 'Group not found');
  const baseUrl = scimBaseUrl();
  try {
    const resource = await db.write(async (q) => {
      const memberIds = await resolveActiveMembers(q, tenantId, body.members);
      const roleId = await roleIdForGroupName(q, tenantId, displayName);
      const r = await q(
        `update rock.scim_group set role_id = $3, display_name = $4, external_id = $5, updated_at = now()
          where id = $1 and tenant_id = $2 returning id, tenant_id, role_id, display_name, external_id, created_at, updated_at`,
        [id, tenantId, roleId, displayName, externalId],
      );
      if (!r.rows[0]) throw new ScimProblem(404, 'Group not found');
      const row = r.rows[0] as GroupRow;
      const prevMembers = (await q('select user_id from rock.scim_group_member where group_id = $1 and tenant_id = $2', [id, tenantId])).rows.map((m) => String(m.user_id));
      await q('delete from rock.scim_group_member where group_id = $1 and tenant_id = $2', [id, tenantId]);
      for (const userId of memberIds) {
        await q('insert into rock.scim_group_member (group_id, user_id, tenant_id) values ($1, $2, $3)', [id, userId, tenantId]);
      }
      await syncUserRolesFromScimGroups(q, tenantId, [...prevMembers, ...memberIds]);
      await recordAudit(q, actorFor(tenantId), {
        actorLabel: 'scim', action: 'scim.group.update', objectType: 'scim_group', objectId: id, outcome: 'success',
        detail: { displayName, roleId, memberIds },
      });
      await emitEvent(q, actorFor(tenantId), {
        type: 'scim.group.updated', aggregateType: 'scim_group', aggregateId: id,
        payload: { displayName, roleId, memberIds },
      });
      const members = await loadGroupMembers(q, tenantId, [id]);
      return groupResource(row, members.get(id) ?? [], baseUrl);
    });
    return scimResponse(200, resource);
  } catch (e) {
    if (isUniqueViolation(e)) {
      await auditScimFailure(db, tenantId, 'scim.group.update', 'failure', 'scim_group', id, { reason: 'role_already_linked', displayName });
      throw new ScimProblem(409, 'A group is already linked to this role', 'uniqueness');
    }
    throw e;
  }
}

async function patchGroup(c: Context<AppEnv>, db: Db, tenantId: string, id: string): Promise<Response> {
  const body = await parseJsonBody(c);
  const operations = body.Operations;
  if (!Array.isArray(operations)) throw new ScimProblem(400, 'PATCH requires Operations[]', 'invalidSyntax');
  const existing = await db.read((q) => findScimGroup(q, tenantId, id));
  if (!existing) throw new ScimProblem(404, 'Group not found');
  const baseUrl = scimBaseUrl();
  try {
    const resource = await db.write(async (q) => {
      // Lock and re-read the group row inside this transaction before reading members, so concurrent PATCHes cannot lose updates.
      const locked = (await q('select id, tenant_id, role_id, display_name, external_id, created_at, updated_at from rock.scim_group where id = $1 and tenant_id = $2 for update', [id, tenantId])).rows[0] as GroupRow | undefined;
      if (!locked) throw new ScimProblem(404, 'Group not found');
      const state = await groupStateFromRow(q, tenantId, locked);
      const next = await applyGroupPatch(q, tenantId, state, operations);
      const r = await q(
        `update rock.scim_group set role_id = $3, display_name = $4, external_id = $5, updated_at = now()
          where id = $1 and tenant_id = $2 returning id, tenant_id, role_id, display_name, external_id, created_at, updated_at`,
        [id, tenantId, next.roleId, next.displayName, next.externalId],
      );
      if (!r.rows[0]) throw new ScimProblem(404, 'Group not found');
      const row = r.rows[0] as GroupRow;
      const prevMembers = (await q('select user_id from rock.scim_group_member where group_id = $1 and tenant_id = $2', [id, tenantId])).rows.map((m) => String(m.user_id));
      await q('delete from rock.scim_group_member where group_id = $1 and tenant_id = $2', [id, tenantId]);
      for (const userId of next.memberIds) {
        await q('insert into rock.scim_group_member (group_id, user_id, tenant_id) values ($1, $2, $3)', [id, userId, tenantId]);
      }
      await syncUserRolesFromScimGroups(q, tenantId, [...prevMembers, ...next.memberIds]);
      await recordAudit(q, actorFor(tenantId), {
        actorLabel: 'scim', action: 'scim.group.update', objectType: 'scim_group', objectId: id, outcome: 'success',
        detail: { displayName: next.displayName, roleId: next.roleId, memberIds: next.memberIds },
      });
      await emitEvent(q, actorFor(tenantId), {
        type: 'scim.group.updated', aggregateType: 'scim_group', aggregateId: id,
        payload: { displayName: next.displayName, roleId: next.roleId, memberIds: next.memberIds },
      });
      const members = await loadGroupMembers(q, tenantId, [id]);
      return groupResource(row, members.get(id) ?? [], baseUrl);
    });
    return scimResponse(200, resource);
  } catch (e) {
    if (isUniqueViolation(e)) {
      await auditScimFailure(db, tenantId, 'scim.group.update', 'failure', 'scim_group', id, { reason: 'role_already_linked' });
      throw new ScimProblem(409, 'A group is already linked to this role', 'uniqueness');
    }
    throw e;
  }
}

async function deleteGroup(c: Context<AppEnv>, db: Db, tenantId: string, id: string): Promise<Response> {
  const existing = await db.read((q) => findScimGroup(q, tenantId, id));
  if (!existing) throw new ScimProblem(404, 'Group not found');
  await db.write(async (q) => {
    const oldMembers = (await q('select user_id from rock.scim_group_member where group_id = $1 and tenant_id = $2', [id, tenantId])).rows.map((m) => String(m.user_id));
    const r = await q('delete from rock.scim_group where id = $1 and tenant_id = $2 returning id', [id, tenantId]);
    if (!r.rows[0]) throw new ScimProblem(404, 'Group not found');
    await syncUserRolesFromScimGroups(q, tenantId, oldMembers);
    await recordAudit(q, actorFor(tenantId), {
      actorLabel: 'scim', action: 'scim.group.delete', objectType: 'scim_group', objectId: id, outcome: 'success', detail: { displayName: existing.display_name },
    });
    await emitEvent(q, actorFor(tenantId), {
      type: 'scim.group.deleted', aggregateType: 'scim_group', aggregateId: id, payload: { displayName: existing.display_name },
    });
  });
  return scimResponse(204, undefined);
}

// ---------------------------------------------------------------------------
// Mount

export function mountScim(app: Hono<AppEnv>, db: Db): void {
  const wrap = (fn: (c: Context<AppEnv>, tenantId: string) => Promise<Response>) => async (c: Context<AppEnv>): Promise<Response> => {
    let tenantId: string | undefined;
    try {
      tenantId = authenticateScim(c);
      // Authenticated SCIM requests (including unauthenticated-response paths after token check) run inside the token tenant.
      const tenant = tenantId; return await runWithTenant(tenant, () => fn(c, tenant));
    } catch (e) {
      if (e instanceof ScimProblem) {
        if (e.status === 401 && (c.req.header('authorization') ?? '').trim().length > 0) {
          recordUnknownAuthAttempt('scim_bearer', c.req.method, c.req.path);
        }
        return scimError(e.status, e.message, e.scimType, e.status === 401 ? { 'www-authenticate': 'Bearer' } : {}, undefined, { cause: e, context: `${c.req.method} ${c.req.path}` });
      }
      if (isUniqueViolation(e)) return scimError(409, 'Resource already exists', 'uniqueness', {}, undefined, { cause: e, context: `${c.req.method} ${c.req.path}` });
      const errorId = newErrorId();
      logServerError(errorId, `${c.req.method} ${c.req.path}`, e, { status: 500 });
      return scimError(500, 'Internal SCIM error', undefined, {}, errorId, { alreadyLogged: true });
    }
  };

  app.get('/scim/v2/ServiceProviderConfig', wrap(async (c, tenantId) => {
    const baseUrl = scimBaseUrl();
    return scimResponse(200, {
      schemas: [SCHEMA_SPC], documentationUri: 'https://example.invalid/rock/scim',
      patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
      authenticationSchemes: [{ type: 'oauthbearertoken', name: 'OAuth Bearer Token', description: 'Rock SCIM bearer token', primary: true }],
      meta: { resourceType: 'ServiceProviderConfig', location: baseUrl + '/ServiceProviderConfig' },
    });
  }));

  app.get('/scim/v2/Users', wrap((c, tenantId) => listUsers(c, db, tenantId)));
  app.post('/scim/v2/Users', wrap((c, tenantId) => createUser(c, db, tenantId)));
  app.get('/scim/v2/Users/:id', wrap((c, tenantId) => getUser(c, db, tenantId, c.req.param('id') ?? '')));
  app.put('/scim/v2/Users/:id', wrap((c, tenantId) => replaceUser(c, db, tenantId, c.req.param('id') ?? '')));
  app.patch('/scim/v2/Users/:id', wrap((c, tenantId) => patchUser(c, db, tenantId, c.req.param('id') ?? '')));
  app.delete('/scim/v2/Users/:id', wrap((c, tenantId) => deleteUser(c, db, tenantId, c.req.param('id') ?? '')));

  app.get('/scim/v2/Groups', wrap((c, tenantId) => listGroups(c, db, tenantId)));
  app.post('/scim/v2/Groups', wrap((c, tenantId) => createGroup(c, db, tenantId)));
  app.get('/scim/v2/Groups/:id', wrap((c, tenantId) => getGroup(c, db, tenantId, c.req.param('id') ?? '')));
  app.put('/scim/v2/Groups/:id', wrap((c, tenantId) => replaceGroup(c, db, tenantId, c.req.param('id') ?? '')));
  app.patch('/scim/v2/Groups/:id', wrap((c, tenantId) => patchGroup(c, db, tenantId, c.req.param('id') ?? '')));
  app.delete('/scim/v2/Groups/:id', wrap((c, tenantId) => deleteGroup(c, db, tenantId, c.req.param('id') ?? '')));
}
