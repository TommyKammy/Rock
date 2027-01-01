import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { type Db, openDb } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { createApp } from '../src/app.ts';
import { stopDraflowHost } from '../src/draflow.ts';
import { findResponseDtoViolations, scanServerDtoViolations } from '../src/dto-guard.ts';
import { applyProposal } from '../src/modules/proposals.ts';
import { clearTestPolicyEnv, enableSyntheticTestPolicy } from './helpers/data-policy-env.ts';

const DB = 'rock_mvp_test_dto_guard';
const EXTRA_COL = 'internal_extra_col';
const EXTRA_VAL = 'SECRET_EXTRA_COL';
const EXTRA_TABLES = ['quote', 'quote_approval', 'quote_approval_delivery', 'product', 'deal', 'account', 'contact', 'lead', 'task', 'notification'] as const;

const ENV_KEYS = [
  'ROCK_DB',
  'ROCK_APPROVAL_ENGINE',
  'ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP',
  'ROCK_DRAFLOW_DISABLED',
  'ROCK_DATA_MODE',
  'ROCK_SYNTHETIC_ONLY_APPROVER',
  'ROCK_SYNTHETIC_ONLY_PURPOSE',
  'ROCK_SYNTHETIC_ONLY_EXPIRES_AT',
  'ROCK_EXTERNAL_AI_ENABLED',
  'ROCK_MCP_ENABLED',
] as const;

const savedEnv = new Map<string, string | undefined>();
let db: Db;
let app: ReturnType<typeof createApp>;

function captureEnv(): void {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
}

function restoreEnv(): void {
  clearTestPolicyEnv();
  for (const key of ENV_KEYS) {
    const prev = savedEnv.get(key);
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
}

function findForbiddenKeys(value: unknown, forbidden: Set<string>, trail = '$'): string[] {
  const hits: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, idx) => hits.push(...findForbiddenKeys(item, forbidden, `${trail}[${idx}]`)));
    return hits;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (forbidden.has(key)) hits.push(`${trail}.${key}`);
      hits.push(...findForbiddenKeys(child, forbidden, `${trail}.${key}`));
    }
  }
  return hits;
}

function assertExactKeys(label: string, obj: unknown, expected: readonly string[]): void {
  assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj), `${label} should be a plain object`);
  assert.deepEqual(
    Object.keys(obj as Record<string, unknown>).sort(),
    [...expected].sort(),
    `${label} keys mismatch`,
  );
}

function assertCleanPayload(label: string, rawText: string, json?: unknown): void {
  assert.equal(rawText.includes(EXTRA_COL), false, `${label} leaked ${EXTRA_COL}: ${rawText.slice(0, 300)}`);
  assert.equal(rawText.includes(EXTRA_VAL), false, `${label} leaked ${EXTRA_VAL}: ${rawText.slice(0, 300)}`);
  assert.equal(rawText.includes('contact_roles_token'), false, `${label} leaked contact_roles_token: ${rawText.slice(0, 300)}`);
  assert.equal(rawText.includes('contactRolesToken'), false, `${label} leaked contactRolesToken: ${rawText.slice(0, 300)}`);
  if (json !== undefined) {
    const keyHits = findForbiddenKeys(json, new Set([EXTRA_COL, 'tenant_id', 'contact_roles_token', 'contactRolesToken']));
    assert.deepEqual(keyHits, [], `${label} leaked forbidden JSON keys: ${keyHits.join(', ')}`);
  }
}

const PRODUCT_KEYS = ['id', 'code', 'name', 'category', 'unit', 'unit_price', 'min_unit_price', 'default_tax_rate_bp', 'billing_cycle', 'description', 'active', 'version', 'created_at', 'updated_at'] as const;
const QUOTE_LINE_KEYS = ['id', 'line_no', 'product_id', 'description', 'quantity', 'base_list_unit_price', 'price_book_unit_price', 'list_unit_price', 'min_unit_price', 'unit_price', 'discount_bp', 'discount_amount', 'gross_amount', 'net_amount', 'tax_rate_bp', 'billing_cycle'] as const;
const QUOTE_LINE_MANAGER_KEYS = [...QUOTE_LINE_KEYS, 'cost_unit_price'] as const;
const QUOTE_APPROVAL_SUMMARY_KEYS = ['id', 'quote_id', 'content_revision', 'engine', 'run_id', 'status', 'step_no', 'total_steps', 'requested_by', 'requested_by_name', 'requested_at', 'decided_by', 'decided_by_name', 'decided_at', 'decision_note', 'updated_at'] as const;
const QUOTE_BASE_KEYS = ['id', 'deal_id', 'quote_number', 'title', 'status', 'valid_until', 'notes', 'price_book_id', 'price_book_name', 'subtotal', 'discount_total', 'total', 'tax_rounding', 'tax_total', 'grand_total', 'is_adopted', 'hash_version', 'approval_reasons', 'requires_approval', 'threshold_bp', 'content_revision', 'version', 'confirmed_by', 'confirmed_at', 'created_by', 'created_at', 'updated_at', 'archived_at', 'deal_name', 'deal_owner_id', 'owner_name', 'creator_name'] as const;
const QUOTE_LIST_KEYS = [...QUOTE_BASE_KEYS, 'linesCount', 'lines_count', 'latest_approval'] as const;
const QUOTE_DETAIL_KEYS = [...QUOTE_BASE_KEYS, 'deal_stage', 'tax_breakdown', 'lines', 'approvals', 'approval_history', 'latest_approval', 'linesCount', 'lines_count'] as const;
const APPROVAL_KEYS = ['id', 'quote_id', 'content_revision', 'content_hash', 'policy_version', 'engine', 'run_id', 'status', 'step_no', 'total_steps', 'requested_by', 'requester_name', 'requested_at', 'decided_by', 'decider_name', 'decided_at', 'decision_note', 'updated_at', 'quote_number', 'quote_title', 'quote_status', 'price_book_id', 'price_book_name', 'subtotal', 'discount_total', 'total', 'cost_total', 'cost_total_overflow', 'gross_profit', 'gross_margin_bp', 'tax_rounding', 'tax_total', 'grand_total', 'hash_version', 'approval_reasons', 'requires_approval', 'valid_until', 'deal_id', 'quote_content_revision', 'quote_version', 'deal_name', 'deal_owner_id', 'deal_stage', 'deal_owner_name', 'line_count', 'effective_discount_bp', 'threshold_bp'] as const;
const APPROVAL_DETAIL_KEYS = [...APPROVAL_KEYS, 'lines'] as const;
const APPROVAL_DECIDE_KEYS = [...APPROVAL_DETAIL_KEYS, 'draflow_delivery'] as const;
const APPROVAL_DELIVERY_KEYS = ['id', 'approval_id', 'quote_id', 'quote_number', 'quote_title', 'deal_id', 'deal_name', 'kind', 'decision', 'run_id', 'event_id', 'status', 'attempt_seq', 'attempts', 'last_attempt_at', 'delivered_at', 'last_error_code', 'last_error_id', 'created_at', 'updated_at'] as const;
const DEAL_KEYS = ['id', 'version', 'account_id', 'account_name', 'name', 'stage', 'amount', 'close_date', 'next_step', 'next_step_due_date', 'pipeline_id', 'owner_id', 'owner_name', 'primary_contact_id', 'lost_reason', 'custom', 'stage_since', 'touched_at', 'last_contact_at', 'is_open', 'quiet_days', 'is_stalled', 'is_overdue', 'is_next_step_overdue'] as const;
const ACCOUNT_KEYS = ['id', 'name', 'industry', 'website', 'phone', 'address', 'description', 'account_code', 'corporate_number', 'customer_type', 'account_status', 'billing_address', 'payment_terms', 'parent_account_id', 'custom', 'owner_id', 'owner_name', 'version', 'created_at', 'updated_at', 'can_edit', 'open_count', 'open_amount', 'stalled_count', 'contacts'] as const;
const NOTIFICATION_KEYS = ['id', 'kind', 'title', 'body', 'link_type', 'link_id', 'read_at', 'created_at'] as const;
const PROPOSAL_KEYS = ['id', 'dealId', 'effectKind', 'originKind', 'status', 'decisionReasonCode', 'baseVersion', 'fieldNames', 'baseValues', 'proposedValues', 'reasons', 'derivedFromId', 'humanEditedFields', 'expiresAt', 'createdAt', 'updatedAt', 'payloadPurgedAt', 'isExpired'] as const;
const APPLY_RESPONSE_KEYS = ['applied', 'status', 'proposalId', 'effectKind', 'appliedAt', 'appliedBy', 'resultVersion', 'resultRef', 'result', 'idempotentReplay', 'proposal'] as const;
const APPLY_RESULT_KEYS = ['effectKind', 'status', 'resultVersion', 'resultRef'] as const;
const WEBHOOK_ENDPOINT_KEYS = ['id', 'name', 'url', 'events', 'active', 'created_at', 'updated_at', 'created_by_name', 'last_delivery'] as const;
const WEBHOOK_DELIVERY_SUMMARY_KEYS = ['id', 'event_type', 'status', 'attempts', 'response_status', 'last_error', 'delivered_at', 'created_at'] as const;
const WEBHOOK_DELIVERY_KEYS = ['id', 'event_type', 'status', 'attempts', 'response_status', 'last_error', 'next_attempt_at', 'delivered_at', 'created_at'] as const;
const EXPORT_DEALS_HEADER = 'id,name,account_name,owner_name,stage,amount,close_date,next_step,primary_contact_id,lost_reason,management_note';
const EXPORT_QUOTES_HEADER = 'id,quote_number,deal_name,title,status,valid_until,notes,subtotal,discount_total,total,requires_approval,content_revision';

async function req(
  user: string | null,
  method: string,
  urlPath: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; text: string; json: any }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (user) headers['x-rock-user'] = user;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(urlPath, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = undefined; }
  return { status: res.status, text, json };
}

before(async () => {
  captureEnv();
  process.env.ROCK_DB = DB;
  process.env.ROCK_APPROVAL_ENGINE = 'host';
  process.env.ROCK_DISCOUNT_APPROVAL_THRESHOLD_BP = '1000';
  delete process.env.ROCK_DRAFLOW_DISABLED;
  enableSyntheticTestPolicy({ mcp: true });

  await setup(DB, true);
  db = openDb(DB);
  app = createApp(db);

  // Add an unexpected column to every core DTO table to simulate a future schema addition.
  await db.write(async (q) => {
    for (const table of EXTRA_TABLES) {
      await q(`alter table rock.${table} add column ${EXTRA_COL} text not null default '${EXTRA_VAL}'`);
    }
  });
});

after(async () => {
  await stopDraflowHost();
  await db.close();
  restoreEnv();
});

test('dto-guard detects wildcard SELECT/RETURNING, arbitrary variable spreads, destructured rest, and direct raw row returns', () => {
  const bad = [
    "const r = await q('select q.* from rock.quote q where q.id = $1', [id]);",
    "const r = await q(`select * from rock.deal where id = $1`, [id]);",
    "const ins = await q('insert into rock.quote (title) values ($1) returning *', [t]);",
    'return ins.rows[0];',
    'const quote = (await q("select id from rock.quote where id = $1", [id])).rows[0];',
    'const payload = { ...quote, lines };',
    'return c.json(payload);',
    'const cleaned = rows.map(({ tenant_id: _, ...u }) => u);',
    'return c.json(cleaned);',
  ].join('\n');

  const violations = findResponseDtoViolations('sample.ts', bad);
  assert.ok(violations.some((v) => v.line === 1 && v.rule === 'wildcard-select'), JSON.stringify(violations));
  assert.ok(violations.some((v) => v.line === 2 && v.rule === 'wildcard-select'), JSON.stringify(violations));
  assert.ok(violations.some((v) => v.line === 3 && v.rule === 'wildcard-returning'), JSON.stringify(violations));
  assert.ok(violations.some((v) => v.line === 4 && v.rule === 'raw-row-return'), JSON.stringify(violations));
  assert.ok(violations.some((v) => v.line === 7 && v.rule === 'raw-row-spread'), JSON.stringify(violations));
  assert.ok(violations.some((v) => v.line === 8 && v.rule === 'raw-row-spread'), JSON.stringify(violations));

  const badDirectJson = "const qRes = await q('select id from rock.deal');\nreturn c.json(qRes.rows[0]);";
  assert.ok(
    findResponseDtoViolations('direct.ts', badDirectJson).some((v) => v.rule === 'raw-row-return'),
  );

  const badArrowSpread = "const list = (await q('select id from rock.deal')).rows;\nreturn list.map((entity) => ({ ...entity, extra: 1 }));";
  assert.ok(
    findResponseDtoViolations('arrow.ts', badArrowSpread).some((v) => v.rule === 'raw-row-spread'),
  );

  // Regression cases: bare variable returns and mid-object spreads into c.json(...)
  const badBareRow = "const item = (await q('select id from rock.deal')).rows[0];\nreturn c.json(item);";
  assert.ok(
    findResponseDtoViolations('bare-row.ts', badBareRow).some((v) => v.rule === 'raw-row-return'),
  );
  const badBareArray = "const items = (await q('select id from rock.deal')).rows;\nreturn c.json(items);";
  assert.ok(
    findResponseDtoViolations('bare-arr.ts', badBareArray).some((v) => v.rule === 'raw-row-return'),
  );
  const badMidSpread = "const item = (await q('select id from rock.deal')).rows[0];\nreturn c.json({ ok: true, ...item });";
  assert.ok(
    findResponseDtoViolations('mid-spread.ts', badMidSpread).some((v) => v.rule === 'raw-row-spread'),
  );

  const good = [
    "const r = await q('select q.* from rock.quote q where q.id = $1 for update', [id]);",
    "const r2 = await q('select p.* from rock.ai_provider_connection p where p.id = $1 for share', [id]);",
    "const cnt = await q('select count(*)::int as n from rock.deal');",
    "const ins = await q('insert into rock.quote (title) values ($1) returning id, title', [title]);",
    "// select * from rock.deal returning * (comment should be ignored)",
    "return { ...req, counts: moved };",
    "const mapped = list.map((item) => ({ id: item.id, name: item.name }));",
  ].join('\n');

  assert.deepEqual(findResponseDtoViolations('good.ts', good), []);
});

test('dto-guard passes across apps/server/src (access.ts, app.ts, usecases.ts, modules/*.ts)', () => {
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
  assert.deepEqual(scanServerDtoViolations(srcDir), []);
});

test('live API, export, MCP, webhook, and proposal replay responses match exact allowlists and drop unexpected DB columns', async () => {
  // 1. Catalog / Products
  const productsRes = await req(USER.aoki, 'GET', '/api/products');
  assert.equal(productsRes.status, 200);
  assert.ok(Array.isArray(productsRes.json) && productsRes.json.length > 0);
  assertCleanPayload('GET /api/products', productsRes.text, productsRes.json);
  assertExactKeys('GET /api/products[0]', productsRes.json[0], PRODUCT_KEYS);

  // 2. Deals & Accounts & Contacts & Leads & Tasks
  const dealsRes = await req(USER.aoki, 'GET', '/api/deals');
  assert.equal(dealsRes.status, 200);
  assert.ok(Array.isArray(dealsRes.json) && dealsRes.json.length > 0);
  assertCleanPayload('GET /api/deals', dealsRes.text, dealsRes.json);
  assertExactKeys('GET /api/deals[0]', dealsRes.json[0], DEAL_KEYS);
  const openDeal = dealsRes.json.find((d: any) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
  assert.ok(openDeal, 'expected an open deal for aoki');

  const dealDetailRes = await req(USER.aoki, 'GET', `/api/deals/${openDeal.id}`);
  assert.equal(dealDetailRes.status, 200);
  assertCleanPayload('GET /api/deals/:id', dealDetailRes.text, dealDetailRes.json);
  assertExactKeys('GET /api/deals/:id', dealDetailRes.json, [...DEAL_KEYS, 'events']);

  const accountsRes = await req(USER.aoki, 'GET', '/api/accounts');
  assert.equal(accountsRes.status, 200);
  assert.ok(Array.isArray(accountsRes.json) && accountsRes.json.length > 0);
  assertCleanPayload('GET /api/accounts', accountsRes.text, accountsRes.json);

  const accountDetailRes = await req(USER.aoki, 'GET', `/api/accounts/${accountsRes.json[0].id}`);
  assert.equal(accountDetailRes.status, 200);
  assertCleanPayload('GET /api/accounts/:id', accountDetailRes.text, accountDetailRes.json);
  assertExactKeys('GET /api/accounts/:id', accountDetailRes.json, ACCOUNT_KEYS);

  for (const endpoint of ['/api/contacts', '/api/leads', '/api/tasks']) {
    const res = await req(USER.aoki, 'GET', endpoint);
    assert.equal(res.status, 200, `${endpoint} -> ${res.status}`);
    assertCleanPayload(`GET ${endpoint}`, res.text, res.json);
  }

  // 3. Notifications (seed one notification row so projection executes)
  await db.write(async (q) => {
    await q(
      `insert into rock.notification (tenant_id, user_id, kind, title, body, link_type, link_id)
       values ($1, $2, 'system', 'テスト通知', '合成通知本文', 'deal', $3)`,
      [TENANT, USER.aoki, openDeal.id],
    );
  });
  const notifRes = await req(USER.aoki, 'GET', '/api/notifications');
  assert.equal(notifRes.status, 200);
  assert.ok(Array.isArray(notifRes.json.items) && notifRes.json.items.length > 0);
  assertCleanPayload('GET /api/notifications', notifRes.text, notifRes.json);
  assertExactKeys('GET /api/notifications.items[0]', notifRes.json.items[0], NOTIFICATION_KEYS);

  // 4. Quotes & Approvals (submit + approve, strict nested allowlist + Quotes.tsx fields)
  const product = productsRes.json[0];
  const createdQuote = await req(USER.aoki, 'POST', '/api/quotes', {
    body: {
      dealId: openDeal.id,
      title: 'DTO Guard 見積',
      validUntil: '2027-03-31',
      notes: '合成メモ',
      lines: [{ productId: product.id, quantity: 2, unitPrice: Math.max(0, Math.floor(product.unit_price * 0.5)) }],
    },
  });
  assert.equal(createdQuote.status, 201, createdQuote.text);
  assertCleanPayload('POST /api/quotes', createdQuote.text, createdQuote.json);
  assertExactKeys('POST /api/quotes', createdQuote.json, QUOTE_DETAIL_KEYS);
  assertExactKeys('POST /api/quotes.lines[0]', createdQuote.json.lines[0], QUOTE_LINE_KEYS);

  const submitted = await req(USER.aoki, 'POST', `/api/quotes/${createdQuote.json.id}/submit`, {
    body: { version: createdQuote.json.version },
  });
  assert.equal(submitted.status, 200, submitted.text);
  assertCleanPayload('POST /api/quotes/:id/submit', submitted.text, submitted.json);
  assertExactKeys('POST /api/quotes/:id/submit.latest_approval', submitted.json.latest_approval, QUOTE_APPROVAL_SUMMARY_KEYS);
  assert.equal('content_hash' in submitted.json.latest_approval, false);
  assert.equal('policy_version' in submitted.json.latest_approval, false);

  const quotesList = await req(USER.aoki, 'GET', '/api/quotes');
  assert.equal(quotesList.status, 200);
  assertCleanPayload('GET /api/quotes', quotesList.text, quotesList.json);
  const listedQuote = quotesList.json.find((q: any) => q.id === createdQuote.json.id);
  assert.ok(listedQuote);
  assertExactKeys('GET /api/quotes item', listedQuote, QUOTE_LIST_KEYS);
  assertExactKeys('GET /api/quotes item.latest_approval', listedQuote.latest_approval, QUOTE_APPROVAL_SUMMARY_KEYS);

  const quoteDetail = await req(USER.aoki, 'GET', `/api/quotes/${createdQuote.json.id}`);
  assert.equal(quoteDetail.status, 200);
  assertCleanPayload('GET /api/quotes/:id', quoteDetail.text, quoteDetail.json);
  assertExactKeys('GET /api/quotes/:id', quoteDetail.json, QUOTE_DETAIL_KEYS);
  assertExactKeys('GET /api/quotes/:id.lines[0]', quoteDetail.json.lines[0], QUOTE_LINE_KEYS);
  assertExactKeys('GET /api/quotes/:id.approvals[0]', quoteDetail.json.approvals[0], QUOTE_APPROVAL_SUMMARY_KEYS);

  const approvalsList = await req(USER.director, 'GET', '/api/approvals');
  assert.equal(approvalsList.status, 200);
  assert.ok(Array.isArray(approvalsList.json) && approvalsList.json.length > 0);
  assertCleanPayload('GET /api/approvals', approvalsList.text, approvalsList.json);
  const approvalItem = approvalsList.json.find((a: any) => a.quote_id === createdQuote.json.id);
  assert.ok(approvalItem, 'expected pending approval for created quote');
  assertExactKeys('GET /api/approvals item', approvalItem, APPROVAL_KEYS);
  assert.equal(typeof approvalItem.content_hash, 'string');
  assert.equal(typeof approvalItem.policy_version, 'string');

  const approvalDetail = await req(USER.director, 'GET', `/api/approvals/${approvalItem.id}`);
  assert.equal(approvalDetail.status, 200);
  assertCleanPayload('GET /api/approvals/:id', approvalDetail.text, approvalDetail.json);
  assertExactKeys('GET /api/approvals/:id', approvalDetail.json, APPROVAL_DETAIL_KEYS);
  assertExactKeys('GET /api/approvals/:id.lines[0]', approvalDetail.json.lines[0], QUOTE_LINE_MANAGER_KEYS);

  const decided = await req(USER.director, 'POST', `/api/approvals/${approvalItem.id}/decide`, {
    body: { decision: 'approved', note: '合成承認' },
  });
  assert.equal(decided.status, 200, decided.text);
  assertCleanPayload('POST /api/approvals/:id/decide', decided.text, decided.json);
  assertExactKeys('POST /api/approvals/:id/decide', decided.json, APPROVAL_DECIDE_KEYS);
  assertExactKeys('POST /api/approvals/:id/decide.lines[0]', decided.json.lines[0], QUOTE_LINE_MANAGER_KEYS);

  // Delivery list DTO check (seed one delivery row so projection executes even under host engine)
  await db.write((q) => q(
    `insert into rock.quote_approval_delivery (tenant_id, approval_id, quote_id, kind, decision, event_id, status)
     values ($1, $2, $3, 'decision', 'approved', $4, 'pending') on conflict (approval_id, kind) do nothing`,
    [TENANT, approvalItem.id, createdQuote.json.id, `dto-guard:${approvalItem.id}`],
  ));
  const deliveriesRes = await req(USER.director, 'GET', '/api/approvals/deliveries?status=all');
  assert.equal(deliveriesRes.status, 200, deliveriesRes.text);
  assert.ok(Array.isArray(deliveriesRes.json) && deliveriesRes.json.length > 0);
  assertCleanPayload('GET /api/approvals/deliveries', deliveriesRes.text, deliveriesRes.json);
  assertExactKeys('GET /api/approvals/deliveries[0]', deliveriesRes.json[0], APPROVAL_DELIVERY_KEYS);

  // 5. Exports (CSV exact headers & clean body)
  const expectedHeaders: Record<string, string> = {
    '/api/exports/quotes': EXPORT_QUOTES_HEADER,
    '/api/exports/deals': EXPORT_DEALS_HEADER,
  };
  for (const [exportPath, expectedHeader] of Object.entries(expectedHeaders)) {
    const res = await req(USER.director, 'GET', exportPath);
    assert.equal(res.status, 200, `${exportPath} -> ${res.status}`);
    assertCleanPayload(`GET ${exportPath}`, res.text, res.json);
    const firstLine = res.text.split(/\r?\n/)[0].replace(/^\uFEFF/, '');
    assert.equal(firstLine, expectedHeader, `${exportPath} CSV header mismatch`);
  }

  // 6. MCP (list_deals, get_deal exact payload allowlists)
  const patRes = await req(USER.director, 'POST', '/api/tokens', {
    body: { name: 'dto-guard-mcp', userId: USER.aoki, expiresInDays: 7 },
  });
  assert.equal(patRes.status, 201, patRes.text);
  const pat = patRes.json.token as string;
  assertCleanPayload('POST /api/tokens', patRes.text, patRes.json);

  const mcpList = await req(null, 'POST', '/api/mcp', {
    headers: { authorization: `Bearer ${pat}` },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_deals', arguments: { openOnly: false, limit: 10 } } },
  });
  assert.equal(mcpList.status, 200, mcpList.text);
  assert.equal(mcpList.json.error, undefined, mcpList.text);
  assertCleanPayload('MCP list_deals', mcpList.text, mcpList.json);
  const mcpListData = JSON.parse(mcpList.json.result.content[0].text);
  assertExactKeys('MCP list_deals payload', mcpListData, ['total', 'returned', 'truncated', 'items']);
  assert.ok(Array.isArray(mcpListData.items) && mcpListData.items.length > 0);
  assertExactKeys('MCP list_deals.items[0]', mcpListData.items[0], DEAL_KEYS);

  const mcpGet = await req(null, 'POST', '/api/mcp', {
    headers: { authorization: `Bearer ${pat}` },
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_deal', arguments: { id: openDeal.id } } },
  });
  assert.equal(mcpGet.status, 200, mcpGet.text);
  assert.equal(mcpGet.json.error, undefined, mcpGet.text);
  assertCleanPayload('MCP get_deal', mcpGet.text, mcpGet.json);
  const mcpGetData = JSON.parse(mcpGet.json.result.content[0].text);
  assertExactKeys('MCP get_deal payload', mcpGetData, [...DEAL_KEYS, 'events']);

  // 7. Webhooks & deliveries DTO keys (including nested last_delivery)
  const whCreate = await req(USER.director, 'POST', '/api/webhooks', {
    body: { name: 'DTO Guard Hook', url: 'http://127.0.0.1:19999/hook', events: ['webhook.ping'] },
  });
  assert.equal(whCreate.status, 201, whCreate.text);
  const whPing = await req(USER.director, 'POST', `/api/webhooks/${whCreate.json.id}/test`, { body: {} });
  assert.equal(whPing.status, 202, whPing.text);
  const whList = await req(USER.director, 'GET', '/api/webhooks');
  assert.equal(whList.status, 200);
  const whItem = whList.json.endpoints.find((e: any) => e.id === whCreate.json.id);
  assert.ok(whItem);
  assertExactKeys('GET /api/webhooks endpoint', whItem, WEBHOOK_ENDPOINT_KEYS);
  assert.ok(whItem.last_delivery, 'expected nested last_delivery after test ping');
  assertExactKeys('GET /api/webhooks endpoint.last_delivery', whItem.last_delivery, WEBHOOK_DELIVERY_SUMMARY_KEYS);
  const whDeliveries = await req(USER.director, 'GET', `/api/webhooks/${whCreate.json.id}/deliveries`);
  assert.equal(whDeliveries.status, 200);
  assertExactKeys('GET /api/webhooks/:id/deliveries[0]', whDeliveries.json.deliveries[0], WEBHOOK_DELIVERY_KEYS);

  // 8. Proposal apply idempotent replay matches exact nested allowlists and strips extra keys
  const idempotencyKey = 'dto-guard-replay-key-1';
  const proposalId = await db.write(async (q) => {
    await q(
      `insert into rock.ai_proposal_control (tenant_id, enabled, updated_by) values ($1, true, $2)
       on conflict (tenant_id) do update set enabled = true, updated_by = $2`,
      [TENANT, USER.director],
    );
    const pRow = (await q(
      `insert into rock.ai_change_proposal (
         tenant_id, target_type, target_id, effect_kind, base_version,
         base_values, proposed_values, evidence, field_names, generator, origin_kind,
         status, decided_by, decided_at, applied_by, applied_at, expires_at, retention_until, created_by
       ) values (
         $1, 'deal', $2, 'deal.update', 1,
         '{"next_step":"old"}'::jsonb, '{"next_step":"new"}'::jsonb,
         '{"inputSha256":"0000000000000000000000000000000000000000000000000000000000000000","inputChars":10,"sourceDealVersion":1,"basis":"rule"}'::jsonb,
         array['next_step'],
         '{"kind":"rule","ruleVersion":3,"ruleIds":["next_step_v3"]}'::jsonb,
         'rule',
         'applied', $3, now(), $3, now(), now() + interval '7 days', now() + interval '30 days', $3
       ) returning id`,
      [TENANT, openDeal.id, USER.aoki],
    )).rows[0];
    await q(
      `insert into rock.ai_proposal_apply (
         tenant_id, proposal_id, idempotency_key, applied_by, base_version, result_version, result_ref, result
       ) values (
         $1, $2, $3, $4, 1, 2, $5, $6::jsonb
       )`,
      [
        TENANT,
        pRow.id,
        idempotencyKey,
        USER.aoki,
        openDeal.id,
        JSON.stringify({
          effectKind: 'deal.update',
          status: 'applied',
          resultVersion: 2,
          resultRef: openDeal.id,
          [EXTRA_COL]: EXTRA_VAL,
          tenant_id: TENANT,
        }),
      ],
    );
    return pRow.id as string;
  });

  const replay = await applyProposal(
    db,
    { tenantId: TENANT, userId: USER.aoki, roles: ['rep'], isAdmin: false, authMethod: 'oidc' },
    proposalId,
    { idempotencyKey },
  );
  assert.equal(replay.ok, true, JSON.stringify(replay));
  if (replay.ok) {
    assert.equal(replay.body.idempotentReplay, true);
    assertCleanPayload('applyProposal replay', JSON.stringify(replay.body), replay.body);
    assertExactKeys('applyProposal replay', replay.body, APPLY_RESPONSE_KEYS);
    assertExactKeys('applyProposal replay.result', replay.body.result, APPLY_RESULT_KEYS);
    assertExactKeys('applyProposal replay.proposal', replay.body.proposal, PROPOSAL_KEYS);
  }
});
