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
const EXTRA_TABLES = ['quote', 'quote_approval', 'product', 'deal', 'account', 'contact', 'lead', 'task', 'notification'] as const;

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

function assertCleanPayload(label: string, rawText: string, json?: unknown): void {
  assert.equal(rawText.includes(EXTRA_COL), false, `${label} leaked ${EXTRA_COL}: ${rawText.slice(0, 300)}`);
  assert.equal(rawText.includes(EXTRA_VAL), false, `${label} leaked ${EXTRA_VAL}: ${rawText.slice(0, 300)}`);
  if (json !== undefined) {
    const keyHits = findForbiddenKeys(json, new Set([EXTRA_COL, 'tenant_id']));
    assert.deepEqual(keyHits, [], `${label} leaked forbidden JSON keys: ${keyHits.join(', ')}`);
  }
}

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

test('dto-guard detects non-locking wildcard selects and raw row spreads, while allowing locking queries and count(*)', () => {
  const bad = [
    "const r = await q('select q.* from rock.quote q where q.id = $1', [id]);",
    "const r = await q(`select * from rock.deal where id = $1`, [id]);",
    'return { ...row, lines };',
    'const out = rows.map((r) => ({ ...r, extra: 1 }));',
    'return c.json({ ...row });',
  ].join('\n');

  const violations = findResponseDtoViolations('sample.ts', bad);
  assert.deepEqual(
    violations.map((v) => ({ line: v.line, rule: v.rule })),
    [
      { line: 1, rule: 'wildcard-select' },
      { line: 2, rule: 'wildcard-select' },
      { line: 3, rule: 'raw-row-spread' },
      { line: 4, rule: 'raw-row-spread' },
      { line: 5, rule: 'raw-row-spread' },
    ],
  );

  const good = [
    "const r = await q('select q.* from rock.quote q where q.id = $1 for update', [id]);",
    "const r2 = await q('select p.* from rock.ai_provider_connection p where p.id = $1 for share', [id]);",
    "const cnt = await q('select count(*)::int as n from rock.deal');",
    "const ins = await q('insert into rock.quote (title) values ($1) returning *', [title]);",
    "// select * from rock.deal (comment should be ignored)",
    "return { ...req, counts: moved };",
    "const mapped = rows.map((row) => toEntry({ ...row, old_value: row.resolved_old }, scope));",
  ].join('\n');

  assert.deepEqual(findResponseDtoViolations('good.ts', good), []);
});

test('dto-guard passes across apps/server/src (access.ts, app.ts, usecases.ts, modules/*.ts)', () => {
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
  assert.deepEqual(scanServerDtoViolations(srcDir), []);
});

test('live API, export, MCP, and proposal replay responses drop unexpected DB columns and tenant_id', async () => {
  // 1. Catalog / Products
  const productsRes = await req(USER.aoki, 'GET', '/api/products');
  assert.equal(productsRes.status, 200);
  assert.ok(Array.isArray(productsRes.json) && productsRes.json.length > 0);
  assertCleanPayload('GET /api/products', productsRes.text, productsRes.json);
  assert.equal('tenant_id' in productsRes.json[0], false);

  // 2. Deals & Accounts & Contacts & Leads & Tasks
  const dealsRes = await req(USER.aoki, 'GET', '/api/deals');
  assert.equal(dealsRes.status, 200);
  assert.ok(Array.isArray(dealsRes.json) && dealsRes.json.length > 0);
  assertCleanPayload('GET /api/deals', dealsRes.text, dealsRes.json);
  const openDeal = dealsRes.json.find((d: any) => ['contact', 'discovery', 'proposal', 'negotiation'].includes(d.stage));
  assert.ok(openDeal, 'expected an open deal for aoki');

  const dealDetailRes = await req(USER.aoki, 'GET', `/api/deals/${openDeal.id}`);
  assert.equal(dealDetailRes.status, 200);
  assertCleanPayload('GET /api/deals/:id', dealDetailRes.text, dealDetailRes.json);

  const accountsRes = await req(USER.aoki, 'GET', '/api/accounts');
  assert.equal(accountsRes.status, 200);
  assert.ok(Array.isArray(accountsRes.json) && accountsRes.json.length > 0);
  assertCleanPayload('GET /api/accounts', accountsRes.text, accountsRes.json);

  const accountDetailRes = await req(USER.aoki, 'GET', `/api/accounts/${accountsRes.json[0].id}`);
  assert.equal(accountDetailRes.status, 200);
  assertCleanPayload('GET /api/accounts/:id', accountDetailRes.text, accountDetailRes.json);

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

  // 4. Quotes & Approvals (submit + approve, checking Quotes.tsx fields remain)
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
  assert.equal(createdQuote.json.status, 'draft');

  const quotesList = await req(USER.aoki, 'GET', '/api/quotes');
  assert.equal(quotesList.status, 200);
  assertCleanPayload('GET /api/quotes', quotesList.text, quotesList.json);

  const quoteDetail = await req(USER.aoki, 'GET', `/api/quotes/${createdQuote.json.id}`);
  assert.equal(quoteDetail.status, 200);
  assertCleanPayload('GET /api/quotes/:id', quoteDetail.text, quoteDetail.json);

  const submitted = await req(USER.aoki, 'POST', `/api/quotes/${createdQuote.json.id}/submit`, {
    body: { version: createdQuote.json.version },
  });
  assert.equal(submitted.status, 200, submitted.text);
  assertCleanPayload('POST /api/quotes/:id/submit', submitted.text, submitted.json);
  assert.equal(typeof submitted.json.latest_approval?.content_hash, 'string');
  assert.equal('policy_version' in (submitted.json.latest_approval ?? {}), true);
  assert.equal('run_id' in (submitted.json.latest_approval ?? {}), true);

  const approvalsList = await req(USER.director, 'GET', '/api/approvals');
  assert.equal(approvalsList.status, 200);
  assert.ok(Array.isArray(approvalsList.json) && approvalsList.json.length > 0);
  assertCleanPayload('GET /api/approvals', approvalsList.text, approvalsList.json);
  const approvalId = approvalsList.json.find((a: any) => a.quote_id === createdQuote.json.id)?.id;
  assert.ok(approvalId, 'expected pending approval for created quote');
  const approvalItem = approvalsList.json.find((a: any) => a.id === approvalId);
  assert.equal('policy_version' in approvalItem, true);
  assert.equal('run_id' in approvalItem, true);
  assert.equal('content_hash' in approvalItem, true);

  const approvalDetail = await req(USER.director, 'GET', `/api/approvals/${approvalId}`);
  assert.equal(approvalDetail.status, 200);
  assertCleanPayload('GET /api/approvals/:id', approvalDetail.text, approvalDetail.json);
  assert.equal('policy_version' in approvalDetail.json, true);
  assert.equal('run_id' in approvalDetail.json, true);
  assert.equal('content_hash' in approvalDetail.json, true);

  const decided = await req(USER.director, 'POST', `/api/approvals/${approvalId}/decide`, {
    body: { decision: 'approved', note: '合成承認' },
  });
  assert.equal(decided.status, 200, decided.text);
  assertCleanPayload('POST /api/approvals/:id/decide', decided.text, decided.json);

  // 5. Exports (CSV / JSON)
  for (const exportPath of ['/api/exports/quotes', '/api/exports/deals']) {
    const res = await req(USER.director, 'GET', exportPath);
    assert.equal(res.status, 200, `${exportPath} -> ${res.status}`);
    assertCleanPayload(`GET ${exportPath}`, res.text, res.json);
  }

  // 6. MCP (list_deals, get_deal)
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

  const mcpGet = await req(null, 'POST', '/api/mcp', {
    headers: { authorization: `Bearer ${pat}` },
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_deal', arguments: { id: openDeal.id } } },
  });
  assert.equal(mcpGet.status, 200, mcpGet.text);
  assert.equal(mcpGet.json.error, undefined, mcpGet.text);
  assertCleanPayload('MCP get_deal', mcpGet.text, mcpGet.json);

  // 7. Proposal apply idempotent replay strips unexpected keys from stored result JSONB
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
  }
});
