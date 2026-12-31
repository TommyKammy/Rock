// Phase D3: ADR-0006 real-data AI governance layer:
//   - Approved route ledger (admin-managed, ZDR attestation & expiry)
//   - Purpose allow-list policies (always drops management_note & local_only)
//   - Deterministic PII DLP scrubber + optional Microsoft Presidio client (fail-closed 503 if unreachable)
//   - Append-only usage/cost ledger with daily user & tenant token caps (429 AI_QUOTA_EXCEEDED)
//   - Caller-scoped saved conversations & Vercel AI SDK (ai, Apache-2.0) streaming response helper
// All existing ADR-0006 fail-closed gates (evaluateExternalAiGate + pre-send audit) remain strictly enforced.
import { createTextStreamResponse } from 'ai';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, type Ctx } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { safeRequest } from '../ai-safe-http.ts';
import { evaluateExternalAiGate, resolveDataPolicy } from '../data-policy.ts';
import { dealSummaryTrialEnabled } from '../features.ts';
import { readJson, requireId } from '../http.ts';
import { isProduction } from '../runtime-config.ts';
import { bool, oneOf, only, text } from '../validation.ts';

export const AI_PURPOSES = ['deal_summary', 'next_action_draft', 'email_draft', 'qa_assistant'] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];
const FORBIDDEN_FIELDS = new Set(['management_note', 'managementNote', 'local_only', 'localOnly', 'token', 'token_encrypted', 'apiKey', 'password', 'secret']);
const FREE_TEXT_FIELDS = new Set(['lost_reason', 'lostReason', 'activity_body', 'activityBody', 'body', 'notes']);
const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TS_LIKE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const CONV_NOT_FOUND = '会話が見つかりません。';

const EMAIL_PII_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const JP_PHONE_RE = /(?:\+81[-\s]?|0)(?:\d{1,4}[-\s]?\d{1,4}[-\s]?\d{3,4})/g;
const CARD_OR_MYNUM_RE = /\b(?:\d{4}[-\s]?){3}\d{1,4}\b|\b\d{12}\b/g;

export function scrubPiiDeterministic(input: string): { text: string; redactions: number } {
  let redactions = 0;
  const replaceCount = (s: string, re: RegExp, token: string) =>
    s.replace(re, () => {
      redactions += 1;
      return token;
    });
  let out = replaceCount(input, EMAIL_PII_RE, '[EMAIL_REDACTED]');
  out = replaceCount(out, CARD_OR_MYNUM_RE, '[ID_REDACTED]');
  out = replaceCount(out, JP_PHONE_RE, '[PHONE_REDACTED]');
  return { text: out, redactions };
}

export function applyPresidioFindings(
  inputText: string,
  findings: unknown,
): { text: string; redactions: number } {
  if (!Array.isArray(findings)) throw new Error('Presidio invalid payload');
  const rawSpans = findings.map((f) => {
    if (
      typeof f !== 'object' || f === null
      || typeof (f as any).start !== 'number' || !Number.isInteger((f as any).start)
      || typeof (f as any).end !== 'number' || !Number.isInteger((f as any).end)
      || (f as any).start < 0 || (f as any).end <= (f as any).start || (f as any).end > inputText.length
    ) {
      throw new Error('Presidio invalid finding span');
    }
    const entityType = String((f as any).entity_type ?? 'PII').replace(/[^A-Z0-9_]/gi, '').slice(0, 24) || 'PII';
    return { start: (f as any).start as number, end: (f as any).end as number, entityType };
  }).sort((a, b) => a.start - b.start || b.end - a.end);

  // Merge overlapping or contained intervals so replacements never shift original indices or leak suffixes.
  const merged: Array<{ start: number; end: number; entityType: string }> = [];
  for (const sp of rawSpans) {
    const prev = merged[merged.length - 1];
    if (prev && sp.start <= prev.end) {
      prev.end = Math.max(prev.end, sp.end);
      if (prev.entityType !== sp.entityType) prev.entityType = 'PII';
    } else {
      merged.push({ ...sp });
    }
  }

  let redacted = inputText;
  for (let i = merged.length - 1; i >= 0; i -= 1) {
    const sp = merged[i]!;
    redacted = redacted.slice(0, sp.start) + `[${sp.entityType}_REDACTED]` + redacted.slice(sp.end);
  }
  return { text: redacted, redactions: merged.length };
}

/**
 * Runs deterministic DLP scrubbing plus optional Microsoft Presidio Analyzer/Anonymizer.
 * Fail-closed: if requirePresidio is true and ROCK_PRESIDIO_URL is unset, OR if Presidio fails/returns non-2xx,
 * throws 503 DLP_UNAVAILABLE.
 */
export async function runDlpScrub(
  input: string,
  options: { requirePresidio?: boolean } = {},
): Promise<{ text: string; redactions: number; engine: 'deterministic' | 'presidio' }> {
  const det = scrubPiiDeterministic(input);
  const presidioUrl = process.env.ROCK_PRESIDIO_URL?.trim();
  if (!presidioUrl) {
    if (options.requirePresidio) {
      throw new HttpError(503, '実データ環境では DLP サービス（Presidio）の設定が必須です。送信を停止しました。', 'DLP_UNAVAILABLE');
    }
    return { ...det, engine: 'deterministic' };
  }

  try {
    const analyzeUrl = new URL('/analyze', presidioUrl).toString();
    const res = await safeRequest(analyzeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: det.text, language: 'ja' }),
      timeoutMs: 5000,
      maxBytes: 256 * 1024,
      policy: {
        allowExplicitLoopback: !isProduction(),
        rejectRedirects: true,
        allowedHosts: (process.env.ROCK_AI_ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Presidio HTTP ${res.status}`);
    }
    const findings = JSON.parse(res.body);
    const applied = applyPresidioFindings(det.text, findings);
    return { text: applied.text, redactions: det.redactions + applied.redactions, engine: 'presidio' };
  } catch {
    throw new HttpError(503, 'DLP サービス（Presidio）に接続できないため送信を停止しました。', 'DLP_UNAVAILABLE');
  }
}

function sanitizeNestedValue(value: unknown): unknown {
  if (typeof value === 'string') {
    if (!value || UUID_LIKE_RE.test(value) || ISO_TS_LIKE_RE.test(value)) return value;
    return scrubPiiDeterministic(value).text;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeNestedValue(item));
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_FIELDS.has(k)) continue;
      out[k] = sanitizeNestedValue(v);
    }
    return out;
  }
  return value;
}

const DTO_FIELD_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['account', 'account_name'],
  ['owner', 'owner_name'],
  ['assignee', 'assignee_name'],
  ['deal', 'deal_name'],
  ['stalled', 'is_stalled'],
  ['overdue', 'is_overdue'],
  ['next_step_overdue', 'is_next_step_overdue'],
  ['nextStepOverdue', 'is_next_step_overdue'],
];

/**
 * Expands a purpose policy's allowed_fields list to cover snake_case/camelCase and Rock DTO aliases,
 * while strictly dropping forbidden keys and (unless allowFreeText=true) free-text fields.
 */
export function expandAllowedFieldsForProjection(
  allowedFields: readonly string[],
  allowFreeText: boolean,
): string[] {
  const expanded = new Set<string>();
  const addKey = (k: string) => {
    if (!k || FORBIDDEN_FIELDS.has(k)) return;
    if (!allowFreeText && FREE_TEXT_FIELDS.has(k)) return;
    expanded.add(k);
  };
  for (const raw of allowedFields) {
    const key = String(raw).trim();
    if (!key || FORBIDDEN_FIELDS.has(key)) continue;
    if (!allowFreeText && FREE_TEXT_FIELDS.has(key)) continue;
    addKey(key);
    addKey(key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase()));
    addKey(key.replace(/([A-Z])/g, '_$1').toLowerCase());
  }
  if (allowFreeText) {
    if (expanded.has('activity_body') || expanded.has('activityBody')) {
      addKey('body');
      addKey('notes');
    }
    if (expanded.has('lost_reason') || expanded.has('lostReason')) {
      addKey('lostReason');
      addKey('lost_reason');
    }
  }
  // Apply DTO alias pairs until fixed point so e.g. account_name -> account also works with camelCase.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [a, b] of DTO_FIELD_ALIASES) {
      if (expanded.has(a) && !expanded.has(b)) {
        expanded.add(b);
        changed = true;
      } else if (expanded.has(b) && !expanded.has(a)) {
        expanded.add(a);
        changed = true;
      }
    }
    for (const k of [...expanded]) {
      const camel = k.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
      const snake = k.replace(/([A-Z])/g, '_$1').toLowerCase();
      if (!expanded.has(camel)) {
        expanded.add(camel);
        changed = true;
      }
      if (!expanded.has(snake)) {
        expanded.add(snake);
        changed = true;
      }
    }
  }
  for (const k of [...expanded]) {
    if (FORBIDDEN_FIELDS.has(k) || (!allowFreeText && FREE_TEXT_FIELDS.has(k))) {
      expanded.delete(k);
    }
  }
  return [...expanded];
}

/** Projects a structured record onto a Purpose allow-list, recursively stripping forbidden/local-only keys & masking PII. */
export function projectForAiPurpose(
  payload: Record<string, unknown>,
  allowedFields: readonly string[],
): Record<string, unknown> {
  const allow = new Set(allowedFields);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (FORBIDDEN_FIELDS.has(k) || !allow.has(k)) continue;
    out[k] = sanitizeNestedValue(v);
  }
  return out;
}

function estimateTokens(input: string): number {
  return Math.max(1, Math.ceil(input.length / 4));
}

function routeDto(r: Record<string, any>) {
  return {
    id: r.id,
    routeKey: r.route_key,
    provider: r.provider,
    endpointOrigin: r.endpoint_origin,
    zdrAttested: Boolean(r.zdr_attested),
    approvedBy: r.approved_by,
    expiresAt: r.expires_at,
    enabled: Boolean(r.enabled),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function policyDto(r: Record<string, any>) {
  return {
    id: r.id,
    purpose: r.purpose,
    allowedFields: Array.isArray(r.allowed_fields) ? r.allowed_fields.map(String) : [],
    allowFreeText: Boolean(r.allow_free_text),
    maxTokensPerReq: Number(r.max_tokens_per_req),
    dailyUserTokenCap: Number(r.daily_user_token_cap),
    dailyTenantTokenCap: Number(r.daily_tenant_token_cap),
    enabled: Boolean(r.enabled),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function conversationDto(r: Record<string, any>) {
  return {
    id: r.id,
    userId: r.user_id,
    purpose: r.purpose,
    routeKey: r.route_key,
    title: String(r.title ?? ''),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function messageDto(r: Record<string, any>) {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    role: r.role,
    contentRedacted: String(r.content_redacted ?? ''),
    tokenCount: Number(r.token_count ?? 0),
    createdAt: r.created_at,
  };
}

function requireAdmin(ctx: Ctx, db: Db, action: string, objectType: string): Promise<void> | undefined {
  if (!ctx.isAdmin) {
    return throwDenied(db, ctx, { action, objectType, detail: { reason: 'NO_GRANT' } }, new HttpError(403, 'この操作は管理者権限が必要です。', 'NO_GRANT'));
  }
  return undefined;
}

async function checkQuotaInTx(q: Q, ctx: Ctx, purpose: AiPurpose, estimatedTokens: number): Promise<{ maxTokensPerReq: number; allowedFields: string[]; allowFreeText: boolean }> {
  const policy = (await q(
    'select enabled, allowed_fields, allow_free_text, max_tokens_per_req, daily_user_token_cap, daily_tenant_token_cap from rock.ai_purpose_policy where tenant_id = $1 and purpose = $2',
    [ctx.tenantId, purpose],
  )).rows[0];
  if (!policy || !policy.enabled) {
    throw new HttpError(403, `この用途（${purpose}）の AI ポリシーが有効ではありません。`, 'AI_PURPOSE_DISABLED');
  }
  if (estimatedTokens > Number(policy.max_tokens_per_req)) {
    throw new HttpError(429, '1リクエストあたりのトークン上限を超えています。', 'AI_QUOTA_EXCEEDED');
  }
  const usage = (await q(
    `select
       coalesce(sum(prompt_tokens + completion_tokens) filter (where user_id = $2), 0)::bigint as user_tokens,
       coalesce(sum(prompt_tokens + completion_tokens), 0)::bigint as tenant_tokens
     from rock.ai_usage_ledger
     where tenant_id = $1 and created_at >= date_trunc('day', now())`,
    [ctx.tenantId, ctx.userId],
  )).rows[0];
  if (Number(usage?.user_tokens ?? 0) + estimatedTokens > Number(policy.daily_user_token_cap)) {
    throw new HttpError(429, '本日の利用者別トークン上限を超えています。', 'AI_QUOTA_EXCEEDED');
  }
  if (Number(usage?.tenant_tokens ?? 0) + estimatedTokens > Number(policy.daily_tenant_token_cap)) {
    throw new HttpError(429, '本日のテナント別トークン上限を超えています。', 'AI_QUOTA_EXCEEDED');
  }
  return {
    maxTokensPerReq: Number(policy.max_tokens_per_req),
    allowedFields: Array.isArray(policy.allowed_fields) ? policy.allowed_fields.map(String) : [],
    allowFreeText: Boolean(policy.allow_free_text),
  };
}

async function checkQuota(db: Db, ctx: Ctx, purpose: AiPurpose, estimatedTokens: number): Promise<{ maxTokensPerReq: number; allowedFields: string[]; allowFreeText: boolean }> {
  return db.read((q) => checkQuotaInTx(q, ctx, purpose, estimatedTokens));
}

function mountAiGovernanceAdminRoutes(app: Hono<AppEnv>, db: Db): void {
  // Admin-only approved route ledger.
  app.get('/ai/governance/routes', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(ctx, db, 'ai_route.list', 'ai_approved_route');
    const items = await db.read(async (q) => (await q(
      'select id, route_key, provider, endpoint_origin, zdr_attested, approved_by, expires_at, enabled, created_at, updated_at from rock.ai_approved_route where tenant_id = $1 order by route_key asc',
      [ctx.tenantId],
    )).rows.map((r) => routeDto(r)));
    return c.json({ items });
  });

  app.post('/ai/governance/routes', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(ctx, db, 'ai_route.upsert', 'ai_approved_route');
    const b = only(await readJson(c), ['routeKey', 'provider', 'endpointOrigin', 'zdrAttested', 'expiresAt', 'enabled']);
    const routeKey = text(b.routeKey, 'ルートキー', 64, true);
    const provider = text(b.provider, 'プロバイダー', 64, true);
    const endpointOrigin = text(b.endpointOrigin, '接続先オリジン', 256, true);
    let parsedOrigin: URL;
    try { parsedOrigin = new URL(endpointOrigin); } catch { throw new HttpError(422, '接続先オリジンの URL 形式が正しくありません。', 'VALIDATION_ERROR'); }
    if (isProduction() && parsedOrigin.protocol !== 'https:') {
      throw new HttpError(422, '本番環境では HTTPS オリジンのみ承認できます。', 'VALIDATION_ERROR');
    }
    const zdrAttested = b.zdrAttested === undefined ? false : bool(b.zdrAttested, 'ZDR確認');
    const enabled = b.enabled === undefined ? false : bool(b.enabled, '有効');
    if (enabled && !zdrAttested) {
      throw new HttpError(422, 'ルートを有効化するには ZDR 確認（zdrAttested=true）が必要です。', 'VALIDATION_ERROR');
    }
    const expiresAtRaw = text(b.expiresAt, '有効期限', 64, true);
    if (Number.isNaN(Date.parse(expiresAtRaw))) throw new HttpError(422, '有効期限の日時形式が正しくありません。', 'VALIDATION_ERROR');

    const saved = await db.write(async (q) => {
      const row = (await q(
        `insert into rock.ai_approved_route (tenant_id, route_key, provider, endpoint_origin, zdr_attested, approved_by, expires_at, enabled)
         values ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8)
         on conflict (tenant_id, route_key) do update
           set provider = excluded.provider, endpoint_origin = excluded.endpoint_origin, zdr_attested = excluded.zdr_attested,
               approved_by = excluded.approved_by, expires_at = excluded.expires_at, enabled = excluded.enabled, updated_at = now()
         returning id, route_key, provider, endpoint_origin, zdr_attested, approved_by, expires_at, enabled, created_at, updated_at`,
        [ctx.tenantId, routeKey, provider, parsedOrigin.origin, zdrAttested, ctx.userId, expiresAtRaw, enabled],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'ai_route.upsert', objectType: 'ai_approved_route', objectId: row.id, detail: { routeKey, provider, enabled, zdrAttested } });
      return routeDto(row);
    });
    return c.json(saved, 201);
  });

  // Admin-only purpose policies.
  app.get('/ai/governance/policies', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(ctx, db, 'ai_policy.list', 'ai_purpose_policy');
    const items = await db.read(async (q) => (await q(
      'select id, purpose, allowed_fields, allow_free_text, max_tokens_per_req, daily_user_token_cap, daily_tenant_token_cap, enabled, created_at, updated_at from rock.ai_purpose_policy where tenant_id = $1 order by purpose asc',
      [ctx.tenantId],
    )).rows.map((r) => policyDto(r)));
    return c.json({ items });
  });

  app.post('/ai/governance/policies', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(ctx, db, 'ai_policy.upsert', 'ai_purpose_policy');
    const b = only(await readJson(c), ['purpose', 'allowedFields', 'allowFreeText', 'maxTokensPerReq', 'dailyUserTokenCap', 'dailyTenantTokenCap', 'enabled']);
    const purpose = oneOf(b.purpose, AI_PURPOSES, '用途');
    if (!Array.isArray(b.allowedFields)) throw new HttpError(422, 'allowedFields は配列で指定してください。', 'VALIDATION_ERROR');
    const allowedFields = b.allowedFields.map((f) => text(f, '許可項目', 64, true)).filter((f) => !FORBIDDEN_FIELDS.has(f));
    const allowFreeText = b.allowFreeText === undefined ? false : bool(b.allowFreeText, '自由記述許可');
    const parseCap = (raw: unknown, fallback: number, min: number, max: number, label: string): number => {
      if (raw === undefined) return fallback;
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < min || raw > max) {
        throw new HttpError(422, `${label} は ${min}〜${max} の整数で指定してください。`, 'VALIDATION_ERROR');
      }
      return raw;
    };
    const maxTokensPerReq = parseCap(b.maxTokensPerReq, 2000, 1, 32000, 'maxTokensPerReq');
    const dailyUserTokenCap = parseCap(b.dailyUserTokenCap, 20000, 0, 10_000_000, 'dailyUserTokenCap');
    const dailyTenantTokenCap = parseCap(b.dailyTenantTokenCap, 200000, 0, 100_000_000, 'dailyTenantTokenCap');
    const enabled = b.enabled === undefined ? false : bool(b.enabled, '有効');

    const saved = await db.write(async (q) => {
      const row = (await q(
        `insert into rock.ai_purpose_policy (tenant_id, purpose, allowed_fields, allow_free_text, max_tokens_per_req, daily_user_token_cap, daily_tenant_token_cap, enabled)
         values ($1, $2, $3::text[], $4, $5, $6, $7, $8)
         on conflict (tenant_id, purpose) do update
           set allowed_fields = excluded.allowed_fields, allow_free_text = excluded.allow_free_text,
               max_tokens_per_req = excluded.max_tokens_per_req, daily_user_token_cap = excluded.daily_user_token_cap,
               daily_tenant_token_cap = excluded.daily_tenant_token_cap, enabled = excluded.enabled, updated_at = now()
         returning id, purpose, allowed_fields, allow_free_text, max_tokens_per_req, daily_user_token_cap, daily_tenant_token_cap, enabled, created_at, updated_at`,
        [ctx.tenantId, purpose, allowedFields, allowFreeText, maxTokensPerReq, dailyUserTokenCap, dailyTenantTokenCap, enabled],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'ai_policy.upsert', objectType: 'ai_purpose_policy', objectId: row.id, detail: { purpose, enabled, fieldCount: allowedFields.length } });
      return policyDto(row);
    });
    return c.json(saved, 201);
  });

  // Admin-only usage ledger summary & DLP/data-policy status.
  app.get('/ai/governance/usage', async (c) => {
    const ctx = c.var.ctx;
    await requireAdmin(ctx, db, 'ai_usage.list', 'ai_usage_ledger');
    const envPolicy = resolveDataPolicy();
    const presidioConfigured = Boolean(process.env.ROCK_PRESIDIO_URL?.trim());
    const data = await db.read(async (q) => {
      const summaryRow = (await q(
        `select
           coalesce(sum(prompt_tokens), 0)::bigint as prompt_tokens,
           coalesce(sum(completion_tokens), 0)::bigint as completion_tokens,
           coalesce(sum(estimated_cost_micro_usd), 0)::bigint as estimated_cost_micro_usd,
           count(*)::int as request_count
         from rock.ai_usage_ledger
         where tenant_id = $1 and created_at >= date_trunc('day', now())`,
        [ctx.tenantId],
      )).rows[0];
      const byPurposeRows = (await q(
        `select
           purpose,
           coalesce(sum(prompt_tokens + completion_tokens), 0)::bigint as total_tokens,
           coalesce(sum(estimated_cost_micro_usd), 0)::bigint as estimated_cost_micro_usd,
           count(*)::int as request_count
         from rock.ai_usage_ledger
         where tenant_id = $1 and created_at >= date_trunc('day', now())
         group by purpose
         order by purpose asc`,
        [ctx.tenantId],
      )).rows;
      const ledgerRows = (await q(
        `select l.id, u.name as user_name, l.purpose, l.route_key, l.model,
                l.prompt_tokens, l.completion_tokens, l.estimated_cost_micro_usd, l.created_at
           from rock.ai_usage_ledger l
           left join rock.app_user u on u.id = l.user_id and u.tenant_id = l.tenant_id
          where l.tenant_id = $1
          order by l.created_at desc, l.id desc
          limit 100`,
        [ctx.tenantId],
      )).rows;
      const promptTokens = Number(summaryRow?.prompt_tokens ?? 0);
      const completionTokens = Number(summaryRow?.completion_tokens ?? 0);
      return {
        effectiveMode: envPolicy.effectiveMode,
        presidioConfigured,
        today: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          estimatedCostMicroUsd: Number(summaryRow?.estimated_cost_micro_usd ?? 0),
          requestCount: Number(summaryRow?.request_count ?? 0),
        },
        byPurpose: byPurposeRows.map((r) => ({
          purpose: String(r.purpose),
          totalTokens: Number(r.total_tokens ?? 0),
          estimatedCostMicroUsd: Number(r.estimated_cost_micro_usd ?? 0),
          requestCount: Number(r.request_count ?? 0),
        })),
        items: ledgerRows.map((r) => ({
          id: String(r.id),
          userName: r.user_name ? String(r.user_name) : null,
          purpose: String(r.purpose),
          routeKey: String(r.route_key),
          model: String(r.model),
          promptTokens: Number(r.prompt_tokens ?? 0),
          completionTokens: Number(r.completion_tokens ?? 0),
          estimatedCostMicroUsd: Number(r.estimated_cost_micro_usd ?? 0),
          createdAt: r.created_at,
        })),
      };
    });
    return c.json(data);
  });
}

export type QaAssistantFieldPolicy = {
  policyActive: boolean;
  allowedFields: string[];
  allowFreeText: boolean;
  allowLostReason: boolean;
  allowActivityBody: boolean;
  requirePresidio: boolean;
};

/**
 * Resolves the active qa_assistant purpose policy for field projection and free-text gating.
 * Always excludes management_note & local_only. Lost reason and activity bodies are excluded by default
 * and enabled only when an enabled qa_assistant policy explicitly allows both the field and allow_free_text.
 */
export async function getQaAssistantFieldPolicy(db: Db, tenantId: string): Promise<QaAssistantFieldPolicy> {
  const envPolicy = resolveDataPolicy();
  const requirePresidio = envPolicy.effectiveMode === 'real';
  const row = await db.read(async (q) => (await q(
    "select enabled, allowed_fields, allow_free_text from rock.ai_purpose_policy where tenant_id = $1 and purpose = 'qa_assistant'",
    [tenantId],
  )).rows[0]);
  if (!row) {
    return {
      policyActive: false,
      allowedFields: [],
      allowFreeText: false,
      allowLostReason: false,
      allowActivityBody: false,
      requirePresidio,
    };
  }
  if (!row.enabled) {
    return {
      policyActive: true,
      allowedFields: [],
      allowFreeText: false,
      allowLostReason: false,
      allowActivityBody: false,
      requirePresidio,
    };
  }
  const allowedFields: string[] = (Array.isArray(row.allowed_fields) ? row.allowed_fields.map(String) : [])
    .filter((f: string) => !FORBIDDEN_FIELDS.has(f));
  const allowFreeText = Boolean(row.allow_free_text);
  const fields = new Set(allowedFields);
  return {
    policyActive: true,
    allowedFields,
    allowFreeText,
    allowLostReason: allowFreeText && fields.has('lost_reason'),
    allowActivityBody: allowFreeText && fields.has('activity_body'),
    requirePresidio,
  };
}

export type GovernedPreflightResult = {
  routeKey: string;
  endpointOrigin: string;
  requirePresidio: boolean;
  policyEnforced: boolean;
  allowedFields: string[] | null;
  allowFreeText: boolean;
};

/**
 * Enforces ADR-0006 runtime gate, approved route endpoint_origin match, purpose policy & quota,
 * and DLP readiness immediately before any outbound AI model request.
 */
export async function enforceGovernedAiPreflight(
  db: Db,
  ctx: Ctx,
  input: { purpose: AiPurpose; targetUrl: string; estimatedTokens: number; requireApprovedRoute?: boolean },
): Promise<GovernedPreflightResult> {
  const gate = await evaluateExternalAiGate(db);
  if (!gate.allowed) {
    throw new HttpError(403, gate.message ?? '外部 AI 送信は無効です。', gate.reason ?? 'EXTERNAL_AI_DISABLED');
  }
  const isRealMode = gate.policy.effectiveMode === 'real';
  let actualOrigin: string;
  try {
    actualOrigin = new URL(input.targetUrl).origin;
  } catch {
    throw new HttpError(403, 'AI 接続先 URL を検証できませんでした。', 'AI_ROUTE_NOT_APPROVED');
  }

  const routeInfo = await db.read(async (q) => {
    const countRow = (await q('select count(*)::int as n from rock.ai_approved_route where tenant_id = $1', [ctx.tenantId])).rows[0];
    const matching = (await q(
      `select route_key, endpoint_origin from rock.ai_approved_route
        where tenant_id = $1 and enabled = true and zdr_attested = true
          and expires_at > now() and endpoint_origin = $2
        order by route_key asc limit 1`,
      [ctx.tenantId, actualOrigin],
    )).rows[0];
    return { totalRoutes: Number(countRow?.n ?? 0), matching };
  });

  const mustMatchRoute = isRealMode || Boolean(input.requireApprovedRoute) || routeInfo.totalRoutes > 0;
  if (mustMatchRoute && !routeInfo.matching) {
    await db.write((q) => recordAudit(q, ctx, {
      action: 'ai_route.denied',
      objectType: 'ai_approved_route',
      outcome: 'denied',
      detail: { reason: 'AI_ROUTE_NOT_APPROVED', purpose: input.purpose, origin: actualOrigin },
    })).catch(() => {});
    throw new HttpError(403, '承認済みの有効な AI ルート（endpoint_origin 一致）ではありません。', 'AI_ROUTE_NOT_APPROVED');
  }

  const policyRow = await db.read(async (q) => (await q(
    'select enabled, max_tokens_per_req, daily_user_token_cap, daily_tenant_token_cap from rock.ai_purpose_policy where tenant_id = $1 and purpose = $2',
    [ctx.tenantId, input.purpose],
  )).rows[0]);
  let policyEnforced = false;
  let allowedFields: string[] | null = null;
  let allowFreeText = false;
  if (policyRow || isRealMode) {
    const quotaPolicy = await checkQuota(db, ctx, input.purpose, input.estimatedTokens);
    policyEnforced = true;
    allowedFields = quotaPolicy.allowedFields.filter((f) => !FORBIDDEN_FIELDS.has(f));
    allowFreeText = quotaPolicy.allowFreeText;
  }

  if (isRealMode && !process.env.ROCK_PRESIDIO_URL?.trim()) {
    throw new HttpError(503, '実データ環境では DLP サービス（Presidio）の設定が必須です。送信を停止しました。', 'DLP_UNAVAILABLE');
  }

  return {
    routeKey: routeInfo.matching ? String(routeInfo.matching.route_key) : 'default-synthetic',
    endpointOrigin: actualOrigin,
    requirePresidio: isRealMode,
    policyEnforced,
    allowedFields,
    allowFreeText,
  };
}

/**
 * Persists actual usage to the append-only ledger under a per-tenant advisory lock.
 * Pre-send budget enforcement belongs in enforceGovernedAiPreflight; completed calls are
 * ALWAYS recorded (even when actual usage exceeded the remaining budget) so subsequent calls are blocked.
 */
export async function recordGovernedAiUsage(
  db: Db,
  ctx: Ctx,
  input: { purpose: AiPurpose; routeKey: string; model: string; promptTokens: number; completionTokens: number },
): Promise<void> {
  const promptTokens = Math.max(0, Math.floor(input.promptTokens));
  const completionTokens = Math.max(0, Math.floor(input.completionTokens));
  const estCost = (promptTokens + completionTokens) * 2;
  await db.write(async (q) => {
    await q("select pg_advisory_xact_lock(hashtext('rock_ai_quota:' || $1))", [ctx.tenantId]);
    await q(
      `insert into rock.ai_usage_ledger (tenant_id, user_id, purpose, route_key, model, prompt_tokens, completion_tokens, estimated_cost_micro_usd)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [ctx.tenantId, ctx.userId, input.purpose, input.routeKey, input.model.slice(0, 128), promptTokens, completionTokens, estCost],
    );
  });
}

async function assertApprovedRoute(db: Db, tenantId: string, routeKey: string): Promise<void> {
  const route = await db.read(async (q) => (await q(
    'select id, endpoint_origin, zdr_attested, enabled, expires_at from rock.ai_approved_route where tenant_id = $1 and route_key = $2',
    [tenantId, routeKey],
  )).rows[0]);
  if (!route || !route.enabled || !route.zdr_attested || Date.parse(String(route.expires_at)) <= Date.now()) {
    throw new HttpError(403, '承認済みの有効な AI ルートではありません。', 'AI_ROUTE_NOT_APPROVED');
  }
}

export function mountAiGovernance(app: Hono<AppEnv>, db: Db): void {
  mountAiGovernanceAdminRoutes(app, db);

  // Preflight check combining ADR-0006 runtime gate, approved route, purpose allow-list, quota, and DLP.
  app.post('/ai/governance/preflight', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['purpose', 'routeKey', 'payload', 'freeText']);
    const purpose = oneOf(b.purpose, AI_PURPOSES, '用途');
    const routeKey = text(b.routeKey, 'ルートキー', 64, true);

    const gate = await evaluateExternalAiGate(db);
    if (!gate.allowed) {
      throw new HttpError(403, gate.message ?? '外部 AI 送信は無効です。', gate.reason ?? 'EXTERNAL_AI_DISABLED');
    }
    await assertApprovedRoute(db, ctx.tenantId, routeKey);
    const rawFree = typeof b.freeText === 'string' ? b.freeText : '';
    const rawPayload = (typeof b.payload === 'object' && b.payload !== null && !Array.isArray(b.payload))
      ? (b.payload as Record<string, unknown>)
      : {};
    const est = estimateTokens(JSON.stringify(rawPayload) + rawFree);
    const policy = await checkQuota(db, ctx, purpose, est);
    const projected = projectForAiPurpose(rawPayload, policy.allowedFields);
    let dlp: { text: string; redactions: number; engine: 'deterministic' | 'presidio' } = { text: '', redactions: 0, engine: 'deterministic' };
    if (policy.allowFreeText && rawFree) {
      // Fail-closed pre-disclosure audit before invoking external DLP (Presidio).
      try {
        await db.write((q) => recordAudit(q, ctx, {
          action: 'ai_governance.preflight_dlp',
          objectType: 'ai_purpose_policy',
          detail: { purpose, routeKey, estimatedTokens: est, hasPresidio: Boolean(process.env.ROCK_PRESIDIO_URL?.trim()) },
        }));
      } catch {
        throw new HttpError(503, '事前監査ログを記録できないため送信を停止しました。', 'AUDIT_WRITE_FAILED');
      }
      dlp = await runDlpScrub(rawFree, { requirePresidio: gate.policy.effectiveMode === 'real' });
    }

    return c.json({
      allowed: true,
      purpose,
      routeKey,
      estimatedTokens: est,
      projectedPayload: projected,
      sanitizedFreeText: dlp.text,
      dlpRedactions: dlp.redactions,
      dlpEngine: dlp.engine,
    });
  });

  // Caller-scoped saved conversations + append-only usage recording + Vercel AI SDK streaming response.
  app.get('/ai/conversations', async (c) => {
    const ctx = c.var.ctx;
    const items = await db.read(async (q) => (await q(
      'select id, user_id, purpose, route_key, title, created_at, updated_at from rock.ai_conversation where tenant_id = $1 and user_id = $2 order by updated_at desc, id desc limit 50',
      [ctx.tenantId, ctx.userId],
    )).rows.map((r) => conversationDto(r)));
    return c.json({ items });
  });

  app.post('/ai/conversations', async (c) => {
    const ctx = c.var.ctx;
    const b = only(await readJson(c), ['purpose', 'routeKey', 'title']);
    const purpose = oneOf(b.purpose ?? 'qa_assistant', AI_PURPOSES, '用途');
    if (dealSummaryTrialEnabled() && purpose === 'deal_summary') {
      throw new HttpError(403, '要約試行中は既存の会話 API で deal_summary を利用できません。', 'TRIAL_ROUTE_SEPARATED');
    }
    const routeKey = text(b.routeKey, 'ルートキー', 64, true);
    const title = text(b.title ?? '', '会話タイトル', 120, false);

    const saved = await db.write(async (q) => {
      const row = (await q(
        `insert into rock.ai_conversation (tenant_id, user_id, purpose, route_key, title)
         values ($1, $2, $3, $4, $5)
         returning id, user_id, purpose, route_key, title, created_at, updated_at`,
        [ctx.tenantId, ctx.userId, purpose, routeKey, title],
      )).rows[0];
      return conversationDto(row);
    });
    return c.json(saved, 201);
  });

  app.get('/ai/conversations/:id/messages', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), CONV_NOT_FOUND);
    const items = await db.read(async (q) => {
      const own = await q('select 1 from rock.ai_conversation where id = $1 and tenant_id = $2 and user_id = $3', [id, ctx.tenantId, ctx.userId]);
      if (!own.rowCount) throw new HttpError(404, CONV_NOT_FOUND);
      return (await q(
        `select id, conversation_id, role, content_redacted, token_count, created_at
           from (
             select id, conversation_id, role, content_redacted, token_count, created_at,
                    case role when 'user' then 0 when 'system' then 1 else 2 end as role_ord
               from rock.ai_message
              where tenant_id = $1 and conversation_id = $2
              order by created_at desc, role_ord desc, id desc
              limit 200
           ) latest
          order by created_at asc, role_ord asc, id asc`,
        [ctx.tenantId, id],
      )).rows.map((r) => messageDto(r));
    });
    return c.json({ items });
  });

  app.post('/ai/conversations/:id/stream', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), CONV_NOT_FOUND);
    const b = only(await readJson(c), ['prompt']);
    const prompt = text(b.prompt, 'プロンプト', 4000, true);

    const gate = await evaluateExternalAiGate(db);
    if (!gate.allowed) {
      throw new HttpError(403, gate.message ?? '外部 AI 送信は無効です。', gate.reason ?? 'EXTERNAL_AI_DISABLED');
    }
    const conv = await db.read(async (q) => (await q(
      'select id, purpose, route_key from rock.ai_conversation where id = $1 and tenant_id = $2 and user_id = $3',
      [id, ctx.tenantId, ctx.userId],
    )).rows[0]);
    if (!conv) throw new HttpError(404, CONV_NOT_FOUND);

    const purpose = conv.purpose as AiPurpose;
    if (dealSummaryTrialEnabled() && purpose === 'deal_summary') {
      throw new HttpError(403, '要約試行中は既存の会話 API で deal_summary を利用できません。', 'TRIAL_ROUTE_SEPARATED');
    }
    const routeKey = String(conv.route_key);
    await assertApprovedRoute(db, ctx.tenantId, routeKey);
    const estPromptTokens = estimateTokens(prompt);
    const estCompletionTokens = estimateTokens(`[governed:${purpose}] ${prompt}`);
    const estTotalTokens = estPromptTokens + estCompletionTokens;
    const policy = await checkQuota(db, ctx, purpose, estTotalTokens);
    if (!policy.allowFreeText) {
      throw new HttpError(403, `この用途（${purpose}）では自由記述の送信が許可されていません。`, 'AI_FREE_TEXT_NOT_ALLOWED');
    }

    // Fail-closed pre-disclosure audit in its own transaction before ANY external DLP/AI call or stream output.
    try {
      await db.write((q) => recordAudit(q, ctx, {
        action: 'ai_conversation.stream',
        objectType: 'ai_conversation',
        objectId: id,
        detail: { purpose, routeKey, estimatedTokens: estTotalTokens },
      }));
    } catch {
      throw new HttpError(503, '事前監査ログを記録できないため送信を停止しました。', 'AUDIT_WRITE_FAILED');
    }

    const dlp = await runDlpScrub(prompt, { requirePresidio: gate.policy.effectiveMode === 'real' });
    const promptTokens = estimateTokens(dlp.text);

    const replyText = `[governed:${purpose}] ${dlp.text}`;
    const completionTokens = estimateTokens(replyText);
    await db.write(async (q) => {
      // Serialize daily quota admission and ledger insert per tenant to prevent concurrent cap overshoot.
      await q("select pg_advisory_xact_lock(hashtext('rock_ai_quota:' || $1))", [ctx.tenantId]);
      await checkQuotaInTx(q, ctx, purpose, promptTokens + completionTokens);
      await q(
        `insert into rock.ai_message (tenant_id, conversation_id, role, content_redacted, token_count)
         values ($1, $2, 'user', $3, $4), ($1, $2, 'assistant', $5, $6)`,
        [ctx.tenantId, id, dlp.text, promptTokens, replyText, completionTokens],
      );
      await q(
        `insert into rock.ai_usage_ledger (tenant_id, user_id, purpose, route_key, model, prompt_tokens, completion_tokens, estimated_cost_micro_usd)
         values ($1, $2, $3, $4, 'governed-preview', $5, $6, $7)`,
        [ctx.tenantId, ctx.userId, purpose, routeKey, promptTokens, completionTokens, (promptTokens + completionTokens) * 2],
      );
      await q('update rock.ai_conversation set updated_at = now() where id = $1 and tenant_id = $2', [id, ctx.tenantId]);
    });

    const stream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue(replyText);
        controller.close();
      },
    });
    const res = createTextStreamResponse({ stream });
    res.headers.set('X-Rock-Ai-Mode', 'governed-preview');
    return res;
  });
}
