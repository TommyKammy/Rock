// ADR-0007 WP4: entry guards for the proposal apply API (D35/D41, D6, M4, D7/D10/D30).
// This module performs no business writes and reads no request body: every refusal is a fixed code only.
import type { Context } from 'hono';
import type { Db } from '@rock/db';
import { HttpError } from './access.ts';
import { recordDenied } from './audit.ts';
import { resolveDataPolicy } from './data-policy.ts';
import type { AppEnv } from './env.ts';
import { legacyMinutesAssistantEnabled, p03ApplyEnabled, p03ProposalsEnabled } from './features.ts';
import { publicUrl } from './request-auth.ts';
import { isUuid } from './validation.ts';

async function denyApply(db: Db, c: Context<AppEnv>, status: number, code: string, message: string): Promise<never> {
  const ctx = c.var.ctx;
  const rawId = c.req.param('id');
  const objectId = rawId && isUuid(rawId) ? rawId.toLowerCase() : '';
  await recordDenied(db, ctx, 'ai_proposal.apply', 'ai_proposal', objectId, { reason: code });
  const err = new HttpError(status, message, code);
  err.denialAudited = true;
  throw err;
}

/**
 * Throws a fixed-code HttpError unless the request may enter the apply pipeline.
 * Call order: environment flags (409, audited for authenticated attempts) -> legacy route OFF ->
 * interactive SSO human session (no API token/dev header) -> exact Origin -> valid synthetic-only declaration ->
 * tenant control enabled. It deliberately does not trust X-Rock-CSRF as a substitute for Origin.
 */
export async function enterProposalApply(db: Db, c: Context<AppEnv>): Promise<void> {
  const ctx = c.var.ctx;
  if (!p03ProposalsEnabled()) await denyApply(db, c, 409, 'PROPOSALS_ENV_DISABLED', '提案機能はこの環境では無効です。');
  if (!p03ApplyEnabled()) await denyApply(db, c, 409, 'APPLY_DISABLED', '提案の適用機能はこの環境では無効です。');
  if (legacyMinutesAssistantEnabled()) await denyApply(db, c, 409, 'LEGACY_ASSISTANT_ENABLED', '旧議事録アシスタントが有効な環境では、新しい提案の適用を利用できません。');
  const authorization = c.req.header('authorization');
  if (authorization && /^Bearer\s+/i.test(authorization)) await denyApply(db, c, 403, 'API_TOKEN_NOT_ALLOWED', '提案の適用はAPIトークンでは利用できません。対話型のSSOログインが必要です。');
  if (ctx.authMethod !== 'oidc' && ctx.authMethod !== 'saml') await denyApply(db, c, 403, 'SSO_SESSION_REQUIRED', '提案の適用は対話型のSSO人間セッション（OIDCまたはSAML）だけで利用できます。');
  const origin = c.req.header('origin');
  if (!origin) { await denyApply(db, c, 403, 'ORIGIN_REQUIRED', '提案を適用するにはOriginヘッダーが必要です。'); return; }
  const expected = new URL(publicUrl()).origin;
  let parsed: URL | null = null;
  try { parsed = new URL(origin); } catch { /* rejected below */ }
  if (!parsed || origin !== expected || parsed.origin !== expected) await denyApply(db, c, 403, 'ORIGIN_MISMATCH', 'リクエスト元を確認できませんでした。');
  if (resolveDataPolicy(process.env, new Date()).effectiveMode !== 'synthetic-only') await denyApply(db, c, 403, 'SYNTHETIC_ONLY_REQUIRED', '提案の適用は有効な合成データ専用宣言がある環境だけで利用できます。');
  const ctl = await db.read((q) => q('select enabled from rock.ai_proposal_control where tenant_id = $1', [ctx.tenantId]));
  if (ctl.rows[0]?.enabled !== true) await denyApply(db, c, 409, 'PROPOSALS_TENANT_DISABLED', '提案機能はこのテナントでは停止中です。');
}
