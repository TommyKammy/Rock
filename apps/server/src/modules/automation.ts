// Phase C3: No-code rule automation evaluated safely via @marcbachmann/cel-js (MIT) — zero eval/Function.
// Enforces trigger/action allowlists (zero privilege escalation), CEL length/depth/AST limits,
// recursion depth <= 2, event deduplication via UNIQUE(tenant_id, rule_id, event_id), and max 20 rules per event.
import { Environment } from '@marcbachmann/cel-js';
import type { Hono } from 'hono';
import type { Db, Q } from '@rock/db';
import type { AppEnv } from '../env.ts';
import { HttpError, dealReadablePredicate, dealWritablePredicate, type Ctx } from '../access.ts';
import { recordAudit, throwDenied } from '../audit.ts';
import { readJson, requireId } from '../http.ts';
import { bool, oneOf, only, text } from '../validation.ts';
import { createNotification } from './notifications.ts';

export const TRIGGER_EVENTS = ['deal.created', 'deal.stage_changed', 'opportunity.closed_won', 'deal.updated', 'quote.approval_requested'] as const;
const RULE_SCOPES = ['tenant', 'team'] as const;
type RuleScope = (typeof RULE_SCOPES)[number];
export const MAX_CEL_LEN = 500;
export const MAX_CEL_DEPTH = 32;
export const MAX_CEL_AST_NODES = 200;
const MAX_ACTIONS = 5;
const MAX_RULES_PER_EVENT = 20;
const MAX_DEPTH = 2;
const NOT_FOUND = '自動化ルールが見つかりません。';

const celEnv = new Environment({
  unlistedVariablesAreDyn: true,
  limits: {
    maxDepth: MAX_CEL_DEPTH,
    maxAstNodes: MAX_CEL_AST_NODES,
    maxListElements: 50,
    maxMapEntries: 50,
    maxCallArguments: 16,
  },
});

// Preserve backward compatibility with legacy cel-js numeric semantics (JS number / double,
// including mixed int/double arithmetic, fractional division such as `deal.amount / 2 > 400000`,
// and modulo). Division/modulo by zero throws so evaluateCelCondition fails closed with CEL_EVAL_ERROR.
for (const [op, fn] of [
  ['+', (a: bigint | number, b: bigint | number) => Number(a) + Number(b)],
  ['-', (a: bigint | number, b: bigint | number) => Number(a) - Number(b)],
  ['*', (a: bigint | number, b: bigint | number) => Number(a) * Number(b)],
  ['/', (a: bigint | number, b: bigint | number) => {
    const denom = Number(b);
    if (denom === 0) throw new Error('division by zero');
    return Number(a) / denom;
  }],
  ['%', (a: bigint | number, b: bigint | number) => {
    const denom = Number(b);
    if (denom === 0) throw new Error('modulo by zero');
    return Number(a) % denom;
  }],
] as const) {
  celEnv.registerOperator(`int ${op} double`, fn);
  celEnv.registerOperator(`double ${op} int`, fn);
}
celEnv.registerOperator('double % double', (a: number, b: number) => {
  if (b === 0) throw new Error('modulo by zero');
  return a % b;
});

/**
 * Keeps numeric context fields as finite JS numbers (`double` in `@marcbachmann/cel-js`)
 * to preserve legacy `cel-js` semantics (including fractional division and mixed arithmetic).
 */
export function toCelNumber(val: unknown): number {
  const n = Number(val ?? 0);
  return Number.isFinite(n) ? n : 0;
}

type AutomationAction =
  | { type: 'create_task'; title: string; priority: 'low' | 'normal' | 'high'; dueDays: number }
  | { type: 'send_notification'; title: string; body: string }
  | { type: 'update_deal_next_step'; nextStep: string };

function isAutomationAdmin(ctx: Ctx): boolean {
  const roles = ctx.roles ?? [];
  return Boolean(ctx.isAdmin || roles.includes('manager'));
}

export function validateCelExpression(raw: unknown): string {
  const expr = text(raw, '条件式 (CEL)', MAX_CEL_LEN, true);
  try {
    celEnv.parse(expr);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (/Exceeded maxDepth|Exceeded maxAstNodes|Exceeded maxListElements|Exceeded maxMapEntries|Exceeded maxCallArguments/i.test(msg)) {
      throw new HttpError(422, 'CEL 条件式が複雑すぎるか入れ子が深すぎます。', 'VALIDATION_ERROR');
    }
    throw new HttpError(422, 'CEL 条件式の構文が正しくありません。', 'VALIDATION_ERROR');
  }
  return expr;
}

export type CelEvalResult =
  | { ok: true; value: boolean }
  | { ok: false; errorCode: 'CEL_EVAL_ERROR' | 'CEL_NON_BOOLEAN' };

/**
 * Evaluates a CEL condition safely with fail-closed semantics:
 * syntax/runtime errors and non-boolean results never trigger actions.
 */
export function evaluateCelCondition(expr: string, ctx: Record<string, unknown>): CelEvalResult {
  try {
    const evaluated = celEnv.evaluate(expr, ctx);
    if (typeof evaluated !== 'boolean') {
      return { ok: false, errorCode: 'CEL_NON_BOOLEAN' };
    }
    return { ok: true, value: evaluated };
  } catch {
    return { ok: false, errorCode: 'CEL_EVAL_ERROR' };
  }
}

const SAMPLE_COMPAT_CTX: Record<string, unknown> = {
  deal: { id: 'compat-deal', name: 'Sample Deal', stage: 'proposal', amount: 800000, close_date: '2027-01-01', is_open: true },
  quote: { id: 'compat-quote', title: 'Sample Quote', total: 1000000 },
  event: { type: 'deal.stage_changed', from: 'discovery', to: 'proposal' },
};

/** Checks saved automation rules against the active CEL parser and sample context. */
export async function checkAutomationRulesCompatibility(
  q: Q,
  tenantId: string,
): Promise<{ total: number; compatible: number; incompatible: Array<{ id: string; name: string; reason: string }> }> {
  const rows = (await q(
    'select id, name, condition_cel from rock.automation_rule where tenant_id = $1 order by created_at asc, id asc',
    [tenantId],
  )).rows;
  const incompatible: Array<{ id: string; name: string; reason: string }> = [];
  for (const r of rows) {
    const id = String(r.id);
    const name = String(r.name ?? '');
    const expr = String(r.condition_cel ?? '');
    try {
      validateCelExpression(expr);
    } catch {
      incompatible.push({ id, name, reason: 'CEL_PARSE_OR_LIMIT_ERROR' });
      continue;
    }
    const res = evaluateCelCondition(expr, SAMPLE_COMPAT_CTX);
    if (!res.ok) {
      incompatible.push({ id, name, reason: res.errorCode });
    }
  }
  return {
    total: rows.length,
    compatible: rows.length - incompatible.length,
    incompatible,
  };
}

function validateActions(raw: unknown): AutomationAction[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ACTIONS) {
    throw new HttpError(422, `アクションは1〜${MAX_ACTIONS}件の配列で指定してください。`, 'VALIDATION_ERROR');
  }
  const out: AutomationAction[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new HttpError(422, 'アクション形式が正しくありません。', 'VALIDATION_ERROR');
    }
    const obj = item as Record<string, unknown>;
    const type = String(obj.type ?? '');
    if (type === 'create_task') {
      const a = only(obj, ['type', 'title', 'priority', 'dueDays']);
      const title = text(a.title, 'タスク名', 120);
      const priority = a.priority === undefined ? 'normal' : oneOf(a.priority, ['low', 'normal', 'high'] as const, '優先度');
      const dueDays = a.dueDays === undefined ? 3 : a.dueDays;
      if (typeof dueDays !== 'number' || !Number.isInteger(dueDays) || dueDays < 0 || dueDays > 90) {
        throw new HttpError(422, 'dueDays は0〜90の整数で指定してください。', 'VALIDATION_ERROR');
      }
      out.push({ type: 'create_task', title, priority, dueDays });
    } else if (type === 'send_notification') {
      const a = only(obj, ['type', 'title', 'body']);
      out.push({
        type: 'send_notification',
        title: text(a.title, '通知タイトル', 120),
        body: text(a.body ?? '', '通知本文', 500, false),
      });
    } else if (type === 'update_deal_next_step') {
      const a = only(obj, ['type', 'nextStep']);
      out.push({
        type: 'update_deal_next_step',
        nextStep: text(a.nextStep, '次の一手', 500),
      });
    } else {
      throw new HttpError(422, `使用できないアクション種別です: ${type}`, 'VALIDATION_ERROR');
    }
  }
  return out;
}

function ruleDto(r: Record<string, any>) {
  return {
    id: r.id,
    name: r.name,
    scope: (r.scope === 'tenant' ? 'tenant' : 'team') as RuleScope,
    enabled: Boolean(r.enabled),
    triggerEvent: r.trigger_event,
    conditionCel: r.condition_cel,
    actions: Array.isArray(r.actions_json) ? r.actions_json : [],
    createdBy: r.created_by,
    updatedBy: r.updated_by ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function runDto(r: Record<string, any>) {
  return {
    id: r.id,
    ruleId: r.rule_id,
    eventId: Number(r.event_id),
    depth: Number(r.depth),
    status: r.status,
    actionsExecuted: Number(r.actions_executed),
    errorCode: r.error_code ?? null,
    createdAt: r.created_at,
  };
}

/**
 * Evaluates active automation rules matching an outbox event inside the outbox savepoint.
 * Loop guard: skips immediately when depth >= MAX_DEPTH. Never exposes management_note or secrets to CEL.
 */
export async function evaluateAutomationRules(
  q: Q,
  tenantId: string,
  ev: { id: number; event_type: string; aggregate_type: string; aggregate_id: string | null; payload: Record<string, any> },
): Promise<number> {
  if (!(TRIGGER_EVENTS as readonly string[]).includes(ev.event_type)) return 0;
  const depth = Number(ev.payload?._automationDepth ?? 0);
  if (!Number.isInteger(depth) || depth >= MAX_DEPTH) return 0;

  const rules = (await q(
    `select r.id, r.name, r.scope, r.condition_cel, r.actions_json, r.created_by,
            coalesce(u.active, false) as creator_active,
            coalesce(sr.is_admin, false) as creator_is_admin
       from rock.automation_rule r
       left join rock.app_user u on u.id = r.created_by and u.tenant_id = r.tenant_id
       left join rock.sales_role sr on sr.id = u.role_id and sr.tenant_id = u.tenant_id
      where r.tenant_id = $1 and r.trigger_event = $2 and r.enabled = true
      order by r.created_at asc, r.id asc
      limit $3`,
    [tenantId, ev.event_type, MAX_RULES_PER_EVENT],
  )).rows;
  if (!rules.length) return 0;

  let dealCtx: Record<string, unknown> | null = null;
  let quoteCtx: Record<string, unknown> | null = null;
  let dealRow: { id: string; owner_id: string; name: string } | null = null;
  if (ev.aggregate_type === 'deal' && ev.aggregate_id) {
    const d = (await q(
      'select id, name, stage, amount, close_date, owner_id from rock.deal where id = $1 and tenant_id = $2 and archived_at is null',
      [ev.aggregate_id, tenantId],
    )).rows[0];
    if (d) {
      dealRow = { id: String(d.id), owner_id: String(d.owner_id), name: String(d.name) };
      dealCtx = {
        id: String(d.id),
        name: String(d.name),
        stage: String(d.stage),
        amount: toCelNumber(d.amount),
        close_date: String(d.close_date ?? ''),
        is_open: ['contact', 'discovery', 'proposal', 'negotiation'].includes(String(d.stage)),
      };
    }
  } else if (ev.aggregate_type === 'quote' && ev.aggregate_id) {
    const qr = (await q(
      `select qt.id as quote_id, qt.title as quote_title, qt.total as quote_total,
              d.id, d.name, d.stage, d.amount, d.close_date, d.owner_id
         from rock.quote qt
         join rock.deal d on d.id = qt.deal_id and d.tenant_id = qt.tenant_id
        where qt.id = $1 and qt.tenant_id = $2 and qt.archived_at is null and d.archived_at is null`,
      [ev.aggregate_id, tenantId],
    )).rows[0];
    if (qr) {
      quoteCtx = {
        id: String(qr.quote_id),
        title: String(qr.quote_title ?? ''),
        total: toCelNumber(qr.quote_total),
      };
      dealRow = { id: String(qr.id), owner_id: String(qr.owner_id), name: String(qr.name) };
      dealCtx = {
        id: String(qr.id),
        name: String(qr.name),
        stage: String(qr.stage),
        amount: toCelNumber(qr.amount),
        close_date: String(qr.close_date ?? ''),
        is_open: ['contact', 'discovery', 'proposal', 'negotiation'].includes(String(qr.stage)),
      };
    }
  }

  const celCtx = {
    deal: dealCtx ?? {},
    quote: quoteCtx ?? {},
    event: {
      type: ev.event_type,
      from: String(ev.payload?.from ?? ''),
      to: String(ev.payload?.to ?? ''),
    },
  };

  let executedRules = 0;
  for (const rule of rules) {
    const claim = await q(
      `insert into rock.automation_run (tenant_id, rule_id, event_id, depth, status, actions_executed)
       values ($1, $2, $3, $4, 'skipped', 0)
       on conflict (tenant_id, rule_id, event_id) do nothing
       returning id`,
      [tenantId, rule.id, ev.id, depth],
    );
    if (!claim.rowCount || !claim.rows[0]?.id) continue;
    const runId = String(claim.rows[0].id);

    await q('savepoint auto_rule');
    try {
      // Inactive creator rules never execute (prevents stale/revoked accounts from mutating records).
      if (!rule.creator_active) {
        await q('release savepoint auto_rule');
        await q(
          "update rock.automation_run set status = 'skipped', error_code = 'CREATOR_INACTIVE' where id = $1 and tenant_id = $2",
          [runId, tenantId],
        );
        continue;
      }

      const requiresCreatorScope = rule.scope !== 'tenant' || !rule.creator_is_admin;
      const creatorId = String(rule.created_by);
      if (requiresCreatorScope && dealRow) {
        const canRead = (await q(
          `select 1 from rock.deal d where d.id = $3 and d.tenant_id = $1 and d.archived_at is null and ${dealReadablePredicate('d', '$1', '$2')}`,
          [tenantId, creatorId, dealRow.id],
        )).rowCount;
        if (!canRead) {
          await q('release savepoint auto_rule');
          await q(
            "update rock.automation_run set status = 'skipped', error_code = 'OUT_OF_SCOPE' where id = $1 and tenant_id = $2",
            [runId, tenantId],
          );
          continue;
        }
      }

      const evalRes = evaluateCelCondition(String(rule.condition_cel), celCtx);
      if (!evalRes.ok) {
        await q('release savepoint auto_rule');
        await q(
          "update rock.automation_run set status = 'failed', error_code = $3 where id = $1 and tenant_id = $2",
          [runId, tenantId, evalRes.errorCode],
        );
        continue;
      }
      if (!evalRes.value) {
        await q('release savepoint auto_rule');
        continue;
      }

      const systemActor: Ctx = {
        tenantId,
        userId: creatorId,
        name: 'automation',
        isAdmin: Boolean(rule.creator_is_admin && rule.scope === 'tenant'),
      };
      const actions = Array.isArray(rule.actions_json) ? (rule.actions_json as AutomationAction[]) : [];
      let actionCount = 0;
      for (const action of actions) {
        if (action.type === 'create_task' && dealRow) {
          const inserted = (await q(
            `insert into rock.task (tenant_id, title, kind, status, priority, due_date, assignee_id, created_by, deal_id)
             values ($1, $2, 'todo', 'open', $3, current_date + make_interval(days => $4::int), $5, $6, $7)
             returning id`,
            [tenantId, action.title, action.priority, action.dueDays, dealRow.owner_id, creatorId, dealRow.id],
          )).rows[0];
          await recordAudit(q, systemActor, {
            action: 'automation.create_task',
            objectType: 'task',
            objectId: String(inserted.id),
            detail: { ruleId: String(rule.id), eventId: ev.id, dealId: dealRow.id, scope: String(rule.scope) },
          });
          actionCount += 1;
        } else if (action.type === 'send_notification' && dealRow) {
          await createNotification(q, tenantId, {
            userId: dealRow.owner_id,
            kind: 'system',
            title: action.title,
            body: action.body || dealRow.name,
            linkType: 'deal',
            linkId: dealRow.id,
            dedupeKey: `auto:${rule.id}:${ev.id}:${actionCount}`,
          });
          actionCount += 1;
        } else if (action.type === 'update_deal_next_step' && dealRow) {
          // Strict allowlist: automation may update ONLY next_step, with creator write-scope check, deal_event, and audit.
          const targetDeal = (await q(
            `select d.id, d.next_step from rock.deal d
              where d.id = $1 and d.tenant_id = $2 and d.archived_at is null
                ${requiresCreatorScope ? `and ${dealWritablePredicate('d', '$2', '$3')}` : ''}
              for update`,
            requiresCreatorScope ? [dealRow.id, tenantId, creatorId] : [dealRow.id, tenantId],
          )).rows[0];
          if (!targetDeal) continue;
          const prevNextStep = String(targetDeal.next_step ?? '');
          if (prevNextStep === action.nextStep) continue;
          const upd = await q(
            `update rock.deal set next_step = $2, version = version + 1, updated_at = now(), touched_at = now()
              where id = $1 and tenant_id = $3 and archived_at is null`,
            [dealRow.id, action.nextStep, tenantId],
          );
          if (upd.rowCount) {
            await q(
              `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body, old_value, new_value)
               values ($1, $2, $3, 'next_step', $4, $5, $6)`,
              [tenantId, dealRow.id, creatorId, `自動化ルール『${String(rule.name)}』により次の一手を更新`, prevNextStep, action.nextStep],
            );
            await recordAudit(q, systemActor, {
              action: 'automation.update_deal_next_step',
              objectType: 'deal',
              objectId: dealRow.id,
              detail: { ruleId: String(rule.id), eventId: ev.id, scope: String(rule.scope) },
            });
            await q(
              `insert into rock.outbox_event (tenant_id, event_type, aggregate_type, aggregate_id, payload)
               values ($1, 'deal.updated', 'deal', $2, $3::jsonb)`,
              [tenantId, dealRow.id, JSON.stringify({ fields: ['next_step'], _automationDepth: depth + 1 })],
            );
            actionCount += 1;
          }
        }
      }
      await q(
        "update rock.automation_run set status = 'matched', actions_executed = $2 where id = $1 and tenant_id = $3",
        [runId, actionCount, tenantId],
      );
      await q('release savepoint auto_rule');
      executedRules += 1;
    } catch {
      await q('rollback to savepoint auto_rule');
      await q('release savepoint auto_rule');
      await q(
        "update rock.automation_run set status = 'failed', error_code = 'RULE_EXECUTION_FAILED' where id = $1 and tenant_id = $2",
        [runId, tenantId],
      );
    }
  }
  return executedRules;
}

export const AUTOMATION_TEMPLATES = [
  {
    id: 'high_value_deal_task',
    label: '高額商談の作成時にフォロータスクを作成',
    description: '指定金額以上の進行中商談が作成されたら、担当者にフォロータスクを自動作成します。',
    triggerEvent: 'deal.created' as const,
    params: [
      { key: 'minAmount', label: '対象金額（円以上）', type: 'integer', defaultValue: 1_000_000, min: 0, max: 1_000_000_000 },
      { key: 'taskTitle', label: 'タスク名', type: 'text', defaultValue: '高額商談の初回フォロー', maxLength: 120 },
      { key: 'dueDays', label: '期限（日後）', type: 'integer', defaultValue: 2, min: 0, max: 90 },
      { key: 'priority', label: '優先度', type: 'select', defaultValue: 'high', options: ['low', 'normal', 'high'] },
    ],
  },
  {
    id: 'stage_proposal_task',
    label: '提案ステージ移行時に確認タスクを作成',
    description: '商談が指定ステージへ進んだら、提案内容や見積の確認タスクを自動作成します。',
    triggerEvent: 'deal.stage_changed' as const,
    params: [
      { key: 'targetStage', label: '対象ステージ', type: 'select', defaultValue: 'proposal', options: ['contact', 'discovery', 'proposal', 'negotiation'] },
      { key: 'taskTitle', label: 'タスク名', type: 'text', defaultValue: '提案書・見積内容のレビュー', maxLength: 120 },
      { key: 'dueDays', label: '期限（日後）', type: 'integer', defaultValue: 3, min: 0, max: 90 },
      { key: 'priority', label: '優先度', type: 'select', defaultValue: 'normal', options: ['low', 'normal', 'high'] },
    ],
  },
  {
    id: 'closed_won_handover',
    label: '受注確定時に引き継ぎタスク＆通知',
    description: '商談が受注確定したら、導入引き継ぎタスクと担当者向け通知を自動で作成します。',
    triggerEvent: 'opportunity.closed_won' as const,
    params: [
      { key: 'taskTitle', label: 'タスク名', type: 'text', defaultValue: '契約・導入引き継ぎの準備', maxLength: 120 },
      { key: 'dueDays', label: '期限（日後）', type: 'integer', defaultValue: 3, min: 0, max: 90 },
      { key: 'notifyTitle', label: '通知タイトル', type: 'text', defaultValue: '受注が確定しました', maxLength: 120 },
    ],
  },
  {
    id: 'negotiation_next_step',
    label: '交渉ステージ移行時に次の一手を自動設定',
    description: '商談が指定ステージへ移行した際、標準の「次の一手」を商談に自動記録します。',
    triggerEvent: 'deal.stage_changed' as const,
    params: [
      { key: 'targetStage', label: '対象ステージ', type: 'select', defaultValue: 'negotiation', options: ['contact', 'discovery', 'proposal', 'negotiation'] },
      { key: 'nextStep', label: '設定する次の一手', type: 'text', defaultValue: '最終条件の擦り合わせと決裁日程の確認', maxLength: 500 },
    ],
  },
  {
    id: 'quote_approval_notify',
    label: '高額見積の承認依頼時に担当者へ通知',
    description: '進行中商談で指定金額以上の見積が承認依頼されたら、商談担当者へアプリ内通知を送ります。',
    triggerEvent: 'quote.approval_requested' as const,
    params: [
      { key: 'minTotal', label: '見積合計（円以上）', type: 'integer', defaultValue: 1_000_000, min: 0, max: 1_000_000_000 },
      { key: 'notifyTitle', label: '通知タイトル', type: 'text', defaultValue: '高額見積の承認依頼が提出されました', maxLength: 120 },
      { key: 'notifyBody', label: '通知本文', type: 'text', defaultValue: '承認状況を確認のうえフォローしてください。', maxLength: 500 },
    ],
  },
] as const;

const TEMPLATE_STAGE_KEYS = ['contact', 'discovery', 'proposal', 'negotiation'] as const;
const TEMPLATE_PRIORITIES = ['low', 'normal', 'high'] as const;

function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number, label: string): number {
  const val = raw === undefined ? fallback : raw;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw new HttpError(422, `${label} は ${min}〜${max} の整数で指定してください。`, 'VALIDATION_ERROR');
  }
  return val;
}

function buildRuleFromTemplate(templateId: string, rawParams: unknown): { triggerEvent: (typeof TRIGGER_EVENTS)[number]; conditionCel: string; actions: AutomationAction[] } {
  const obj = rawParams === undefined ? {} : rawParams;
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    throw new HttpError(422, 'params はオブジェクトで指定してください。', 'VALIDATION_ERROR');
  }
  const p = obj as Record<string, unknown>;
  switch (templateId) {
    case 'high_value_deal_task': {
      const a = only(p, ['minAmount', 'taskTitle', 'dueDays', 'priority']);
      const minAmount = parseBoundedInt(a.minAmount, 1_000_000, 0, 1_000_000_000, '対象金額');
      const title = text(a.taskTitle === undefined ? '高額商談の初回フォロー' : a.taskTitle, 'タスク名', 120);
      const dueDays = parseBoundedInt(a.dueDays, 2, 0, 90, '期限日数');
      const priority = a.priority === undefined ? 'high' : oneOf(a.priority, TEMPLATE_PRIORITIES, '優先度');
      return {
        triggerEvent: 'deal.created',
        conditionCel: `deal.amount >= ${minAmount} && deal.is_open == true`,
        actions: [{ type: 'create_task', title, priority, dueDays }],
      };
    }
    case 'stage_proposal_task': {
      const a = only(p, ['targetStage', 'taskTitle', 'dueDays', 'priority']);
      const targetStage = a.targetStage === undefined ? 'proposal' : oneOf(a.targetStage, TEMPLATE_STAGE_KEYS, '対象ステージ');
      const title = text(a.taskTitle === undefined ? '提案書・見積内容のレビュー' : a.taskTitle, 'タスク名', 120);
      const dueDays = parseBoundedInt(a.dueDays, 3, 0, 90, '期限日数');
      const priority = a.priority === undefined ? 'normal' : oneOf(a.priority, TEMPLATE_PRIORITIES, '優先度');
      return {
        triggerEvent: 'deal.stage_changed',
        conditionCel: `event.to == "${targetStage}"`,
        actions: [{ type: 'create_task', title, priority, dueDays }],
      };
    }
    case 'closed_won_handover': {
      const a = only(p, ['taskTitle', 'dueDays', 'notifyTitle']);
      const title = text(a.taskTitle === undefined ? '契約・導入引き継ぎの準備' : a.taskTitle, 'タスク名', 120);
      const dueDays = parseBoundedInt(a.dueDays, 3, 0, 90, '期限日数');
      const notifyTitle = text(a.notifyTitle === undefined ? '受注が確定しました' : a.notifyTitle, '通知タイトル', 120);
      return {
        triggerEvent: 'opportunity.closed_won',
        conditionCel: 'true',
        actions: [
          { type: 'create_task', title, priority: 'high', dueDays },
          { type: 'send_notification', title: notifyTitle, body: '引き継ぎタスクを確認してください。' },
        ],
      };
    }
    case 'negotiation_next_step': {
      const a = only(p, ['targetStage', 'nextStep']);
      const targetStage = a.targetStage === undefined ? 'negotiation' : oneOf(a.targetStage, TEMPLATE_STAGE_KEYS, '対象ステージ');
      const nextStep = text(a.nextStep === undefined ? '最終条件の擦り合わせと決裁日程の確認' : a.nextStep, '次の一手', 500);
      return {
        triggerEvent: 'deal.stage_changed',
        conditionCel: `event.to == "${targetStage}"`,
        actions: [{ type: 'update_deal_next_step', nextStep }],
      };
    }
    case 'quote_approval_notify': {
      const a = only(p, ['minTotal', 'notifyTitle', 'notifyBody']);
      const minTotal = parseBoundedInt(a.minTotal, 1_000_000, 0, 1_000_000_000, '見積合計');
      const notifyTitle = text(a.notifyTitle === undefined ? '高額見積の承認依頼が提出されました' : a.notifyTitle, '通知タイトル', 120);
      const notifyBody = text(a.notifyBody === undefined ? '承認状況を確認のうえフォローしてください。' : a.notifyBody, '通知本文', 500, false);
      return {
        triggerEvent: 'quote.approval_requested',
        conditionCel: `quote.total >= ${minTotal} && deal.is_open == true`,
        actions: [{ type: 'send_notification', title: notifyTitle, body: notifyBody }],
      };
    }
    default:
      throw new HttpError(422, `未知のテンプレートです: ${templateId}`, 'VALIDATION_ERROR');
  }
}

export function mountAutomation(app: Hono<AppEnv>, db: Db): void {
  app.get('/automation/templates', async (c) => {
    const ctx = c.var.ctx;
    if (!isAutomationAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'automation_template.list', objectType: 'automation_rule', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '自動化テンプレートの参照は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    return c.json({
      items: AUTOMATION_TEMPLATES.map((t) => ({
        id: t.id,
        label: t.label,
        description: t.description,
        triggerEvent: t.triggerEvent,
        params: t.params.map((p) => ({
          key: p.key,
          label: p.label,
          type: p.type,
          defaultValue: p.defaultValue,
          ...('min' in p ? { min: p.min } : {}),
          ...('max' in p ? { max: p.max } : {}),
          ...('maxLength' in p ? { maxLength: p.maxLength } : {}),
          ...('options' in p ? { options: [...p.options] } : {}),
        })),
      })),
    });
  });

  app.post('/automation/rules/from-template', async (c) => {
    const ctx = c.var.ctx;
    if (!isAutomationAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'automation_rule.create_from_template', objectType: 'automation_rule', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '自動化ルールの作成は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const b = only(await readJson(c), ['templateId', 'name', 'scope', 'enabled', 'params']);
    const templateId = text(b.templateId, 'テンプレートID', 64, true);
    const name = text(b.name, 'ルール名', 80);
    const defaultScope: RuleScope = ctx.isAdmin ? 'tenant' : 'team';
    const scope = b.scope === undefined ? defaultScope : oneOf(b.scope, RULE_SCOPES, 'スコープ');
    if (scope === 'tenant' && !ctx.isAdmin) {
      await throwDenied(db, ctx, { action: 'automation_rule.create_from_template', objectType: 'automation_rule', detail: { reason: 'ADMIN_REQUIRED_FOR_TENANT_SCOPE' } }, new HttpError(403, '全社スコープの自動化ルール作成は管理者権限が必要です。', 'NO_GRANT'));
    }
    const enabled = b.enabled === undefined ? true : bool(b.enabled, '有効');
    const built = buildRuleFromTemplate(templateId, b.params);
    const conditionCel = validateCelExpression(built.conditionCel);
    const actions = validateActions(built.actions);

    const saved = await db.write(async (q) => {
      if (enabled) {
        await q("select pg_advisory_xact_lock(hashtext('rock_auto_limit:' || $1 || ':' || $2))", [ctx.tenantId, built.triggerEvent]);
        const cnt = (await q(
          'select count(*)::int as n from rock.automation_rule where tenant_id = $1 and trigger_event = $2 and enabled = true',
          [ctx.tenantId, built.triggerEvent],
        )).rows[0]?.n ?? 0;
        if (cnt >= MAX_RULES_PER_EVENT) {
          throw new HttpError(422, `同一トリガーの有効な自動化ルールは最大${MAX_RULES_PER_EVENT}件までです。`, 'RULE_LIMIT_EXCEEDED');
        }
      }
      const inserted = (await q(
        `insert into rock.automation_rule (tenant_id, name, scope, enabled, trigger_event, condition_cel, actions_json, created_by, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)
         returning id, name, scope, enabled, trigger_event, condition_cel, actions_json, created_by, updated_by, created_at, updated_at`,
        [ctx.tenantId, name, scope, enabled, built.triggerEvent, conditionCel, JSON.stringify(actions), ctx.userId],
      )).rows[0];
      await recordAudit(q, ctx, {
        action: 'automation_rule.create_from_template',
        objectType: 'automation_rule',
        objectId: inserted.id,
        detail: { templateId, name, scope, triggerEvent: built.triggerEvent, actionCount: actions.length },
      });
      return ruleDto(inserted);
    });
    return c.json(saved, 201);
  });

  app.get('/automation/rules', async (c) => {
    const ctx = c.var.ctx;
    if (!isAutomationAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'automation_rule.list', objectType: 'automation_rule', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '自動化ルールの参照は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const items = await db.read(async (q) => (await q(
      ctx.isAdmin
        ? 'select id, name, scope, enabled, trigger_event, condition_cel, actions_json, created_by, updated_by, created_at, updated_at from rock.automation_rule where tenant_id = $1 order by created_at desc, id desc'
        : 'select id, name, scope, enabled, trigger_event, condition_cel, actions_json, created_by, updated_by, created_at, updated_at from rock.automation_rule where tenant_id = $1 and created_by = $2 order by created_at desc, id desc',
      ctx.isAdmin ? [ctx.tenantId] : [ctx.tenantId, ctx.userId],
    )).rows.map(ruleDto));
    return c.json({ items });
  });

  app.get('/automation/runs', async (c) => {
    const ctx = c.var.ctx;
    if (!isAutomationAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'automation_run.list', objectType: 'automation_run', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '自動化実行履歴の参照は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const items = await db.read(async (q) => (await q(
      ctx.isAdmin
        ? 'select id, rule_id, event_id, depth, status, actions_executed, error_code, created_at from rock.automation_run where tenant_id = $1 order by created_at desc, id desc limit 100'
        : `select ar.id, ar.rule_id, ar.event_id, ar.depth, ar.status, ar.actions_executed, ar.error_code, ar.created_at
             from rock.automation_run ar
             join rock.automation_rule r on r.id = ar.rule_id and r.tenant_id = ar.tenant_id
            where ar.tenant_id = $1 and r.created_by = $2
            order by ar.created_at desc, ar.id desc limit 100`,
      ctx.isAdmin ? [ctx.tenantId] : [ctx.tenantId, ctx.userId],
    )).rows.map(runDto));
    return c.json({ items });
  });

  app.post('/automation/rules', async (c) => {
    const ctx = c.var.ctx;
    if (!isAutomationAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'automation_rule.create', objectType: 'automation_rule', detail: { reason: 'NO_GRANT' } }, new HttpError(403, '自動化ルールの作成は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const b = only(await readJson(c), ['name', 'scope', 'enabled', 'triggerEvent', 'conditionCel', 'actions']);
    const name = text(b.name, 'ルール名', 80);
    const defaultScope: RuleScope = ctx.isAdmin ? 'tenant' : 'team';
    const scope = b.scope === undefined ? defaultScope : oneOf(b.scope, RULE_SCOPES, 'スコープ');
    if (scope === 'tenant' && !ctx.isAdmin) {
      await throwDenied(db, ctx, { action: 'automation_rule.create', objectType: 'automation_rule', detail: { reason: 'ADMIN_REQUIRED_FOR_TENANT_SCOPE' } }, new HttpError(403, '全社スコープの自動化ルール作成は管理者権限が必要です。', 'NO_GRANT'));
    }
    const enabled = b.enabled === undefined ? true : bool(b.enabled, '有効');
    const triggerEvent = oneOf(b.triggerEvent, TRIGGER_EVENTS, 'トリガーイベント');
    const conditionCel = validateCelExpression(b.conditionCel ?? 'true');
    const actions = validateActions(b.actions);

    const saved = await db.write(async (q) => {
      if (enabled) {
        await q("select pg_advisory_xact_lock(hashtext('rock_auto_limit:' || $1 || ':' || $2))", [ctx.tenantId, triggerEvent]);
        const cnt = (await q(
          'select count(*)::int as n from rock.automation_rule where tenant_id = $1 and trigger_event = $2 and enabled = true',
          [ctx.tenantId, triggerEvent],
        )).rows[0]?.n ?? 0;
        if (cnt >= MAX_RULES_PER_EVENT) {
          throw new HttpError(422, `同一トリガーの有効な自動化ルールは最大${MAX_RULES_PER_EVENT}件までです。`, 'RULE_LIMIT_EXCEEDED');
        }
      }
      const inserted = (await q(
        `insert into rock.automation_rule (tenant_id, name, scope, enabled, trigger_event, condition_cel, actions_json, created_by, updated_by)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)
         returning id, name, scope, enabled, trigger_event, condition_cel, actions_json, created_by, updated_by, created_at, updated_at`,
        [ctx.tenantId, name, scope, enabled, triggerEvent, conditionCel, JSON.stringify(actions), ctx.userId],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'automation_rule.create', objectType: 'automation_rule', objectId: inserted.id, detail: { name, scope, triggerEvent, actionCount: actions.length } });
      return ruleDto(inserted);
    });
    return c.json(saved, 201);
  });

  app.patch('/automation/rules/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), NOT_FOUND);
    if (!isAutomationAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'automation_rule.update', objectType: 'automation_rule', objectId: id, detail: { reason: 'NO_GRANT' } }, new HttpError(403, '自動化ルールの変更は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    const b = only(await readJson(c), ['name', 'scope', 'enabled', 'triggerEvent', 'conditionCel', 'actions']);
    if (b.scope !== undefined && oneOf(b.scope, RULE_SCOPES, 'スコープ') === 'tenant' && !ctx.isAdmin) {
      await throwDenied(db, ctx, { action: 'automation_rule.update', objectType: 'automation_rule', objectId: id, detail: { reason: 'ADMIN_REQUIRED_FOR_TENANT_SCOPE' } }, new HttpError(403, '全社スコープへの変更は管理者権限が必要です。', 'NO_GRANT'));
    }

    const saved = await db.write(async (q) => {
      const cur = (await q('select id, name, scope, enabled, trigger_event, condition_cel, actions_json, created_by from rock.automation_rule where id = $1 and tenant_id = $2 for update', [id, ctx.tenantId])).rows[0];
      if (!cur) throw new HttpError(404, NOT_FOUND);
      if (!ctx.isAdmin && String(cur.created_by) !== ctx.userId) throw new HttpError(404, NOT_FOUND);
      const nextName = b.name === undefined ? cur.name : text(b.name, 'ルール名', 80);
      const nextScope = b.scope === undefined ? cur.scope : oneOf(b.scope, RULE_SCOPES, 'スコープ');
      const nextEnabled = b.enabled === undefined ? Boolean(cur.enabled) : bool(b.enabled, '有効');
      const nextTrigger = b.triggerEvent === undefined ? cur.trigger_event : oneOf(b.triggerEvent, TRIGGER_EVENTS, 'トリガーイベント');
      const nextCel = b.conditionCel === undefined ? cur.condition_cel : validateCelExpression(b.conditionCel);
      const nextActions = b.actions === undefined ? cur.actions_json : validateActions(b.actions);
      if (nextEnabled && (!cur.enabled || nextTrigger !== cur.trigger_event)) {
        await q("select pg_advisory_xact_lock(hashtext('rock_auto_limit:' || $1 || ':' || $2))", [ctx.tenantId, nextTrigger]);
        const cnt = (await q(
          'select count(*)::int as n from rock.automation_rule where tenant_id = $1 and trigger_event = $2 and enabled = true and id <> $3',
          [ctx.tenantId, nextTrigger, id],
        )).rows[0]?.n ?? 0;
        if (cnt >= MAX_RULES_PER_EVENT) {
          throw new HttpError(422, `同一トリガーの有効な自動化ルールは最大${MAX_RULES_PER_EVENT}件までです。`, 'RULE_LIMIT_EXCEEDED');
        }
      }
      const updated = (await q(
        `update rock.automation_rule
            set name = $2, scope = $3, enabled = $4, trigger_event = $5, condition_cel = $6, actions_json = $7::jsonb, updated_by = $8, updated_at = now()
          where id = $1 and tenant_id = $9
          returning id, name, scope, enabled, trigger_event, condition_cel, actions_json, created_by, updated_by, created_at, updated_at`,
        [id, nextName, nextScope, nextEnabled, nextTrigger, nextCel, JSON.stringify(nextActions), ctx.userId, ctx.tenantId],
      )).rows[0];
      await recordAudit(q, ctx, { action: 'automation_rule.update', objectType: 'automation_rule', objectId: id, detail: { enabled: nextEnabled, scope: nextScope } });
      return ruleDto(updated);
    });
    return c.json(saved);
  });

  app.delete('/automation/rules/:id', async (c) => {
    const ctx = c.var.ctx;
    const id = requireId(c.req.param('id'), NOT_FOUND);
    if (!isAutomationAdmin(ctx)) {
      await throwDenied(db, ctx, { action: 'automation_rule.delete', objectType: 'automation_rule', objectId: id, detail: { reason: 'NO_GRANT' } }, new HttpError(403, '自動化ルールの削除は上長以上の権限が必要です。', 'NO_GRANT'));
    }
    await db.write(async (q) => {
      const r = await q(
        ctx.isAdmin
          ? 'delete from rock.automation_rule where id = $1 and tenant_id = $2 returning id'
          : 'delete from rock.automation_rule where id = $1 and tenant_id = $2 and created_by = $3 returning id',
        ctx.isAdmin ? [id, ctx.tenantId] : [id, ctx.tenantId, ctx.userId],
      );
      if (!r.rowCount) throw new HttpError(404, NOT_FOUND);
      await recordAudit(q, ctx, { action: 'automation_rule.delete', objectType: 'automation_rule', objectId: id });
    });
    return c.json({ ok: true });
  });
}
