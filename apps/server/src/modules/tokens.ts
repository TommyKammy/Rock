import { randomBytes } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { type Db, runWithTenant } from '@rock/db';
import { VISIBLE_DEALS, HttpError, type Ctx } from '../access.ts';
import {
  AUDIT_WRITE_FAILED_CODE,
  AUDIT_WRITE_FAILED_MESSAGES,
  collectUniqueUuids,
  recordAudit,
  recordDenied,
  recordDeniedIfExists,
  recordPreDisclosureAudit,
  recordUnknownAuthAttempt,
  throwDenied,
  type DisclosureTarget,
  type McpDisclosureDestination,
} from '../audit.ts';
import { check } from '../authz.ts';
import type { AppEnv } from '../env.ts';
import { readJson } from '../http.ts';
import { createNotification } from './notifications.ts';
import { sha256Hex } from '../request-auth.ts';
import { AI_EXCLUDED_DEAL_EVENT_KINDS, getDeal, listAccounts, listDeals, me, overview } from '../usecases.ts';
import { only, text, uuid } from '../validation.ts';
import { evaluateMcpGate } from '../data-policy.ts';
import { ensureTenantPolicyLoaded } from './access-policy.ts';
import { ERROR_ID_HEADER, defaultErrorCode, logServerError, newErrorId } from '../error-response.ts';

class McpToolInputError extends Error {
  readonly code: string;
  constructor(message: string, code = 'MCP_INVALID_ARGS') { super(message); this.code = code; }
}

// Admin-issued, read-only bearer tokens for MCP agents. Every tool call runs through the same
// least-privilege app-role/RLS context and AccessKit projection as the linked human user.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^rock_pat_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{32,})$/i;
const MAX_BODY = 64 * 1024;

type TokenCtx = Ctx & { tokenId: string; tokenName: string; scopes: string[] };

const TOOLS = [
  { name: 'get_current_user', description: '現在のトークンに紐づく利用者、チーム、権限、停滞日数を返します。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_deals', description: '閲覧可能な商談を一覧します（読み取り専用）。AccessKitにより閲覧できない項目は返しません。', inputSchema: { type: 'object', properties: { q: { type: 'string', description: '商談名・取引先名の部分一致' }, stage: { type: 'string', enum: ['contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost'] }, ownerId: { type: 'string' }, openOnly: { type: 'boolean', description: '既定は true（進行中のみ）' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'get_deal', description: '閲覧可能な1件の商談詳細と履歴（取引先担当者・関係者（contact）・カスタム項目（custom）・上長メモ（management_note）の変更履歴を除く）を返します。閲覧権限のない商談IDは見つかりませんとして扱います。', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
  { name: 'get_overview', description: '閲覧可能な商談のKPI、ステージ別集計、要注意商談、直近の動きを返します。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_accounts', description: '閲覧可能な取引先を一覧します（読み取り専用）。', inputSchema: { type: 'object', properties: { q: { type: 'string', description: '取引先名の部分一致' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'get_forecast', description: '現在のテナント設定（ステージ確率）を反映した加重予測とステージ別内訳を返します。', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
] as const;

async function resolveToken(db: Db, raw: string | undefined): Promise<TokenCtx | null> {
  if (!raw) return null;
  const m = TOKEN_RE.exec(raw); if (!m) return null;
  const tenantId = m[1].toLowerCase(); const hash = sha256Hex(raw);
  return runWithTenant(tenantId, () => db.read(async (q) => {
    const row = (await q(
      `select t.id as token_id, t.name as token_name, t.scopes, u.id, u.name, u.email, u.role_id, r.name as role_name, r.is_admin,
         exists (select 1 from rock.sales_role c where c.parent_id = u.role_id and c.tenant_id = u.tenant_id) as manages
         from rock.api_token t join rock.app_user u on u.id = t.user_id and u.tenant_id = t.tenant_id
         join rock.sales_role r on r.id = u.role_id and r.tenant_id = u.tenant_id
        where t.tenant_id = $1 and t.token_hash = $2 and t.revoked_at is null and t.expires_at > now() and u.active`, [tenantId, hash])).rows[0];
    if (!row) return null;
    const scopes = Array.isArray(row.scopes) ? row.scopes.map(String) : [];
    if (!scopes.includes('mcp:read')) return null;
    const roles = ['rep', ...(row.manages ? ['manager'] : []), ...(row.is_admin ? ['admin'] : [])];
    return { tenantId, userId: row.id, name: row.name, roleId: row.role_id, roleName: row.role_name, isAdmin: row.is_admin, roles, authMethod: 'api_token' as const, tokenId: row.token_id, tokenName: row.token_name, scopes };
  }));
}

function argObject(args: unknown): Record<string, any> {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) throw new McpToolInputError('引数はオブジェクトで指定してください。');
  return args as Record<string, any>;
}
function argLimit(v: unknown): number {
  if (v === undefined) return 20;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 50) throw new McpToolInputError('limitは1〜50の整数で指定してください。');
  return v;
}
function argString(v: unknown, name: string, max = 100): string {
  if (typeof v !== 'string') throw new McpToolInputError(name + 'は文字列で指定してください。');
  if (v.length > max) throw new McpToolInputError(name + 'は' + max + '文字以内で指定してください。');
  return v;
}

const KNOWN_TOOL_NAMES = new Set<string>(TOOLS.map((t) => t.name));

function cleanOriginHeader(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    return parsed.origin.slice(0, 120);
  } catch {
    return undefined;
  }
}

function buildMcpDestination(c: Context<AppEnv>, token: TokenCtx): McpDisclosureDestination {
  const origin = cleanOriginHeader(c.req.header('origin'));
  const hasClientHeader = Boolean(c.req.header('x-mcp-client')?.trim());
  const hasUserAgent = Boolean(c.req.header('user-agent')?.trim());
  return {
    kind: 'mcp_client',
    channel: 'mcp_http',
    client: 'api_token:' + token.tokenId,
    clientKind: origin ? 'origin_http' : 'mcp_http',
    tokenId: token.tokenId,
    ...(origin ? { origin } : {}),
    hasClientHeader,
    hasUserAgent,
  };
}

async function callTool(db: Db, ctx: TokenCtx, name: string, rawArgs: unknown): Promise<{ data: unknown; target: DisclosureTarget }> {
  const args = argObject(rawArgs);
  if (name === 'get_current_user') {
    const raw = await me(db, ctx);
    const data = {
      ...raw,
      contactCreateFields: (raw.contactCreateFields ?? []).filter((f: string) => f !== 'reports_to_contact_id'),
      contactUpdateFields: (raw.contactUpdateFields ?? []).filter((f: string) => f !== 'reports_to_contact_id'),
    };
    return { data, target: { kind: 'user', objectType: 'app_user', ids: collectUniqueUuids([ctx.userId], 1), count: 1 } };
  }
  if (name === 'list_deals') {
    if (args.stage !== undefined && !['contact', 'discovery', 'proposal', 'negotiation', 'won', 'lost'].includes(args.stage)) throw new McpToolInputError('stageが正しくありません。');
    if (args.ownerId !== undefined && (typeof args.ownerId !== 'string' || !UUID_RE.test(args.ownerId))) throw new McpToolInputError('ownerIdが正しくありません。');
    if (args.openOnly !== undefined && typeof args.openOnly !== 'boolean') throw new McpToolInputError('openOnlyは真偽値で指定してください。');
    const q = args.q === undefined ? '' : argString(args.q, 'q').trim().toLowerCase();
    const limit = argLimit(args.limit); const openOnly = args.openOnly !== false;
    // Record effective active filter predicates only (never raw query values or limit).
    const filterKinds: string[] = [];
    if (q) filterKinds.push('q');
    if (args.stage !== undefined) filterKinds.push('stage');
    if (args.ownerId !== undefined) filterKinds.push('ownerId');
    if (openOnly) filterKinds.push('openOnly');
    const all = await listDeals(db, ctx);
    const matched = all.filter((d: any) => (openOnly ? d.is_open : true)
      && (args.stage === undefined || d.stage === args.stage)
      && (args.ownerId === undefined || d.owner_id === args.ownerId)
      && (!q || String(d.name ?? '').toLowerCase().includes(q) || String(d.account_name ?? '').toLowerCase().includes(q)));
    const items = matched.slice(0, limit);
    const ids = collectUniqueUuids(items.map((d: any) => d.id));
    return {
      data: { total: matched.length, returned: Math.min(matched.length, limit), truncated: matched.length > limit, items },
      target: { kind: 'deal_list', objectType: 'deal', ids, count: items.length, total: matched.length, limit, filterKinds },
    };
  }
  if (name === 'get_deal') {
    const id = argString(args.id, 'id', 64); if (!UUID_RE.test(id)) throw new McpToolInputError('idは商談のUUIDで指定してください。');
    const data = await getDeal(db, ctx, id, { excludeEventKinds: AI_EXCLUDED_DEAL_EVENT_KINDS });
    return { data, target: { kind: 'deal', objectType: 'deal', ids: [id.toLowerCase()], count: 1 } };
  }
  if (name === 'get_overview') {
    const data = await overview(db, ctx);
    const ids = collectUniqueUuids([...data.attention.map((d: any) => d.id), ...data.moves.map((m: any) => m.deal_id)]);
    const memberIds = collectUniqueUuids(data.members.map((m: any) => m.owner_id));
    const aggregateCount = Number(data.kpi?.open_count ?? 0);
    const returnedCount = data.attention.length + data.moves.length + data.members.length + data.stages.length;
    return {
      data,
      target: {
        kind: 'pipeline_overview',
        objectType: 'deal',
        ids,
        memberIds,
        count: aggregateCount,
        aggregateCount,
        returnedCount,
        attentionCount: data.attention.length,
        movesCount: data.moves.length,
        membersCount: data.members.length,
        stageCount: data.stages.length,
      },
    };
  }
  if (name === 'list_accounts') {
    const q = args.q === undefined ? '' : argString(args.q, 'q').trim().toLowerCase();
    const limit = argLimit(args.limit);
    const filterKinds: string[] = [];
    if (q) filterKinds.push('q');
    const all = await listAccounts(db, ctx);
    const matched = all.filter((a: any) => !q || String(a.name ?? '').toLowerCase().includes(q));
    const items = matched.slice(0, limit);
    const ids = collectUniqueUuids(items.map((a: any) => a.id));
    return {
      data: { total: matched.length, returned: Math.min(matched.length, limit), truncated: matched.length > limit, items },
      target: { kind: 'account_list', objectType: 'account', ids, count: items.length, total: matched.length, limit, filterKinds },
    };
  }
  if (name === 'get_forecast') {
    return db.read(async (q) => {
      const params = [ctx.tenantId, ctx.userId];
      const summary = (await q(`with ${VISIBLE_DEALS} select count(*) filter (where is_open)::int as open_count, coalesce(sum(amount) filter (where is_open), 0)::bigint as open_amount, coalesce(sum(((amount * probability) + 50) / 100) filter (where is_open), 0)::bigint as weighted_amount from v`, params)).rows[0];
      const byStage = (await q(`with ${VISIBLE_DEALS} select stage, count(*)::int as count, coalesce(sum(amount), 0)::bigint as amount, probability, coalesce(sum(((amount * probability) + 50) / 100), 0)::bigint as weighted_amount from v where is_open group by stage, probability order by case stage when 'contact' then 1 when 'discovery' then 2 when 'proposal' then 3 when 'negotiation' then 4 else 5 end, stage`, params)).rows;
      const cfg = (await q('select probabilities from rock.sales_process where tenant_id = $1', [ctx.tenantId])).rows[0];
      const probabilities = { contact: 10, discovery: 25, proposal: 50, negotiation: 75, ...(cfg?.probabilities ?? {}), won: 100, lost: 0 };
      const amountReadable = check(ctx, 'Deal', 'read').fields.includes('amount');
      const data = {
        probabilityByStage: probabilities,
        summary: amountReadable ? { open_count: summary.open_count, open_amount: Number(summary.open_amount), weighted_amount: Number(summary.weighted_amount) } : { open_count: summary.open_count },
        byStage: byStage.map((s: any) => ({ stage: s.stage, count: s.count, probability: s.probability, ...(amountReadable ? { amount: Number(s.amount), weighted_amount: Number(s.weighted_amount) } : {}) })),
      };
      return {
        data,
        target: { kind: 'forecast', objectType: 'deal', ids: [], count: Number(summary.open_count ?? 0), stageCount: byStage.length },
      };
    });
  }
  throw new McpToolInputError('指定されたツールは利用できません。読み取り専用ツールのみ利用できます。', 'MCP_TOOL_NOT_FOUND');
}

export function mountTokens(app: Hono<AppEnv>, db: Db): void {
  // ---- Admin token management
  async function requireAdmin(ctx: Ctx, action: string, objectId = ''): Promise<void> {
    if (!ctx.isAdmin) {
      await throwDenied(db, ctx, { action, objectType: 'api_token', objectId, detail: { reason: 'NOT_ADMIN' } }, new HttpError(403, 'この操作には管理者の権限が必要です。', 'NOT_ADMIN'));
    }
  }
  app.get('/tokens', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(ctx, 'api_token.list');
    const items = await db.read(async (q) => (await q(
      `select t.id, t.name, t.user_id, u.name as user_name, t.token_prefix, t.scopes, t.expires_at, t.revoked_at, t.last_used_at, t.created_at, cu.name as created_by_name
         from rock.api_token t join rock.app_user u on u.id = t.user_id and u.tenant_id = t.tenant_id left join rock.app_user cu on cu.id = t.created_by and cu.tenant_id = t.tenant_id
        where t.tenant_id = $1 order by t.created_at desc, t.id desc limit 200`, [ctx.tenantId])).rows.map((r) => ({
      id: r.id, name: r.name, user_id: r.user_id, user_name: r.user_name, token_prefix: r.token_prefix,
      scopes: r.scopes, expires_at: r.expires_at, revoked_at: r.revoked_at, last_used_at: r.last_used_at,
      created_at: r.created_at, created_by_name: r.created_by_name,
      expired: new Date(r.expires_at).getTime() <= Date.now(),
      active: !r.revoked_at && new Date(r.expires_at).getTime() > Date.now(),
    })));
    const gate = await evaluateMcpGate(db);
    return c.json({ items, mcp: { available: gate.allowed, reason: gate.reason, message: gate.message } });
  });
  app.get('/tokens/mine', async (c) => {
    const ctx = c.var.ctx;
    const activeOnlyRaw = c.req.query('activeOnly');
    const activeOnly = activeOnlyRaw === '1' || activeOnlyRaw === 'true';
    const rawLimit = c.req.query('limit');
    const rawOffset = c.req.query('offset');
    let limit = 200;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) throw new HttpError(422, 'limitは1〜200の整数で指定してください。', 'VALIDATION_ERROR');
      const parsed = Number(rawLimit);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200) throw new HttpError(422, 'limitは1〜200の整数で指定してください。', 'VALIDATION_ERROR');
      limit = parsed;
    }
    let offset = 0;
    if (rawOffset !== undefined && rawOffset !== '') {
      if (!/^\d+$/.test(rawOffset)) throw new HttpError(422, 'offsetは0以上の整数で指定してください。', 'VALIDATION_ERROR');
      const parsed = Number(rawOffset);
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new HttpError(422, 'offsetは0以上の整数で指定してください。', 'VALIDATION_ERROR');
      offset = parsed;
    }
    const whereSql = activeOnly
      ? 't.tenant_id = $1 and t.user_id = $2 and t.revoked_at is null and t.expires_at > now()'
      : 't.tenant_id = $1 and t.user_id = $2';
    const result = await db.read(async (q) => {
      const total = Number((await q(`select count(*)::int as n from rock.api_token t where ${whereSql}`, [ctx.tenantId, ctx.userId])).rows[0]?.n ?? 0);
      const rows = (await q(
        `select t.id, t.name, t.user_id, t.scopes, t.expires_at, t.revoked_at, t.last_used_at, t.created_at, cu.name as created_by_name
           from rock.api_token t
           left join rock.app_user cu on cu.id = t.created_by and cu.tenant_id = t.tenant_id
          where ${whereSql}
          order by (t.revoked_at is null and t.expires_at > now()) desc, t.created_at desc, t.id desc
          limit $3 offset $4`,
        [ctx.tenantId, ctx.userId, limit, offset],
      )).rows;
      const items = rows.map((r) => ({
        id: r.id,
        name: r.name,
        user_id: r.user_id,
        scopes: r.scopes,
        expires_at: r.expires_at,
        revoked_at: r.revoked_at,
        last_used_at: r.last_used_at,
        created_at: r.created_at,
        created_by_name: r.created_by_name,
        expired: new Date(r.expires_at).getTime() <= Date.now(),
        active: !r.revoked_at && new Date(r.expires_at).getTime() > Date.now(),
      }));
      return { items, total, limit, offset, hasMore: offset + items.length < total };
    });
    return c.json(result);
  });
  app.delete('/tokens/mine/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) throw new HttpError(404, 'トークンが見つかりません。');
    const row = await db.write(async (q) => {
      const r = (await q(
        'update rock.api_token set revoked_at = coalesce(revoked_at, now()) where id = $1 and tenant_id = $2 and user_id = $3 returning id, name, revoked_at',
        [id, ctx.tenantId, ctx.userId],
      )).rows[0];
      if (!r) return null;
      await recordAudit(q, ctx, { action: 'api_token.revoke_self', objectType: 'api_token', objectId: id, detail: { name: r.name } });
      return r;
    });
    if (!row) {
      await recordDeniedIfExists(db, ctx, {
        table: 'api_token',
        id,
        action: 'api_token.revoke_self',
        objectType: 'api_token',
        operation: 'delete',
      });
      throw new HttpError(404, 'トークンが見つかりません。');
    }
    return c.json({ revoked: true, id: row.id, revoked_at: row.revoked_at });
  });
  app.get('/tokens/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = c.req.param('id');
    if (!UUID_RE.test(id)) throw new HttpError(404, 'トークンが見つかりません。');
    await requireAdmin(ctx, 'api_token.read', id);
    const row = await db.read(async (q) => (await q(
      `select t.id, t.name, t.user_id, u.name as user_name, t.created_by, cu.name as created_by_name,
              t.scopes, t.expires_at, t.revoked_at, t.last_used_at, t.created_at
         from rock.api_token t
         join rock.app_user u on u.id = t.user_id and u.tenant_id = t.tenant_id
         left join rock.app_user cu on cu.id = t.created_by and cu.tenant_id = t.tenant_id
        where t.tenant_id = $1 and t.id = $2`,
      [ctx.tenantId, id],
    )).rows[0]);
    if (!row) throw new HttpError(404, 'トークンが見つかりません。');
    return c.json({
      id: row.id,
      name: row.name,
      user_id: row.user_id,
      user_name: row.user_name,
      created_by: row.created_by,
      created_by_name: row.created_by_name,
      scopes: row.scopes,
      expires_at: row.expires_at,
      revoked_at: row.revoked_at,
      last_used_at: row.last_used_at,
      created_at: row.created_at,
      expired: new Date(row.expires_at).getTime() <= Date.now(),
      active: !row.revoked_at && new Date(row.expires_at).getTime() > Date.now(),
    });
  });
  app.post('/tokens', async (c) => {
    const ctx = c.var.ctx; await requireAdmin(ctx, 'api_token.create');
    const gate = await evaluateMcpGate(db);
    if (!gate.allowed) {
      await throwDenied(db, ctx, { action: 'api_token.create', objectType: 'api_token', detail: { reason: gate.reason } }, new HttpError(403, gate.message ?? 'MCPは現在無効です。'));
    }
    const b = only(await readJson(c), ['name', 'userId', 'expiresInDays', 'scopes']);
    const name = text(b.name, 'トークン名', 80);
    const userId = b.userId === undefined ? ctx.userId : uuid(b.userId, '利用者');
    const days = b.expiresInDays === undefined ? 90 : b.expiresInDays;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(422, '有効日数は1〜365の整数で指定してください。');
    const allowedScopes = new Set(['mcp:read', 'api:read', 'api:write']);
    let scopes = ['mcp:read'];
    if (b.scopes !== undefined) {
      if (!Array.isArray(b.scopes) || b.scopes.length === 0 || b.scopes.some((s) => typeof s !== 'string' || !allowedScopes.has(s))) {
        throw new HttpError(422, 'scopes は mcp:read / api:read / api:write から1つ以上指定してください。', 'VALIDATION_ERROR');
      }
      scopes = [...new Set(b.scopes as string[])];
    }
    const raw = 'rock_pat_' + ctx.tenantId + '.' + randomBytes(32).toString('base64url');
    const hash = sha256Hex(raw); const prefix = raw.slice(-8);
    const row = await db.write(async (q) => {
      const target = (await q('select id, name from rock.app_user where id = $1 and tenant_id = $2 and active', [userId, ctx.tenantId])).rows[0];
      if (!target) throw new HttpError(422, '有効な利用者を指定してください。');
      const r = (await q('insert into rock.api_token (tenant_id, user_id, name, token_hash, token_prefix, scopes, expires_at, created_by) values ($1,$2,$3,$4,$5,$6::jsonb, now() + make_interval(days => $7::int), $8) returning id, name, user_id, token_prefix, scopes, expires_at, created_at', [ctx.tenantId, userId, name, hash, prefix, JSON.stringify(scopes), days, ctx.userId])).rows[0];
      await recordAudit(q, ctx, { action: 'api_token.create', objectType: 'api_token', objectId: r.id, detail: { name, userId, expiresInDays: days, scopes } });
      if (userId !== ctx.userId) {
        const issuer = ctx.name ? ctx.name : '管理者';
        const expiresStr = new Date(r.expires_at).toISOString().slice(0, 10);
        await createNotification(q, ctx.tenantId, {
          userId,
          kind: 'system',
          title: 'あなた名義のAPIトークンが発行されました',
          body: `${issuer}があなた名義でAPIトークン「${name}」（スコープ: ${scopes.join(', ')}、有効期限: ${expiresStr}）を発行しました。心当たりがない場合は、設定の「自分名義のAPIトークン」から直ちに失効してください。`,
          dedupeKey: 'api_token_issued:' + r.id,
        });
      }
      return { id: r.id, name: r.name, user_id: r.user_id, token_prefix: r.token_prefix, scopes: r.scopes, expires_at: r.expires_at, created_at: r.created_at, userId };
    });
    // The raw token is returned exactly once; only its SHA-256 hash is stored.
    return c.json({ id: row.id, name: row.name, user_id: userId, token_prefix: prefix, scopes, expires_at: row.expires_at, created_at: row.created_at, token: raw }, 201);
  });
  app.delete('/tokens/:id', async (c) => {
    const ctx = c.var.ctx; const id = c.req.param('id'); if (!UUID_RE.test(id)) throw new HttpError(404, 'トークンが見つかりません。'); await requireAdmin(ctx, 'api_token.revoke', id);
    const row = await db.write(async (q) => {
      const r = (await q('update rock.api_token set revoked_at = coalesce(revoked_at, now()) where id = $1 and tenant_id = $2 returning id, name, revoked_at', [id, ctx.tenantId])).rows[0];
      if (!r) throw new HttpError(404, 'トークンが見つかりません。');
      await recordAudit(q, ctx, { action: 'api_token.revoke', objectType: 'api_token', objectId: id, detail: { name: r.name } });
      return r;
    });
    return c.json({ revoked: true, id: row.id, revoked_at: row.revoked_at });
  });

  // ---- Read-only MCP over HTTP (JSON-RPC 2.0). Reachable without a session only with a valid bearer token.
  app.post('/mcp', async (c) => {
    const rpcErr = (status: number, jsonrpcId: unknown, code: number, message: string, errorCode: string, errorId = newErrorId(), opts: { cause?: unknown; alreadyLogged?: boolean } = {}) => {
      if (!opts.alreadyLogged) {
        logServerError(errorId, 'POST /api/mcp', opts.cause ?? message, { status, rpcCode: code, errorCode });
      }
      c.header(ERROR_ID_HEADER, errorId);
      return c.json({ jsonrpc: '2.0', id: jsonrpcId, error: { code, message, data: { code: errorCode, errorId } } }, status as any);
    };
    try {
      const auth = c.req.header('authorization') ?? '';
      const m = /^Bearer\s+(.+)$/i.exec(auth);
      const token = await resolveToken(db, m?.[1]);
      if (!token) {
        if (auth.trim().length > 0) recordUnknownAuthAttempt('mcp_bearer', c.req.method, c.req.path);
        return rpcErr(401, null, -32001, '有効なAPIトークンが必要です。', 'UNAUTHORIZED');
      }
      // ADR-0006 Issue #2: MCP is permitted only in an explicitly declared synthetic-only environment with ROCK_MCP_ENABLED=true, and never while the environment emergency stop is active.
      const gate = await evaluateMcpGate(db);
      if (!gate.allowed) {
        await recordDenied(db, token, 'mcp.request', 'api_token', token.tokenId, { reason: gate.reason });
        return rpcErr(403, null, -32003, gate.message ?? 'MCPは現在無効です。', 'MCP_DISABLED');
      }
      const raw = await c.req.text();
      if (Buffer.byteLength(raw, 'utf8') > MAX_BODY) return rpcErr(413, null, -32600, 'リクエストが大きすぎます。', 'PAYLOAD_TOO_LARGE');
      let req: any;
      try { req = JSON.parse(raw); } catch { return rpcErr(400, null, -32700, 'JSONを読み取れません。', 'PARSE_ERROR'); }
      if (!req || typeof req !== 'object' || Array.isArray(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
        return rpcErr(400, null, -32600, 'JSON-RPC 2.0のリクエストが正しくありません。', 'INVALID_REQUEST');
      }
      const id = Object.prototype.hasOwnProperty.call(req, 'id') ? req.id : null;
      const isNotification = !Object.prototype.hasOwnProperty.call(req, 'id');
      try {
        await runWithTenant(token.tenantId, () => db.write((q) => q('update rock.api_token set last_used_at = now() where id = $1 and tenant_id = $2', [token.tokenId, token.tenantId])));
      } catch (e) {
        logServerError(newErrorId(), 'mcp.last_used_update', e, { tokenId: token.tokenId });
      }
      const reply = (result: unknown) => isNotification ? c.body(null, 202) : c.json({ jsonrpc: '2.0', id, result });
      const rpcError = (code: number, message: string, errorCode: string) => isNotification ? c.body(null, 202) : rpcErr(200, id, code, message, errorCode);
      if (req.method === 'initialize') return reply({ protocolVersion: '2024-11-05', serverInfo: { name: 'rock-readonly', version: '0.1.0' }, capabilities: { tools: { listChanged: false } } });
      if (req.method === 'notifications/initialized' || req.method === 'notifications/cancelled') return c.body(null, 202);
      if (req.method === 'ping') return reply({});
      if (req.method === 'tools/list') return reply({ tools: TOOLS });
      if (req.method !== 'tools/call') return rpcError(-32601, '指定されたメソッドは利用できません。', 'METHOD_NOT_FOUND');
      const p = req.params;
      if (!p || typeof p !== 'object' || typeof p.name !== 'string') return rpcError(-32602, 'params.name を指定してください。', 'INVALID_PARAMS');
      const destination = buildMcpDestination(c, token);
      const safeToolName = KNOWN_TOOL_NAMES.has(p.name) ? p.name : 'unknown';
      const purpose = 'mcp.tool_call:' + safeToolName;
      let toolResult: { data: unknown; target: DisclosureTarget } | undefined;
      let isError = false; let textOut = ''; let responseErrorId: string | undefined;
      try {
        toolResult = await runWithTenant(token.tenantId, async () => {
          await ensureTenantPolicyLoaded(db, token.tenantId);
          return callTool(db, token, p.name, p.arguments);
        });
      } catch (e) {
        isError = true;
        if (e instanceof McpToolInputError) {
          responseErrorId = newErrorId();
          logServerError(responseErrorId, 'mcp.tool_call', e, { tool: safeToolName, tokenId: token.tokenId, code: e.code });
          textOut = JSON.stringify({ error: e.message, code: e.code, errorId: responseErrorId });
        } else if (e instanceof HttpError) {
          responseErrorId = e.errorId ?? newErrorId();
          const code = e.code || defaultErrorCode(e.status);
          if (!e.errorId) logServerError(responseErrorId, 'mcp.tool_call', e, { tool: safeToolName, tokenId: token.tokenId, code });
          textOut = JSON.stringify({ error: e.status >= 500 ? 'ツールの実行中に問題が起きました。' : e.message, code, errorId: responseErrorId });
        } else {
          responseErrorId = newErrorId();
          logServerError(responseErrorId, 'mcp.tool_call', e, { tool: safeToolName, tokenId: token.tokenId });
          textOut = JSON.stringify({ error: 'ツールの実行中に問題が起きました。', code: 'MCP_TOOL_ERROR', errorId: responseErrorId });
        }
      }
      if (!isError && toolResult) {
        // Fail closed: commit actor/target/purpose/destination BEFORE returning data (including notifications).
        try {
          await runWithTenant(token.tenantId, () => recordPreDisclosureAudit(db, token, {
            action: 'mcp.tool_call',
            objectType: 'api_token',
            objectId: token.tokenId,
            actor: { userId: token.userId, tokenId: token.tokenId },
            target: toolResult!.target,
            purpose,
            destination,
            extra: { phase: 'pre_return', tool: safeToolName, tokenId: token.tokenId, isError: false, isNotification },
            failureMessage: AUDIT_WRITE_FAILED_MESSAGES.mcp,
            logContext: 'mcp.pre_return_audit',
          }));
        } catch (e) {
          if (e instanceof HttpError) {
            return rpcErr(e.status, id, -32603, e.message, e.code ?? AUDIT_WRITE_FAILED_CODE, e.errorId, { alreadyLogged: true });
          }
          throw e;
        }
        if (isNotification) return c.body(null, 202);
        textOut = JSON.stringify(toolResult.data);
        return c.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: textOut }], isError: false } });
      }
      try {
        await runWithTenant(token.tenantId, () => db.write((q) => recordAudit(q, token, {
          action: 'mcp.tool_call',
          objectType: 'api_token',
          objectId: token.tokenId,
          outcome: 'failure',
          detail: {
            phase: 'tool_error',
            tool: safeToolName,
            tokenId: token.tokenId,
            isError: true,
            isNotification,
            ...(responseErrorId ? { errorId: responseErrorId } : {}),
            actor: { userId: token.userId, tokenId: token.tokenId },
            purpose,
            destination,
          },
        })));
      } catch (e) { logServerError(responseErrorId ?? newErrorId(), 'mcp.audit_write', e, { tokenId: token.tokenId }); }
      if (isNotification) return c.body(null, 202);
      if (responseErrorId) c.header(ERROR_ID_HEADER, responseErrorId);
      return c.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: textOut }], isError: true } });
    } catch (e) {
      const errorId = newErrorId();
      logServerError(errorId, 'mcp.request', e);
      return rpcErr(500, null, -32603, 'サーバーで問題が起きました。', 'INTERNAL_ERROR', errorId, { alreadyLogged: true });
    }
  });
}
