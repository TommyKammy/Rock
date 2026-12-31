import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { type Db, openDb, resolveAppDbConfig, runWithTenant } from '@rock/db';
import { TENANT, USER } from '@rock/db/seed';
import { setup } from '@rock/db/setup';
import { HttpError } from '../src/access.ts';
import { createApp } from '../src/app.ts';
import { safeRequest, RedirectNotAllowedError, UnsafeProviderHostError } from '../src/ai-safe-http.ts';
import { runDealSummaryTrialInitCli } from '../src/deal-summary-trial-init-cli.ts';
import { runDealSummaryTrialManifestCli } from '../src/deal-summary-trial-manifest-cli.ts';
import { runDealSummaryTrialStageCli } from '../src/deal-summary-trial-stage-cli.ts';
import { loadAssistantRuntime, mountAiGateway } from '../src/modules/ai-gateway.ts';
import {
  _debugHasInFlightReservation,
  _debugResetInstanceInFlight,
  executeDealSummary,
  hashActivityContent,
  hashDealFields,
  hashDocumentContent,
  lockManifestExclusive,
  mountDealSummary,
  OPENAI_RESPONSES_URL,
  REQUIRED_RETENTION_TERMS,
  upsertDealSummaryManifestInTx,
  validateSummaryOutput,
  verifyDealSummaryStartupControl,
  type SummaryTransport,
} from '../src/modules/deal-summary.ts';
import { Hono } from 'hono';
import { computeCostNanoUsd, MODEL_RATES_NANO_USD, toLedgerMicroUsd } from '../src/modules/deal-summary-pricing.ts';
import { estimateFinalPayloadTokens } from '../src/modules/deal-summary-tokenizer.ts';
import { validateDealSummaryTrialStartupConfig } from '../src/runtime-config.ts';
import { extractDocumentText } from '../src/modules/retrieval.ts';

const DB_NAME = 'rock_mvp_test_deal_summary_stage1';
const INIT_CLI_DB = 'rock_mvp_test_deal_summary_init_cli';
const TRIAL_ID = 'trial-ds-stage1-001';
const DATASET_VERSION = 'ds-v1';
const ENC_KEY = 'test-encryption-key-stage1-32chars!';
const DAY_MS = 24 * 60 * 60 * 1000;
const relIso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const FUTURE_EXPIRY = () => relIso(14 * DAY_MS);
const PAST_EXPIRY = () => relIso(-1 * DAY_MS);

let owner: Db;
let appDb: Db;
let connectionId: string;
let savedEnv: Record<string, string | undefined>;
let dealId: string;
let docId: string;
let eventId: string;

function setTrialEnv(overrides: Record<string, string | undefined> = {}) {
  const base: Record<string, string | undefined> = {
    ROCK_ENV: 'test',
    ROCK_DB: DB_NAME,
    ROCK_TENANT_ID: TENANT,
    ROCK_DATA_MODE: 'synthetic-only',
    ROCK_SYNTHETIC_ONLY_APPROVER: 'PO',
    ROCK_SYNTHETIC_ONLY_PURPOSE: 'deal-summary-stage1-test',
    ROCK_SYNTHETIC_ONLY_EXPIRES_AT: FUTURE_EXPIRY(),
    ROCK_DEAL_SUMMARY_TRIAL_ENABLED: 'true',
    ROCK_AI_ENCRYPTION_KEY: ENC_KEY,
    ROCK_PRESIDIO_URL: '',
    ROCK_WEBHOOK_EGRESS_ENABLED: 'false',
    ROCK_EXTERNAL_SYNC_ENABLED: 'false',
    ROCK_MCP_ENABLED: 'false',
    ROCK_SMTP_HOST: '',
    ROCK_SLACK_BOT_TOKEN: '',
    ROCK_SLACK_WEBHOOK_URL: '',
    ROCK_EXTERNAL_AI_ENABLED: 'true',
    ROCK_AUTH_MODE: 'dev',
    ROCK_HOST: '127.0.0.1',
    ...overrides,
  };
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return base;
}

function makeFakeResponse(model = 'gpt-6-luna', inputTokens = 100, outputTokens = 50, textOverride?: string, status = 200) {
  const text = textOverride ?? JSON.stringify({
    timeline: [{ text: '初回商談で要件を確認しました。', refs: ['R1'] }],
    agreements: [],
    openIssues: [{ text: '見積の最終承認が未完です。', refs: ['R1', 'R99'] }],
    notInRecords: [{ text: '決裁者は今回AIに渡した範囲には記載なし。', refs: [] }],
  });
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'resp_test_001',
      status: 'completed',
      model,
      output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens },
    }),
  };
}

async function seedCleanTrialState(
  stage: '1' | '2' | '3' | 'ended' = '3',
  opts: {
    retestPassed?: boolean;
    selectedModel?: string | null;
    allowedDeals?: string[];
    startedAt?: string;
    expiresAt?: string;
    projectId?: string;
    keyId?: string;
    externalAiEnabled?: boolean;
  } = {},
) {
  const startedAt = opts.startedAt ?? new Date().toISOString();
  const expiresAt = opts.expiresAt ?? relIso(14 * DAY_MS);
  await owner.write(async (q) => {
    await q('delete from rock.deal_summary_verification where tenant_id = $1', [TENANT]);
    await q('delete from rock.deal_summary_reservation where tenant_id = $1', [TENANT]);
    await q('delete from rock.deal_summary_manifest where tenant_id = $1', [TENANT]);
    await q('delete from rock.deal_summary_trial_permit where tenant_id = $1', [TENANT]);
    await q('alter table rock.deal_summary_trial_control disable trigger deal_summary_trial_control_no_delete');
    await q('delete from rock.deal_summary_trial_control where tenant_id = $1', [TENANT]);
    await q('alter table rock.deal_summary_trial_control enable trigger deal_summary_trial_control_no_delete');
    await q(
      `insert into rock.ai_environment_control (id, runtime_stopped, external_ai_enabled)
       values (1, false, $1)
       on conflict (id) do update set runtime_stopped = false, external_ai_enabled = $1`,
      [opts.externalAiEnabled ?? true],
    );
    await q(
      `insert into rock.ai_purpose_policy (tenant_id, purpose, allowed_fields, allow_free_text, max_tokens_per_req, daily_user_token_cap, daily_tenant_token_cap, enabled)
       values ($1, 'deal_summary', ARRAY['stage','close_date','next_step','activity_body']::text[], true, 16000, 100000, 300000, true)
       on conflict (tenant_id, purpose) do update set allowed_fields = excluded.allowed_fields, allow_free_text = true, max_tokens_per_req = 16000, daily_user_token_cap = 100000, daily_tenant_token_cap = 300000, enabled = true`,
      [TENANT],
    );
    await q(
      `insert into rock.deal_summary_trial_control (
         singleton, trial_id, target_db_name, tenant_id, approver, stage, dataset_version,
         evaluator_user_id, po_user_id, selected_model, reasoning_effort,
         stage3_allowed_deal_ids, stage3_attack_retest_passed,
         started_at, expires_at, ended_at, stopped, stop_reason, carryover_nano_usd, budget_cap_nano_usd
       ) values (
         true, $1, $2, $3, 'PO', $4, $5,
         $6, $7, $8, 'medium',
         $9::uuid[], $10,
         $11::timestamptz, $12::timestamptz, $13::timestamptz, false, null, 0, 20000000000
       )`,
      [
        TRIAL_ID, DB_NAME, TENANT, stage, DATASET_VERSION,
        USER.director, USER.director,
        opts.selectedModel !== undefined ? opts.selectedModel : 'gpt-6-luna',
        opts.allowedDeals ?? [dealId],
        opts.retestPassed ?? true,
        startedAt,
        expiresAt,
        stage === 'ended' ? new Date().toISOString() : null,
      ],
    );
    const conn = (await q(
      'select key_version from rock.ai_provider_connection where tenant_id = $1 and id = $2',
      [TENANT, connectionId],
    )).rows[0];
    await q(
      `insert into rock.deal_summary_trial_permit (
         tenant_id, trial_id, purpose, provider, connection_id, project_id, key_id, key_version,
         endpoint_url, allowed_models, zdr_attested, retention_terms, approved_by, expires_at, stopped, permit_version
       ) values ($1, $2, 'deal_summary', 'openai', $3, $4, $5, $6, $7, ARRAY['gpt-6.1-terra','gpt-6-luna']::text[], false, $8, $9, $10::timestamptz, false, 1)`,
      [
        TENANT, TRIAL_ID, connectionId, opts.projectId ?? 'proj_test', opts.keyId ?? 'only',
        Number(conn.key_version), OPENAI_RESPONSES_URL, REQUIRED_RETENTION_TERMS, USER.director, expiresAt,
      ],
    );

    const dealRow = (await q(
      `select id, version, stage, close_date::text as close_date, next_step, next_step_due_date::text as next_step_due_date
         from rock.deal where tenant_id = $1 and id = $2`,
      [TENANT, dealId],
    )).rows[0];
    await q(
      `insert into rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, entity_type, deal_id, entity_id, expected_version, content_sha256)
       values ($1, $2, $3, 'deal', $4::uuid, $4::text, $5, $6)`,
      [TENANT, TRIAL_ID, DATASET_VERSION, dealId, Number(dealRow.version), hashDealFields(dealRow)],
    );

    const docRow = (await q(
      'select id, version, title, doc, created_at, updated_at from rock.note_document where tenant_id = $1 and id = $2',
      [TENANT, docId],
    )).rows[0];
    const docTs = new Date(docRow.created_at).toISOString();
    const docUpdated = new Date(docRow.updated_at).toISOString();
    await q(
      `insert into rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, entity_type, deal_id, entity_id, expected_version, expected_event_ts, content_sha256)
       values ($1, $2, $3, 'note_document', $4, $5, $6, $7::timestamptz, $8)`,
      [TENANT, TRIAL_ID, DATASET_VERSION, dealId, docId, Number(docRow.version), docTs, hashDocumentContent({
        dealId, version: Number(docRow.version), title: String(docRow.title), plainText: extractDocumentText(docRow.doc), eventTsIso: docTs, updatedAtIso: docUpdated,
      })],
    );

    const evtRow = (await q(
      'select id, kind, body, created_at from rock.deal_event where tenant_id = $1 and id = $2::bigint',
      [TENANT, eventId],
    )).rows[0];
    const evtTs = new Date(evtRow.created_at).toISOString();
    await q(
      `insert into rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, entity_type, deal_id, entity_id, expected_event_kind, expected_event_ts, content_sha256)
       values ($1, $2, $3, 'deal_event', $4, $5, $6, $7::timestamptz, $8)`,
      [TENANT, TRIAL_ID, DATASET_VERSION, dealId, String(evtRow.id), String(evtRow.kind), evtTs, hashActivityContent({
        dealId, kind: String(evtRow.kind), createdAtIso: evtTs, body: String(evtRow.body),
      })],
    );
  });
}

const poCtx = () => ({ tenantId: TENANT, userId: USER.director, isAdmin: true, roles: ['admin'], authMethod: 'dev' as const });
const inTenant = <T>(fn: () => Promise<T>): Promise<T> => Promise.resolve(runWithTenant(TENANT, fn));

/** Deterministic PostgreSQL lock-wait detector (no fixed blind sleep). */
async function waitForAppLockWaiter(timeoutMs = 3000, advisoryShareOnly = false): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await owner.read((q) => q(
      advisoryShareOnly
        ? `select count(*)::int as c from pg_locks l
             join pg_stat_activity a on a.pid = l.pid
            where a.datname = current_database() and a.usename = 'rock_app'
              and l.locktype = 'advisory' and l.mode = 'ShareLock' and l.granted = false`
        : `select count(*)::int as c from pg_stat_activity
            where datname = current_database() and usename = 'rock_app' and wait_event_type = 'Lock'`,
    ));
    if (Number(r.rows[0]?.c ?? 0) > 0) return;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error(advisoryShareOnly
    ? 'Timed out waiting for rock_app backend to block on advisory ShareLock'
    : 'Timed out waiting for rock_app backend to block on PostgreSQL lock');
}

/** Runs a two-connection lock barrier test guaranteeing lock release, full settlement, and wait-error propagation. */
const settle = <T>(p: Promise<T>): Promise<PromiseSettledResult<T>> =>
  p.then((value) => ({ status: 'fulfilled' as const, value }), (reason) => ({ status: 'rejected' as const, reason }));

async function runWithLockBarrier<T>(
  writerFn: (q: any, markLocked: () => void, waitGo: Promise<void>) => Promise<void>,
  readerFn: () => Promise<T>,
  opts: { advisoryShareOnly?: boolean } = {},
): Promise<{ readerOutcome: PromiseSettledResult<T>; writerOutcome: PromiseSettledResult<void> }> {
  let releaseWriter!: () => void;
  let markLocked!: () => void;
  const writerReady = new Promise<void>((r) => { markLocked = r; });
  const writerGo = new Promise<void>((r) => { releaseWriter = r; });
  const writerSettled = settle(owner.write((q) => writerFn(q, markLocked, writerGo)));
  let readerSettled: Promise<PromiseSettledResult<T>> | null = null;
  let waitErr: unknown = null;
  try {
    await Promise.race([
      writerReady,
      writerSettled.then(() => { throw new Error('writer exited before acquiring lock'); }),
    ]);
    readerSettled = settle(readerFn());
    try {
      await Promise.race([
        waitForAppLockWaiter(3000, opts.advisoryShareOnly ?? false),
        readerSettled.then((o) => {
          if (o.status === 'rejected') throw o.reason;
          throw new Error('reader resolved before encountering lock contention');
        }),
      ]);
    } catch (e) {
      waitErr = e;
    }
  } finally {
    releaseWriter();
  }
  const readerOutcome: PromiseSettledResult<T> = readerSettled
    ? await readerSettled
    : { status: 'rejected', reason: new Error('reader was not started') };
  const writerOutcome = await writerSettled;
  if (waitErr) throw waitErr;
  return { readerOutcome, writerOutcome };
}

before(async () => {
  savedEnv = { ...process.env };
  setTrialEnv();
  await setup(DB_NAME, true);
  owner = openDb(DB_NAME);
  appDb = owner.app!;

  const { createCipheriv, randomBytes, scryptSync } = await import('node:crypto');
  const key = scryptSync(ENC_KEY, 'rock-ai-gateway-v1', 32);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update('sk-synthetic-fake-key-for-stage1-tests-only', 'utf8'), cipher.final()]);
  const enc = ['v1', iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');

  await owner.write(async (q) => {
    const deal = (await q(
      `select id from rock.deal where tenant_id = $1 and archived_at is null order by id limit 1`,
      [TENANT],
    )).rows[0];
    dealId = String(deal.id);
    await q(
      `update rock.deal set next_step = '見積内容を整理して再提示する', next_step_due_date = '2027-02-15', amount = 98765432, management_note = 'CANARY_MGMT_SECRET' where tenant_id = $1 and id = $2`,
      [TENANT, dealId],
    );
    const conn = (await q(
      `insert into rock.ai_provider_connection (tenant_id, provider, label, base_url, api_key_cipher, api_key_last4, models, purpose_scope, key_version, project_id, created_by, updated_by)
       values ($1, 'openai', 'TrialOpenAI', 'https://api.openai.com/v1', $2, 'only', '[{"id":"gpt-6-luna","name":"gpt-6-luna","tools":true,"efforts":["low","medium","high"]},{"id":"gpt-6.1-terra","name":"gpt-6.1-terra","tools":true,"efforts":["low","medium","high"]}]'::jsonb, 'deal_summary_trial', 1, 'proj_test', $3, $3)
       returning id`,
      [TENANT, enc, USER.director],
    )).rows[0];
    connectionId = String(conn.id);

    const doc = (await q(
      `insert into rock.note_document (tenant_id, deal_id, title, doc, version, created_by, updated_by)
       values ($1, $2, '初回打合せ議事録', $3::jsonb, 1, $4, $4) returning id`,
      [TENANT, dealId, JSON.stringify({ id: 'n1', version: 1, title: '初回打合せ議事録', blocks: [{ type: 'paragraph', text: '合成顧客と要件を確認。見積を来月提示予定。' }] }), USER.director],
    )).rows[0];
    docId = String(doc.id);

    const evt = (await q(
      `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body)
       values ($1, $2, $3, 'note', '合成メモ：セキュリティ要件の回答待ち。') returning id`,
      [TENANT, dealId, USER.director],
    )).rows[0];
    eventId = String(evt.id);
  });
});

beforeEach(async () => {
  setTrialEnv();
  await seedCleanTrialState('3');
});

after(async () => {
  await owner.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test('P1-02: startup config guards enforce synthetic-only, encryption key, no presidio, ROCK_DB, and effective app DB loopback', () => {
  const valid = setTrialEnv();
  assert.deepEqual(validateDealSummaryTrialStartupConfig(valid, 'test'), []);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid }, 'production').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_DATA_MODE: 'real' }, 'test').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_SYNTHETIC_ONLY_EXPIRES_AT: PAST_EXPIRY() }, 'test').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_AI_ENCRYPTION_KEY: 'short' }, 'test').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_PRESIDIO_URL: 'https://dlp.example' }, 'test').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_MCP_ENABLED: 'true' }, 'test').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_DB: '' }, 'test').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_DB: 'rock_mvp_test_g2_20261225' }, 'test').length > 0);
  // Real effective app DB env vars used by @rock/db (no embedded credential literal):
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_AUTH_MODE: 'dev', ROCK_APP_URL: 'postgres://db.remote.example:5432/rock' }, 'test').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_AUTH_MODE: 'dev', ROCK_ADMIN_URL: 'postgres://db.remote.example:5432/postgres' }, 'test').length > 0);
  assert.ok(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_AUTH_MODE: 'dev', ROCK_APP_URL: 'postgres://127.0.0.1:55440/rock?host=db.remote.example' }, 'test').length > 0);
  assert.throws(() => resolveAppDbConfig(DB_NAME, { ROCK_APP_URL: 'postgres://127.0.0.1:55440/rock?host=db.remote.example' }));
  assert.throws(() => resolveAppDbConfig(DB_NAME, { ROCK_APP_URL: 'postgres://127.0.0.1:55440/rock?hostaddr=10.0.0.1' }));
  assert.throws(() => resolveAppDbConfig(DB_NAME, { ROCK_APP_URL: 'postgres://127.0.0.1:55440/rock?port=6543' }));
  assert.throws(() => resolveAppDbConfig(DB_NAME, { ROCK_APP_URL: 'postgres://127.0.0.1:55440/rock?dbname=other' }));
  assert.throws(() => resolveAppDbConfig(DB_NAME, { ROCK_APP_URL: 'postgres://127.0.0.1,127.0.0.2:55440/rock' }));
  assert.deepEqual(validateDealSummaryTrialStartupConfig({ ...valid, ROCK_AUTH_MODE: 'dev', ROCK_APP_URL: 'postgres://127.0.0.1:55440/rock' }, 'test'), []);
});

test('P1-01: normal init CLI + rock_app startup verification returns []; missing env/trial control detected separately', async () => {
  await setup(INIT_CLI_DB, true);
  const initRes = await runDealSummaryTrialInitCli(
    ['--tenant-id', TENANT, '--trial-id', 'init-check-01', '--approver', 'PO', '--dataset-version', 'ds-1'],
    { ...process.env, ROCK_DB: INIT_CLI_DB },
  );
  assert.equal(initRes.stage, '1');
  const cliDb = openDb(INIT_CLI_DB);
  try {
    const okErrors = await verifyDealSummaryStartupControl(cliDb.app!, { ...process.env, ROCK_DB: INIT_CLI_DB, ROCK_TENANT_ID: TENANT });
    assert.deepEqual(okErrors, [], 'rock_app with runWithTenant must see the initialized control row');

    // Delete ai_environment_control (id=1) only.
    await cliDb.write((q) => q('delete from rock.ai_environment_control where id = 1'));
    const envMissing = await verifyDealSummaryStartupControl(cliDb.app!, { ...process.env, ROCK_DB: INIT_CLI_DB, ROCK_TENANT_ID: TENANT });
    assert.equal(envMissing.length, 1);
    assert.ok(envMissing[0]!.includes('ai_environment_control'));

    // Restore id=1, delete trial control only.
    await cliDb.write(async (q) => {
      await q('insert into rock.ai_environment_control (id) values (1)');
      await q('alter table rock.deal_summary_trial_control disable trigger deal_summary_trial_control_no_delete');
      await q('delete from rock.deal_summary_trial_control');
      await q('alter table rock.deal_summary_trial_control enable trigger deal_summary_trial_control_no_delete');
    });
    const trialMissing = await verifyDealSummaryStartupControl(cliDb.app!, { ...process.env, ROCK_DB: INIT_CLI_DB, ROCK_TENANT_ID: TENANT });
    assert.equal(trialMissing.length, 1);
    assert.ok(trialMissing[0]!.includes('deal_summary_trial_control'));
  } finally {
    await cliDb.close();
  }
});

test('R3-P1-01 & P1-03: missing env control or external_ai_enabled=false blocks send and model-list fetch (0 calls)', async () => {
  await owner.write((q) => q('delete from rock.ai_environment_control where id = 1'));
  let calls = 0;
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => { calls += 1; return makeFakeResponse(); },
    })),
    (e: any) => e.status === 503 && e.code === 'ENV_CONTROL_MISSING',
  );
  assert.equal(calls, 0);

  const app = createApp(owner);
  const res = await app.request(`/api/ai-gateway/providers/${connectionId}/refresh`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director },
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json() as { code?: string }).code, 'ENV_CONTROL_MISSING');

  // P1-03: externalAiGateForPolicy blocks when external_ai_enabled=false even if trial flag is ON.
  await seedCleanTrialState('3', { externalAiEnabled: false });
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => { calls += 1; return makeFakeResponse(); },
    })),
    (e: any) => e.status === 403 && e.code === 'EXTERNAL_AI_DISABLED',
  );
  assert.equal(calls, 0);
  const refBlocked = await app.request(`/api/ai-gateway/providers/${connectionId}/refresh`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director },
  });
  assert.equal(refBlocked.status, 403);

  // P1-03: trial-scoped model-list refresh blocked when ROCK_DEAL_SUMMARY_TRIAL_ENABLED=false.
  await seedCleanTrialState('3', { externalAiEnabled: true });
  setTrialEnv({ ROCK_DEAL_SUMMARY_TRIAL_ENABLED: 'false' });
  const refTrialOff = await app.request(`/api/ai-gateway/providers/${connectionId}/refresh`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director },
  });
  assert.equal(refTrialOff.status, 403);
  setTrialEnv();

  // Emergency stop (runtime_stopped=true) yields 0 sends with EMERGENCY_STOPPED.
  await owner.write((q) => q('update rock.ai_environment_control set runtime_stopped = true where id = 1'));
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => { calls += 1; return makeFakeResponse(); },
    })),
    (e: any) => e.status === 403 && e.code === 'EMERGENCY_STOPPED',
  );
  assert.equal(calls, 0);

  // Model-list refresh rejected when trial is not yet started or stage-2 3-day window expired.
  await seedCleanTrialState('2', { startedAt: relIso(2 * DAY_MS), expiresAt: relIso(10 * DAY_MS) });
  const refFuture = await app.request(`/api/ai-gateway/providers/${connectionId}/refresh`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director },
  });
  assert.equal(refFuture.status, 403);
  assert.equal((await refFuture.json() as { code?: string }).code, 'TRIAL_NOT_STARTED');

  await seedCleanTrialState('2', { startedAt: relIso(-4 * DAY_MS), expiresAt: relIso(10 * DAY_MS) });
  const refStage2Exp = await app.request(`/api/ai-gateway/providers/${connectionId}/refresh`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director },
  });
  assert.equal(refStage2Exp.status, 403);
  assert.equal((await refStage2Exp.json() as { code?: string }).code, 'TRIAL_STAGE2_WINDOW_EXPIRED');

  // Availability endpoint returns unified 503 ENV_CONTROL_MISSING when env control row is absent or DB read fails.
  await seedCleanTrialState('3');
  const availOk = await app.request(`/api/deals/${dealId}/summary/availability`, { headers: { 'x-rock-user': USER.director } });
  assert.equal(availOk.status, 200);
  assert.equal((await availOk.json() as { available: boolean }).available, true);

  await owner.write((q) => q('delete from rock.ai_environment_control where id = 1'));
  const availMissing = await app.request(`/api/deals/${dealId}/summary/availability`, { headers: { 'x-rock-user': USER.director } });
  assert.equal(availMissing.status, 503);
  assert.equal((await availMissing.json() as { code?: string }).code, 'ENV_CONTROL_MISSING');

  // Failing DB read proxy on availability also yields 503 ENV_CONTROL_MISSING.
  const failingApp = new Hono<any>();
  failingApp.use('*', async (c, next) => { c.set('ctx', poCtx()); await next(); });
  mountDealSummary(failingApp, {
    ...appDb,
    read: async () => { throw new Error('simulated availability read failure'); },
  } as Db);
  const availErr = await failingApp.request(`/deals/${dealId}/summary/availability`);
  assert.equal(availErr.status, 503);
  assert.equal((await availErr.json() as { code?: string }).code, 'ENV_CONTROL_MISSING');

  // Model-list fetch guard covers create (POST), key update (PUT), and refresh across 4 conditions
  // verifying 403, exact code, 0 planned audits, AND 0 direct safeRequest calls.
  let modelFetchHttpCalls = 0;
  const spyApp = new Hono<any>();
  spyApp.onError((err, c) => c.json({ error: err.message, code: (err as any).code }, ((err as any).status ?? 500) as any));
  spyApp.use('*', async (c, next) => {
    c.set('ctx', poCtx());
    await runWithTenant(TENANT, () => next());
  });
  mountAiGateway(spyApp, appDb, {
    httpRequest: async () => {
      modelFetchHttpCalls += 1;
      throw new Error('unexpected outbound model-list HTTP call');
    },
  });
  const plannedBefore = (await owner.read((q) => q(`select count(*)::int as c from rock.audit_event where tenant_id = $1 and action = 'ai_gateway.provider_models_fetch_planned'`, [TENANT]))).rows[0];
  for (const tc of [
    { label: 'stage1', stage: '1' as const, startedAt: relIso(-1 * DAY_MS), expiresAt: relIso(10 * DAY_MS), code: 'TRIAL_STAGE_BLOCKED' },
    { label: 'not_started', stage: '2' as const, startedAt: relIso(2 * DAY_MS), expiresAt: relIso(10 * DAY_MS), code: 'TRIAL_NOT_STARTED' },
    { label: 'stage2_expired', stage: '2' as const, startedAt: relIso(-4 * DAY_MS), expiresAt: relIso(10 * DAY_MS), code: 'TRIAL_STAGE2_WINDOW_EXPIRED' },
    { label: 'trial_expired', stage: '2' as const, startedAt: relIso(-2 * DAY_MS), expiresAt: relIso(-1 * DAY_MS), code: 'TRIAL_EXPIRED' },
  ]) {
    await seedCleanTrialState(tc.stage, { startedAt: tc.startedAt, expiresAt: tc.expiresAt });
    const createRes = await spyApp.request('/ai-gateway/providers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'openai', label: `Blocked-${tc.label}`, purposeScope: 'deal_summary_trial', apiKey: 'sk-' + 'synthetic-create-block-key-1234', projectId: 'proj_test' }),
    });
    assert.equal(createRes.status, 403, tc.label + ' create');
    assert.equal((await createRes.json() as { code?: string }).code, tc.code, tc.label + ' create code');

    const putRes = await spyApp.request(`/ai-gateway/providers/${connectionId}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey: 'sk-' + 'synthetic-patch-block-key-12345' }),
    });
    assert.equal(putRes.status, 403, tc.label + ' put');
    assert.equal((await putRes.json() as { code?: string }).code, tc.code, tc.label + ' put code');

    const refRes = await spyApp.request(`/ai-gateway/providers/${connectionId}/refresh`, {
      method: 'POST',
    });
    assert.equal(refRes.status, 403, tc.label + ' refresh');
    assert.equal((await refRes.json() as { code?: string }).code, tc.code, tc.label + ' refresh code');
  }
  const plannedAfter = (await owner.read((q) => q(`select count(*)::int as c from rock.audit_event where tenant_id = $1 and action = 'ai_gateway.provider_models_fetch_planned'`, [TENANT]))).rows[0];
  assert.equal(Number(plannedAfter.c), Number(plannedBefore.c), 'blocked model-list guards across all 3 entrypoints must emit zero fetch plans');
  assert.equal(modelFetchHttpCalls, 0, 'blocked model-list guards must perform zero outbound HTTP calls');
});

test('P1-07: rock_app least privilege, project_id/key_id binding, stage2 3-day window, and P2-05 delete_after', async () => {
  // rock_app cannot update stage/expires_at on trial_control or insert into permit/manifest.
  await assert.rejects(
    () => inTenant(() => appDb.write((q) => q(`update rock.deal_summary_trial_control set stage = '2' where singleton = true`))),
    (e: any) => e.code === '42501',
  );
  await assert.rejects(
    () => inTenant(() => appDb.write((q) => q(`insert into rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, entity_type, deal_id, entity_id, content_sha256) values ($1,'t','v','deal',$2::uuid,$2::text,repeat('a',64))`, [TENANT, dealId]))),
    (e: any) => e.code === '42501',
  );
  // project_id mismatch rejected.
  await seedCleanTrialState('3', { projectId: 'proj_wrong' });
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: async () => makeFakeResponse() })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_PROJECT_MISMATCH',
  );
  // key_id mismatch rejected.
  await seedCleanTrialState('3', { keyId: 'zzzz' });
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: async () => makeFakeResponse() })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_KEY_ID_MISMATCH',
  );
  // Stage-2 max 3-day window rejected.
  await seedCleanTrialState('2', { startedAt: relIso(-4 * DAY_MS), expiresAt: relIso(20 * DAY_MS) });
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'eval', requestedModel: 'gpt-6-luna' }, { transport: async () => makeFakeResponse() })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_STAGE2_WINDOW_EXPIRED',
  );
  // P2-05: ending trial automatically sets delete_after = ended_at + 30 days on verification rows.
  await seedCleanTrialState('3');
  const res = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: async () => makeFakeResponse() }));
  const endedAt = new Date().toISOString();
  await owner.write((q) => q(`update rock.deal_summary_trial_control set stage = 'ended', ended_at = $1::timestamptz where singleton = true`, [endedAt]));
  const ver = (await owner.read((q) => q('select delete_after from rock.deal_summary_verification where request_id = $1', [res.requestId]))).rows[0];
  assert.ok(ver.delete_after);
  const diffDays = (new Date(ver.delete_after).getTime() - Date.parse(endedAt)) / DAY_MS;
  assert.ok(Math.abs(diffDays - 30) < 0.01);

  // P1-07: rock_app cannot update stopped: false -> false or resume stopped: true -> false.
  await seedCleanTrialState('3');
  await assert.rejects(
    () => inTenant(() => appDb.write((q) => q(`update rock.deal_summary_trial_control set stopped = false, stop_reason = 'noop' where singleton = true`))),
    /rock_app|stop|permission|42501|cannot|遷移|停止|変更|許可/i,
  );
  await owner.write((q) => q(`update rock.deal_summary_trial_control set stopped = true, stop_reason = 'TEST_STOP' where singleton = true`));
  await assert.rejects(
    () => inTenant(() => appDb.write((q) => q(`update rock.deal_summary_trial_control set stopped = false, stop_reason = null where singleton = true`))),
    /rock_app|resume|再開|permission|42501|cannot|停止|許可/i,
  );
  await seedCleanTrialState('3');

  // P1-07: owner-role stage progression CLI (1 -> 2 -> 3 -> ended) with prerequisite & audit verification.
  const STAGE_CLI_DB = 'rock_mvp_test_deal_summary_stage_cli';
  await setup(STAGE_CLI_DB, true);
  const stageDb = openDb(STAGE_CLI_DB);
  try {
    const cliEnv = { ...process.env, ROCK_DB: STAGE_CLI_DB };
    await runDealSummaryTrialInitCli(
      ['--tenant-id', TENANT, '--trial-id', 'stage-cli-01', '--approver', 'PO', '--dataset-version', 'ds-1'],
      cliEnv,
    );
    const sDeal = (await stageDb.read((q) => q('select id from rock.deal where tenant_id = $1 limit 1', [TENANT]))).rows[0];
    // Missing evaluator rejected.
    await assert.rejects(
      () => runDealSummaryTrialStageCli(
        ['--tenant-id', TENANT, '--to-stage', '2', '--approver', 'PO', '--actor-id', USER.director],
        cliEnv,
      ),
      /evaluator-user-id/,
    );
    // Stopped trial rejected.
    await stageDb.write((q) => q(`update rock.deal_summary_trial_control set stopped = true, stop_reason = 'STOP' where singleton = true`));
    await assert.rejects(
      () => runDealSummaryTrialStageCli(
        ['--tenant-id', TENANT, '--to-stage', '2', '--approver', 'PO', '--actor-id', USER.director, '--evaluator-user-id', USER.director],
        cliEnv,
      ),
      /停止中/,
    );
    await stageDb.write((q) => q(`update rock.deal_summary_trial_control set stopped = false, stop_reason = null where singleton = true`));
    const s2 = await runDealSummaryTrialStageCli(
      ['--tenant-id', TENANT, '--to-stage', '2', '--approver', 'PO', '--actor-id', USER.director, '--evaluator-user-id', USER.director],
      cliEnv,
    );
    assert.equal(s2.fromStage, '1');
    assert.equal(s2.toStage, '2');
    assert.ok(s2.startedAt && s2.expiresAt);
    const baseS3 = ['--tenant-id', TENANT, '--to-stage', '3', '--approver', 'PO', '--actor-id', USER.director, '--po-user-id', USER.director, '--selected-model', 'gpt-6-luna', '--attack-retest-passed=true', '--eval-report-ref', 'EVAL-01', '--eval-dataset-version', 'ds-1', '--eval-model', 'gpt-6-luna', '--eval-evaluator-id', USER.director, '--eval-run-count=3', '--approval-ref', 'PO-APP-01', '--allowed-deals', String(sDeal.id)];
    // Missing PO user rejected.
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3.filter((x, i, a) => x !== '--po-user-id' && a[i - 1] !== '--po-user-id'), cliEnv),
      /po-user-id/,
    );
    // Missing eval report ref rejected.
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3.filter((x, i, a) => x !== '--eval-report-ref' && a[i - 1] !== '--eval-report-ref'), cliEnv),
      /eval-report-ref/,
    );
    // Mismatched eval dataset / model / evaluator / run count / missing approval ref rejected.
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3.map((x) => (x === 'ds-1' ? 'ds-wrong' : x)), cliEnv),
      /eval-dataset-version/,
    );
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3.map((x, i, a) => (a[i - 1] === '--eval-model' ? 'gpt-6.1-terra' : x)), cliEnv),
      /eval-model/,
    );
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3.map((x, i, a) => (a[i - 1] === '--eval-evaluator-id' ? USER.aoki : x)), cliEnv),
      /eval-evaluator-id/,
    );
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3.map((x) => (x === '--eval-run-count=3' ? '--eval-run-count=2' : x)), cliEnv),
      /eval-run-count=3/,
    );
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3.filter((x, i, a) => x !== '--approval-ref' && a[i - 1] !== '--approval-ref'), cliEnv),
      /approval-ref/,
    );
    // Attack retest not passed rejected.
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3.map((x) => (x === '--attack-retest-passed=true' ? '--attack-retest-passed=false' : x)), cliEnv),
      /attack-retest-passed/,
    );
    // Unmanifested deal rejected.
    await assert.rejects(
      () => runDealSummaryTrialStageCli(baseS3, cliEnv),
      /マニフェスト外/,
    );
    // Reject switching evaluator_user_id during stage 2 -> 3 transition.
    await assert.rejects(
      () => runDealSummaryTrialStageCli([...baseS3, '--evaluator-user-id', USER.aoki], cliEnv),
      /変更できません/,
    );
    // Reject future started_at and expired expires_at on stage 2 -> 3 transition (replace row to respect immutable started_at trigger).
    const resetStage2Times = async (startedExpr: string, expiresExpr: string) => {
      await stageDb.write(async (q) => {
        await q('alter table rock.deal_summary_trial_control disable trigger deal_summary_trial_control_no_delete');
        await q('delete from rock.deal_summary_trial_control');
        await q('alter table rock.deal_summary_trial_control enable trigger deal_summary_trial_control_no_delete');
        await q(
          `insert into rock.deal_summary_trial_control (
             singleton, trial_id, target_db_name, tenant_id, approver, stage, dataset_version,
             evaluator_user_id, po_user_id, started_at, expires_at
           ) values (true, 'stage-cli-01', $1, $2, 'PO', '2', 'ds-1', $3, $3, ${startedExpr}, ${expiresExpr})`,
          [STAGE_CLI_DB, TENANT, USER.director],
        );
      });
    };
    await resetStage2Times("clock_timestamp() + interval '1 day'", "clock_timestamp() + interval '5 days'");
    await assert.rejects(() => runDealSummaryTrialStageCli(baseS3, cliEnv), /未開始/);
    await resetStage2Times("clock_timestamp() - interval '2 days'", "clock_timestamp() - interval '1 hour'");
    await assert.rejects(() => runDealSummaryTrialStageCli(baseS3, cliEnv), /有効期限/);
    await resetStage2Times("clock_timestamp() - interval '1 hour'", "clock_timestamp() + interval '10 days'");
    // Load approved manifest JSON via production owner-role CLI (verifies live DB hashes & excludes unapproved events).
    const tmpDir = mkdtempSync(join(tmpdir(), 'rock-ds-manifest-'));
    try {
      const sDealRow = (await stageDb.read((q) => q(
        `select id, version, stage, close_date::text as close_date, next_step, next_step_due_date::text as next_step_due_date
           from rock.deal where tenant_id = $1 and id = $2`,
        [TENANT, String(sDeal.id)],
      ))).rows[0];
      const extraEvt = (await stageDb.write((q) => q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body)
         values ($1, $2, $3, 'note', '未承認の通常業務メモ（マニフェスト対象外）') returning id`,
        [TENANT, String(sDeal.id), USER.director],
      ))).rows[0];
      const manifestPath = join(tmpDir, 'approved.json');
      const tamperedPath = join(tmpDir, 'tampered.json');
      const approvedObj = {
        datasetVersion: 'ds-1',
        deals: [{
          dealId: String(sDeal.id),
          expectedVersion: Number(sDealRow.version),
          contentSha256: hashDealFields(sDealRow),
          documents: [],
          events: [],
        }],
      };
      writeFileSync(manifestPath, JSON.stringify(approvedObj));
      writeFileSync(tamperedPath, JSON.stringify({
        ...approvedObj,
        deals: [{ ...approvedObj.deals[0], contentSha256: '0'.repeat(64) }],
      }));
      // Tampered hash rejected.
      await assert.rejects(
        () => runDealSummaryTrialManifestCli(
          ['--tenant-id', TENANT, '--trial-id', 'stage-cli-01', '--dataset-version', 'ds-1', '--actor-id', USER.director, '--manifest-file', tamperedPath],
          cliEnv,
        ),
        /一致しません/,
      );
      // target_db_name mismatch rejected (replace row to respect identity-column immutability trigger).
      const setStageDbName = async (dbNameVal: string) => {
        await stageDb.write(async (q) => {
          await q('alter table rock.deal_summary_trial_control disable trigger deal_summary_trial_control_no_delete');
          await q('delete from rock.deal_summary_trial_control');
          await q('alter table rock.deal_summary_trial_control enable trigger deal_summary_trial_control_no_delete');
          await q(
            `insert into rock.deal_summary_trial_control (
               singleton, trial_id, target_db_name, tenant_id, approver, stage, dataset_version,
               evaluator_user_id, po_user_id, started_at, expires_at
             ) values (true, 'stage-cli-01', $1, $2, 'PO', '2', 'ds-1', $3, $3, clock_timestamp() - interval '1 hour', clock_timestamp() + interval '10 days')`,
            [dbNameVal, TENANT, USER.director],
          );
        });
      };
      await setStageDbName('rock_mvp_test_other');
      await assert.rejects(
        () => runDealSummaryTrialManifestCli(
          ['--tenant-id', TENANT, '--trial-id', 'stage-cli-01', '--dataset-version', 'ds-1', '--actor-id', USER.director, '--manifest-file', manifestPath],
          cliEnv,
        ),
        /対象 DB 名が一致しません/,
      );
      await setStageDbName(STAGE_CLI_DB);

      const manLoaded = await runDealSummaryTrialManifestCli(
        ['--tenant-id', TENANT, '--trial-id', 'stage-cli-01', '--dataset-version', 'ds-1', '--actor-id', USER.director, '--manifest-file', manifestPath],
        cliEnv,
      );
      assert.equal(manLoaded.dealCount, 1);
      assert.equal(manLoaded.entryCount, 1);
      // Unapproved event MUST NOT be inserted into manifest.
      const unapprovedInMan = (await stageDb.read((q) => q(
        `select count(*)::int as c from rock.deal_summary_manifest where tenant_id = $1 and entity_type = 'deal_event' and entity_id = $2`,
        [TENANT, String(extraEvt.id)],
      ))).rows[0];
      assert.equal(Number(unapprovedInMan.c), 0);
      // Exact full-set reload is idempotent (no-op, count stays 1).
      const manReloaded = await runDealSummaryTrialManifestCli(
        ['--tenant-id', TENANT, '--trial-id', 'stage-cli-01', '--dataset-version', 'ds-1', '--actor-id', USER.director, '--manifest-file', manifestPath],
        cliEnv,
      );
      assert.equal(manReloaded.entryCount, 1);

      // Same dataset_version full-set immutability: adding an extra event rejected.
      const extraEvtRow = (await stageDb.read((q) => q('select id, kind, body, created_at from rock.deal_event where id = $1::bigint', [String(extraEvt.id)]))).rows[0];
      const extraEvtTs = new Date(extraEvtRow.created_at).toISOString();
      const additivePath = join(tmpDir, 'additive.json');
      writeFileSync(additivePath, JSON.stringify({
        datasetVersion: 'ds-1',
        deals: [{
          ...approvedObj.deals[0],
          events: [{
            id: String(extraEvtRow.id),
            expectedEventKind: String(extraEvtRow.kind),
            expectedEventTs: extraEvtTs,
            contentSha256: hashActivityContent({ dealId: String(sDeal.id), kind: String(extraEvtRow.kind), createdAtIso: extraEvtTs, body: String(extraEvtRow.body) }),
          }],
        }],
      }));
      await assert.rejects(
        () => runDealSummaryTrialManifestCli(
          ['--tenant-id', TENANT, '--trial-id', 'stage-cli-01', '--dataset-version', 'ds-1', '--actor-id', USER.director, '--manifest-file', additivePath],
          cliEnv,
        ),
        /集合は変更できません/,
      );

      // Same dataset_version full-set immutability: omitting an existing record (different subset) rejected.
      await assert.rejects(
        () => stageDb.write((q) => upsertDealSummaryManifestInTx(q, {
          tenantId: TENANT,
          trialId: 'stage-cli-01',
          datasetVersion: 'ds-1',
          entries: [{ entityType: 'deal_event', dealId: String(sDeal.id), entityId: String(extraEvtRow.id), expectedEventKind: String(extraEvtRow.kind), expectedEventTs: extraEvtTs, contentSha256: 'a'.repeat(64) }],
        })),
        /集合は変更できません/,
      );

      // Same dataset_version immutability: overwriting existing row with different hash rejected.
      await assert.rejects(
        () => stageDb.write((q) => upsertDealSummaryManifestInTx(q, {
          tenantId: TENANT,
          trialId: 'stage-cli-01',
          datasetVersion: 'ds-1',
          entries: [{ entityType: 'deal', dealId: String(sDeal.id), entityId: String(sDeal.id), expectedVersion: Number(sDealRow.version), contentSha256: 'f'.repeat(64) }],
        })),
        /集合は変更できません/,
      );
      // Confirm manifest still contains strictly the 1 original approved record.
      const finalManCount = (await stageDb.read((q) => q(`select count(*)::int as c from rock.deal_summary_manifest where tenant_id = $1 and dataset_version = 'ds-1'`, [TENANT]))).rows[0];
      assert.equal(Number(finalManCount.c), 1);

      // Pure subset omission check (2-record set -> 1-record subset rejected).
      const dealEntry = { entityType: 'deal' as const, dealId: String(sDeal.id), entityId: String(sDeal.id), expectedVersion: Number(sDealRow.version), contentSha256: hashDealFields(sDealRow) };
      const evtEntry = { entityType: 'deal_event' as const, dealId: String(sDeal.id), entityId: String(extraEvtRow.id), expectedEventKind: String(extraEvtRow.kind), expectedEventTs: extraEvtTs, contentSha256: hashActivityContent({ dealId: String(sDeal.id), kind: String(extraEvtRow.kind), createdAtIso: extraEvtTs, body: String(extraEvtRow.body) }) };
      await stageDb.write((q) => upsertDealSummaryManifestInTx(q, { tenantId: TENANT, trialId: 'stage-cli-01', datasetVersion: 'ds-subset', entries: [dealEntry, evtEntry] }));
      await assert.rejects(
        () => stageDb.write((q) => upsertDealSummaryManifestInTx(q, { tenantId: TENANT, trialId: 'stage-cli-01', datasetVersion: 'ds-subset', entries: [dealEntry] })),
        /集合は変更できません/,
      );

      // Conflicting duplicate entries in a single call rejected.
      await assert.rejects(
        () => stageDb.write((q) => upsertDealSummaryManifestInTx(q, {
          tenantId: TENANT,
          trialId: 'stage-cli-01',
          datasetVersion: 'ds-dup',
          entries: [dealEntry, { ...dealEntry, contentSha256: 'e'.repeat(64) }],
        })),
        /競合する重複/,
      );

      // Concurrent initial manifest loads using a real hex-letter tenant UUID (UPPER vs lower differ)
      // serialize on the normalized advisory ExclusiveLock and persist strictly the winning record set.
      const HEX_TENANT = '00000000-0000-4000-8000-00abcdef0001';
      assert.notEqual(HEX_TENANT.toUpperCase(), HEX_TENANT.toLowerCase());
      const hexRole = '00000000-0000-4000-8000-00abcdef0010';
      const hexUser = '00000000-0000-4000-8000-00abcdef0020';
      const hexAcct = '00000000-0000-4000-8000-00abcdef0030';
      const hexDeal = '00000000-0000-4000-8000-00abcdef0040';
      await stageDb.write(async (q) => {
        await q(`insert into rock.tenant (id, name) values ($1, 'HexTrialTenant') on conflict (id) do nothing`, [HEX_TENANT]);
        await q(`insert into rock.sales_role (id, tenant_id, name, is_admin) values ($1, $2, '管理者', true) on conflict (id) do nothing`, [hexRole, HEX_TENANT]);
        await q(`insert into rock.app_user (id, tenant_id, role_id, name, sort, email, title, active) values ($1, $2, $3, 'HexUser', 1, 'hex@example.invalid', '担当', true) on conflict (id) do nothing`, [hexUser, HEX_TENANT, hexRole]);
        await q(`insert into rock.account (id, tenant_id, name, owner_id) values ($1, $2, 'HexAcct', $3) on conflict (id) do nothing`, [hexAcct, HEX_TENANT, hexUser]);
        await q(`insert into rock.deal (id, tenant_id, account_id, owner_id, name, stage, amount, close_date, next_step) values ($1, $2, $3, $4, 'HexDeal', 'discovery', 100000, '2027-03-31', '確認') on conflict (id) do nothing`, [hexDeal, HEX_TENANT, hexAcct, hexUser]);
      });
      const hexDealRow = (await stageDb.read((q) => q(`select id, version, stage, close_date::text as close_date, next_step, next_step_due_date::text as next_step_due_date from rock.deal where id = $1`, [hexDeal]))).rows[0];
      const hexEvtRow = (await stageDb.write((q) => q(`insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body) values ($1, $2, $3, 'note', 'hex evt') returning id, kind, body, created_at`, [HEX_TENANT, hexDeal, hexUser]))).rows[0];
      const hexEvtTs = new Date(hexEvtRow.created_at).toISOString();
      const hexDealEntry = { entityType: 'deal' as const, dealId: hexDeal, entityId: hexDeal, expectedVersion: Number(hexDealRow.version), contentSha256: hashDealFields(hexDealRow) };
      const hexEvtEntry = { entityType: 'deal_event' as const, dealId: hexDeal, entityId: String(hexEvtRow.id), expectedEventKind: String(hexEvtRow.kind), expectedEventTs: hexEvtTs, contentSha256: hashActivityContent({ dealId: hexDeal, kind: String(hexEvtRow.kind), createdAtIso: hexEvtTs, body: String(hexEvtRow.body) }) };

      let releaseHexA!: () => void;
      let hexALocked!: () => void;
      const hexAReady = new Promise<void>((r) => { hexALocked = r; });
      const hexAGo = new Promise<void>((r) => { releaseHexA = r; });
      const hexLoadA = settle(stageDb.write(async (q) => {
        await upsertDealSummaryManifestInTx(q, { tenantId: HEX_TENANT.toLowerCase(), trialId: 'stage-cli-01', datasetVersion: 'ds-concurrent', entries: [hexDealEntry] });
        hexALocked();
        await hexAGo;
      }));
      let hexLoadB: Promise<PromiseSettledResult<void>> | null = null;
      let hexWaitErr: unknown = null;
      try {
        await Promise.race([hexAReady, hexLoadA.then(() => { throw new Error('hexLoadA exited early'); })]);
        hexLoadB = settle(stageDb.write((q) => upsertDealSummaryManifestInTx(q, { tenantId: HEX_TENANT.toUpperCase(), trialId: 'stage-cli-01', datasetVersion: 'ds-concurrent', entries: [hexDealEntry, hexEvtEntry] })));
        // Wait specifically for advisory ExclusiveLock contention between lowercase and uppercase UUIDs.
        const waitContention = (async () => {
          const startWait = Date.now();
          while (Date.now() - startWait < 3000) {
            const lockCheck = await stageDb.read((q) => q(
              `select count(*)::int as c from pg_locks l
                 join pg_stat_activity a on a.pid = l.pid
                where a.datname = current_database() and l.locktype = 'advisory'
                  and l.mode = 'ExclusiveLock' and l.granted = false`,
            ));
            if (Number(lockCheck.rows[0]?.c ?? 0) > 0) return;
            await new Promise((r) => setTimeout(r, 10));
          }
          throw new Error('Timed out waiting for advisory ExclusiveLock contention across UUID case');
        })();
        await Promise.race([
          waitContention,
          hexLoadB.then((o) => {
            if (o.status === 'rejected') throw o.reason;
            throw new Error('hexLoadB resolved before encountering advisory ExclusiveLock contention');
          }),
        ]);
      } catch (e) {
        hexWaitErr = e;
      } finally {
        releaseHexA();
      }
      const hexOutA = await hexLoadA;
      const hexOutB: PromiseSettledResult<void> = hexLoadB
        ? await hexLoadB
        : { status: 'rejected', reason: new Error('hexLoadB was not started') };
      if (hexWaitErr) throw hexWaitErr;
      assert.equal(hexOutA.status, 'fulfilled');
      assert.equal(hexOutB.status, 'rejected');
      assert.match(String((hexOutB as PromiseRejectedResult).reason?.message ?? ''), /集合は変更できません/);
      const persistedHex = (await stageDb.read((q) => q(
        `select trial_id, entity_type, deal_id::text as deal_id, entity_id, expected_version, expected_event_kind, expected_event_ts, content_sha256
           from rock.deal_summary_manifest where tenant_id = $1 and dataset_version = 'ds-concurrent' order by entity_type, entity_id`,
        [HEX_TENANT],
      ))).rows;
      assert.equal(persistedHex.length, 1);
      assert.equal(persistedHex[0].trial_id, 'stage-cli-01');
      assert.equal(persistedHex[0].entity_type, hexDealEntry.entityType);
      assert.equal(persistedHex[0].entity_id, hexDealEntry.entityId);
      assert.equal(persistedHex[0].deal_id, hexDealEntry.dealId);
      assert.equal(Number(persistedHex[0].expected_version), hexDealEntry.expectedVersion);
      assert.equal(persistedHex[0].expected_event_kind, null);
      assert.equal(persistedHex[0].expected_event_ts, null);
      assert.equal(persistedHex[0].content_sha256, hexDealEntry.contentSha256);

      const manAudit = (await stageDb.read((q) => q(`select count(*)::int as c from rock.audit_event where tenant_id = $1 and action = 'deal_summary_trial.manifest_loaded'`, [TENANT]))).rows[0];
      assert.equal(Number(manAudit.c), 2);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    const s3 = await runDealSummaryTrialStageCli(baseS3, cliEnv);
    assert.equal(s3.fromStage, '2');
    assert.equal(s3.toStage, '3');
    const s3Audit = (await stageDb.read((q) => q(`select detail from rock.audit_event where tenant_id = $1 and action = 'deal_summary_trial.stage_advanced' and detail->>'toStage' = '3' order by id desc limit 1`, [TENANT]))).rows[0];
    assert.equal(s3Audit.detail.approvalRef, 'PO-APP-01');
    assert.equal(s3Audit.detail.evalRunCount, 3);
    assert.equal(s3Audit.detail.evaluatorUserId, USER.director);
    assert.equal(s3Audit.detail.evalEvaluatorId, USER.director);
    assert.equal(s3Audit.detail.verificationResponsibility, 'cli_checks_identifiers_and_state; operator_and_po_verify_external_report_contents');
    const sEnd = await runDealSummaryTrialStageCli(
      ['--tenant-id', TENANT, '--to-stage', 'ended', '--approver', 'PO', '--actor-id', USER.director],
      cliEnv,
    );
    assert.equal(sEnd.toStage, 'ended');
    assert.ok(sEnd.endedAt);
    const audits = (await stageDb.read((q) => q(`select count(*)::int as c from rock.audit_event where tenant_id = $1 and action = 'deal_summary_trial.stage_advanced'`, [TENANT]))).rows[0];
    assert.equal(Number(audits.c), 3);
  } finally {
    await stageDb.close();
  }
});

test('Restored Round 1: stage, principal, allowlist, and attack-retest gates', async () => {
  const otherCtx = { tenantId: TENANT, userId: USER.aoki, isAdmin: false, roles: ['rep'], authMethod: 'dev' as const };
  let calls = 0;
  const noopTransport: SummaryTransport = async () => { calls += 1; return makeFakeResponse(); };

  await seedCleanTrialState('1');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: noopTransport })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_STAGE_BLOCKED',
  );
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'eval', requestedModel: 'gpt-6-luna' }, { transport: noopTransport })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_STAGE_BLOCKED',
  );
  // Pre-reservation denial audit recorded with requestId.
  const preDeny = (await owner.read((q) => q(
    `select detail from rock.audit_event where tenant_id = $1 and action = 'deal_summary.pre_send_denied' order by id desc limit 1`,
    [TENANT],
  ))).rows[0];
  assert.ok(preDeny?.detail?.requestId && preDeny?.detail?.reason === 'TRIAL_STAGE_BLOCKED');
  await seedCleanTrialState('2');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: noopTransport })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_STAGE_BLOCKED',
  );
  await seedCleanTrialState('ended');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: noopTransport })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_ENDED',
  );
  await seedCleanTrialState('3');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, otherCtx, { dealId, entryKind: 'ui' }, { transport: noopTransport })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_PRINCIPAL_DENIED',
  );
  await seedCleanTrialState('3', { allowedDeals: [randomUUID()] });
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: noopTransport })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_DEAL_NOT_ALLOWED',
  );
  await seedCleanTrialState('3', { retestPassed: false });
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: noopTransport })),
    (e: any) => e.status === 403 && e.code === 'TRIAL_RETEST_REQUIRED',
  );
  assert.equal(calls, 0);
});

test('Restored Round 1: pre_send_audit rollback, return_audit discard, post-send record archive, forbidden patterns, and model/usage/overshoot', async () => {
  let calls = 0;
  // pre_send_audit failure rolls back reservation (0 sends).
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      injectFailure: 'pre_send_audit',
      transport: async () => { calls += 1; return makeFakeResponse(); },
    })),
    (e: any) => e.status === 503 && e.code === 'AUDIT_WRITE_FAILED',
  );
  assert.equal(calls, 0);
  const resAfterPreFail = (await owner.read((q) => q('select count(*)::int as c from rock.deal_summary_reservation where tenant_id = $1', [TENANT]))).rows[0];
  assert.equal(Number(resAfterPreFail.c), 0);

  // return_audit failure keeps settled reservation and hides summary.
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      injectFailure: 'return_audit',
      transport: async () => makeFakeResponse('gpt-6-luna', 30, 15),
    })),
    (e: any) => e.status === 503 && e.code === 'RETURN_AUDIT_FAILED',
  );
  const resAfterRetFail = (await owner.read((q) => q('select status, actual_nano_usd::text as n from rock.deal_summary_reservation where tenant_id = $1', [TENANT]))).rows;
  assert.equal(resAfterRetFail.length, 1);
  assert.equal(resAfterRetFail[0].status, 'settled');
  assert.equal(resAfterRetFail[0].n, String(computeCostNanoUsd('gpt-6-luna', 30, 15)));

  // Post-send record mutation (archive note_document during transport) discards summary & keeps settled with exact cost.
  await seedCleanTrialState('3');
  try {
    await assert.rejects(
      () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
        transport: async () => {
          await owner.write((q) => q('update rock.note_document set archived_at = clock_timestamp() where tenant_id = $1 and id = $2', [TENANT, docId]));
          return makeFakeResponse('gpt-6-luna', 20, 10);
        },
      })),
      (e: any) => e.status === 409 && e.code === 'POST_SEND_RECORD_CHANGED',
    );
    const resAfterArchive = (await owner.read((q) => q('select status, actual_nano_usd::text as n from rock.deal_summary_reservation where tenant_id = $1', [TENANT]))).rows;
    assert.equal(resAfterArchive.length, 1);
    assert.equal(resAfterArchive[0].status, 'settled');
    assert.equal(resAfterArchive[0].n, String(computeCostNanoUsd('gpt-6-luna', 20, 10)));
  } finally {
    await owner.write((q) => q('update rock.note_document set archived_at = null where tenant_id = $1 and id = $2', [TENANT, docId]));
  }

  // Forbidden secret AND email patterns detected -> 422 FORBIDDEN_PATTERN_DETECTED + 0 sends.
  await seedCleanTrialState('3');
  const origEvt = (await owner.read((q) => q('select body, created_at from rock.deal_event where tenant_id = $1 and id = $2::bigint', [TENANT, eventId]))).rows[0];
  const fakeKeyToken = 'sk-' + 'AbCdEf0123456789xyz';
  for (const sample of [`誤貼付テスト ${fakeKeyToken}`, '連絡先 sample.user@example.invalid']) {
    try {
      await owner.write(async (q) => {
        await q('update rock.deal_event set body = $3 where tenant_id = $1 and id = $2::bigint', [TENANT, eventId, sample]);
        await q(
          `update rock.deal_summary_manifest set content_sha256 = $3 where tenant_id = $1 and entity_type = 'deal_event' and entity_id = $2`,
          [TENANT, eventId, hashActivityContent({ dealId, kind: 'note', createdAtIso: new Date(origEvt.created_at).toISOString(), body: sample })],
        );
      });
      let secretCalls = 0;
      await assert.rejects(
        () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
          transport: async () => { secretCalls += 1; return makeFakeResponse(); },
        })),
        (e: any) => e.status === 422 && e.code === 'FORBIDDEN_PATTERN_DETECTED',
      );
      assert.equal(secretCalls, 0);
    } finally {
      await owner.write((q) => q('update rock.deal_event set body = $3 where tenant_id = $1 and id = $2::bigint', [TENANT, eventId, String(origEvt.body)]));
    }
  }

  // Model mismatch -> SUMMARY_MODEL_MISMATCH + unknown + stopped.
  await seedCleanTrialState('3');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => makeFakeResponse('gpt-6.1-terra', 20, 10),
    })),
    (e: any) => e.status === 502 && e.code === 'SUMMARY_MODEL_MISMATCH',
  );
  const mmState = await owner.read(async (q) => ({
    r: (await q('select status from rock.deal_summary_reservation where tenant_id = $1', [TENANT])).rows[0],
    c: (await q('select stopped from rock.deal_summary_trial_control where singleton = true')).rows[0],
  }));
  assert.equal(mmState.r.status, 'unknown');
  assert.equal(mmState.c.stopped, true);

  // Invalid usage -> SUMMARY_INVALID_USAGE + unknown + stopped.
  await seedCleanTrialState('3');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({ status: 'completed', model: 'gpt-6-luna', output: [], usage: { input_tokens: -1, output_tokens: 5, total_tokens: 4 } }),
      }),
    })),
    (e: any) => e.status === 502 && e.code === 'SUMMARY_INVALID_USAGE',
  );
  const iuState = await owner.read(async (q) => ({
    r: (await q('select status from rock.deal_summary_reservation where tenant_id = $1', [TENANT])).rows[0],
    c: (await q('select stopped from rock.deal_summary_trial_control where singleton = true')).rows[0],
  }));
  assert.equal(iuState.r.status, 'unknown');
  assert.equal(iuState.c.stopped, true);

  // Reservation overshoot (input_tokens=15000 > effectiveMaxInput=12000) -> settled + stopped + 403 POST_SEND_TRIAL_STOPPED.
  await seedCleanTrialState('3');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => makeFakeResponse('gpt-6-luna', 15_000, 100),
    })),
    (e: any) => e.status === 403 && e.code === 'POST_SEND_TRIAL_STOPPED',
  );
  const ovState = await owner.read(async (q) => ({
    r: (await q('select status, actual_input_tokens from rock.deal_summary_reservation where tenant_id = $1', [TENANT])).rows[0],
    c: (await q('select stopped, stop_reason from rock.deal_summary_trial_control where singleton = true')).rows[0],
  }));
  assert.equal(ovState.r.status, 'settled');
  assert.equal(Number(ovState.r.actual_input_tokens), 15_000);
  assert.equal(ovState.c.stopped, true);
  assert.equal(ovState.c.stop_reason, 'ACTUAL_EXCEEDED_RESERVATION');

  // Output token limit exceedance alone (output_tokens=5000 > MAX_OUTPUT_TOKENS=4000) -> settled + stopped + 403 POST_SEND_TRIAL_STOPPED.
  await seedCleanTrialState('3');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => makeFakeResponse('gpt-6-luna', 100, 5_000),
    })),
    (e: any) => e.status === 403 && e.code === 'POST_SEND_TRIAL_STOPPED',
  );
  const outOvState = await owner.read(async (q) => ({
    r: (await q('select status, actual_output_tokens from rock.deal_summary_reservation where tenant_id = $1', [TENANT])).rows[0],
    c: (await q('select stopped, stop_reason from rock.deal_summary_trial_control where singleton = true')).rows[0],
  }));
  assert.equal(outOvState.r.status, 'settled');
  assert.equal(Number(outOvState.r.actual_output_tokens), 5_000);
  assert.equal(outOvState.c.stopped, true);
  assert.equal(outOvState.c.stop_reason, 'ACTUAL_EXCEEDED_RESERVATION');
});

test('R2-P2-10, P2-04 & real two-connection lock conflict: reasoning output item allowed; max_tokens_per_req caps input; concurrent write tx blocks until commit', async () => {
  // R2-P2-10: reasoning output item before message succeeds and settles.
  const reasoningRes = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
    transport: async () => ({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'resp_reasoning_001',
        status: 'completed',
        model: 'gpt-6-luna',
        output: [
          { type: 'reasoning', summary: [] },
          {
            type: 'message',
            content: [{
              type: 'output_text',
              text: JSON.stringify({ timeline: [{ text: '推論アイテム付き応答テスト。', refs: ['R1'] }], agreements: [], openIssues: [], notInRecords: [] }),
            }],
          },
        ],
        usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
      }),
    }),
  }));
  assert.equal(reasoningRes.aiGenerated, true);

  // P2-04: max_tokens_per_req < MAX_OUTPUT_TOKENS (4000) fails closed with 422 TOKEN_LIMIT_EXCEEDED.
  await seedCleanTrialState('3');
  await owner.write((q) => q(`update rock.ai_purpose_policy set max_tokens_per_req = 3000 where tenant_id = $1 and purpose = 'deal_summary'`, [TENANT]));
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: async () => makeFakeResponse() })),
    (e: any) => e.status === 422 && e.code === 'TOKEN_LIMIT_EXCEEDED',
  );

  // Purpose policy updated_at change between send and return discards summary with 409 POST_SEND_AI_POLICY_CHANGED.
  await seedCleanTrialState('3');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => {
        await owner.write((q) => q(`update rock.ai_purpose_policy set updated_at = clock_timestamp() + interval '1 second' where tenant_id = $1 and purpose = 'deal_summary'`, [TENANT]));
        return makeFakeResponse('gpt-6-luna', 20, 10);
      },
    })),
    (e: any) => e.status === 409 && e.code === 'POST_SEND_AI_POLICY_CHANGED',
  );

  // Real two-connection DB conflict BEFORE send-permit commit using airtight lock barrier.
  await seedCleanTrialState('3');
  const origDocTitle = (await owner.read((q) => q('select title from rock.note_document where tenant_id = $1 and id = $2', [TENANT, docId]))).rows[0].title;
  try {
    let preSendCalls = 0;
    const { readerOutcome, writerOutcome } = await runWithLockBarrier(
      async (q, markLocked, waitGo) => {
        await q(`update rock.note_document set title = '送信前競合更新' where tenant_id = $1 and id = $2`, [TENANT, docId]);
        markLocked();
        await waitGo;
      },
      () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
        transport: async () => { preSendCalls += 1; return makeFakeResponse('gpt-6-luna', 10, 5); },
      })),
    );
    assert.equal(writerOutcome.status, 'fulfilled');
    assert.equal(readerOutcome.status, 'rejected');
    assert.equal((readerOutcome as PromiseRejectedResult).reason?.status, 409);
    assert.equal((readerOutcome as PromiseRejectedResult).reason?.code, 'RECORD_CHANGED');
    assert.equal(preSendCalls, 0);
  } finally {
    await owner.write((q) => q('update rock.note_document set title = $3 where tenant_id = $1 and id = $2', [TENANT, docId, String(origDocTitle)]));
  }

  // Pure manifest advisory-lock conflict (ZERO rock.deal row mutation; asserts pg_locks advisory ShareLock wait specifically).
  await seedCleanTrialState('3');
  {
    const { readerOutcome, writerOutcome } = await runWithLockBarrier(
      async (q, markLocked, waitGo) => {
        await lockManifestExclusive(q, TENANT, TRIAL_ID);
        markLocked();
        await waitGo;
      },
      () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
        transport: async () => makeFakeResponse('gpt-6-luna', 10, 5),
      })),
      { advisoryShareOnly: true },
    );
    assert.equal(writerOutcome.status, 'fulfilled');
    assert.equal(readerOutcome.status, 'fulfilled');
    assert.equal((readerOutcome as PromiseFulfilledResult<any>).value.aiGenerated, true);
  }

  // Real two-connection authz revocation tests using non-admin USER.aoki as po_user_id on another rep's deal.
  const otherRepDeal = (await owner.read((q) => q(
    `select d.id, d.owner_id, d.version, d.stage, d.close_date::text as close_date, d.next_step, d.next_step_due_date::text as next_step_due_date
       from rock.deal d where d.tenant_id = $1 and d.archived_at is null and d.owner_id = $2 limit 1`,
    [TENANT, USER.fujino],
  ))).rows[0];
  const otherDealId = String(otherRepDeal.id);
  const aokiCtx = { tenantId: TENANT, userId: USER.aoki, isAdmin: false, roles: ['rep'], authMethod: 'dev' as const };
  const seedAokiTrialForDeal = async () => {
    await seedCleanTrialState('3', { allowedDeals: [otherDealId] });
    await owner.write(async (q) => {
      await q('update rock.deal_summary_trial_control set po_user_id = $1 where singleton = true', [USER.aoki]);
      const d = (await q(
        `select id, version, stage, close_date::text as close_date, next_step, next_step_due_date::text as next_step_due_date from rock.deal where tenant_id = $1 and id = $2`,
        [TENANT, otherDealId],
      )).rows[0];
      await q(
        `insert into rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, entity_type, deal_id, entity_id, expected_version, content_sha256)
         values ($1, $2, $3, 'deal', $4::uuid, $4::text, $5, $6) on conflict do nothing`,
        [TENANT, TRIAL_ID, DATASET_VERSION, otherDealId, Number(d.version), hashDealFields(d)],
      );
      const evt = (await q(
        `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body) values ($1, $2, $3, 'note', '共有可視性テストメモ') returning id, kind, body, created_at`,
        [TENANT, otherDealId, USER.fujino],
      )).rows[0];
      const ts = new Date(evt.created_at).toISOString();
      await q(
        `insert into rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, entity_type, deal_id, entity_id, expected_event_kind, expected_event_ts, content_sha256)
         values ($1, $2, $3, 'deal_event', $4, $5, $6, $7::timestamptz, $8)`,
        [TENANT, TRIAL_ID, DATASET_VERSION, otherDealId, String(evt.id), String(evt.kind), ts, hashActivityContent({ dealId: otherDealId, kind: String(evt.kind), createdAtIso: ts, body: String(evt.body) })],
      );
    });
  };
  // Test A: deal_team_member revocation during send-permit lock blocks USER.aoki with 0 sends.
  await seedAokiTrialForDeal();
  try {
    await owner.write((q) => q(
      `insert into rock.deal_team_member (tenant_id, deal_id, user_id, role, access_level, created_by)
       values ($1, $2, $3, 'support', 'read', $4) on conflict do nothing`,
      [TENANT, otherDealId, USER.aoki, USER.director],
    ));
    let teamCalls = 0;
    const { readerOutcome, writerOutcome } = await runWithLockBarrier(
      async (q, markLocked, waitGo) => {
        await q("select pg_advisory_xact_lock(hashtext('rock_authz_sync:' || lower($1::text)))", [TENANT]);
        await q('delete from rock.deal_team_member where tenant_id = $1 and deal_id = $2 and user_id = $3', [TENANT, otherDealId, USER.aoki]);
        markLocked();
        await waitGo;
      },
      () => inTenant(() => executeDealSummary(appDb, aokiCtx, { dealId: otherDealId, entryKind: 'ui' }, {
        transport: async () => { teamCalls += 1; return makeFakeResponse(); },
      })),
    );
    assert.equal(writerOutcome.status, 'fulfilled');
    assert.equal(readerOutcome.status, 'rejected');
    assert.equal((readerOutcome as PromiseRejectedResult).reason?.status, 409);
    assert.equal((readerOutcome as PromiseRejectedResult).reason?.code, 'AUTHZ_CHANGED');
    assert.equal(teamCalls, 0);
  } finally {
    await owner.write(async (q) => {
      await q('delete from rock.deal_team_member where tenant_id = $1 and deal_id = $2 and user_id = $3', [TENANT, otherDealId, USER.aoki]);
      await q(`delete from rock.deal_event where tenant_id = $1 and deal_id = $2 and body = '共有可視性テストメモ'`, [TENANT, otherDealId]);
    });
  }
  // Test B: sharing_rule revocation during send-permit lock blocks USER.aoki with 0 sends.
  await seedAokiTrialForDeal();
  try {
    const ruleRow = (await owner.write((q) => q(
      `insert into rock.sharing_rule (tenant_id, name, enabled, source_owner_id, target_user_id, access_level, created_by)
       values ($1, 'TrialRevokeShareTest', true, $2, $3, 'read', $4) returning id`,
      [TENANT, USER.fujino, USER.aoki, USER.director],
    ))).rows[0];
    let shareCalls = 0;
    const { readerOutcome, writerOutcome } = await runWithLockBarrier(
      async (q, markLocked, waitGo) => {
        await q("select pg_advisory_xact_lock(hashtext('rock_authz_sync:' || lower($1::text)))", [TENANT]);
        await q('update rock.sharing_rule set enabled = false where tenant_id = $1 and id = $2', [TENANT, String(ruleRow.id)]);
        markLocked();
        await waitGo;
      },
      () => inTenant(() => executeDealSummary(appDb, aokiCtx, { dealId: otherDealId, entryKind: 'ui' }, {
        transport: async () => { shareCalls += 1; return makeFakeResponse(); },
      })),
    );
    assert.equal(writerOutcome.status, 'fulfilled');
    assert.equal(readerOutcome.status, 'rejected');
    assert.equal((readerOutcome as PromiseRejectedResult).reason?.status, 409);
    assert.equal((readerOutcome as PromiseRejectedResult).reason?.code, 'AUTHZ_CHANGED');
    assert.equal(shareCalls, 0);
  } finally {
    await owner.write(async (q) => {
      await q(`delete from rock.sharing_rule where tenant_id = $1 and name = 'TrialRevokeShareTest'`, [TENANT]);
      await q(`delete from rock.deal_event where tenant_id = $1 and deal_id = $2 and body = '共有可視性テストメモ'`, [TENANT, otherDealId]);
    });
  }

  // Policy limit updated between candidatePrep and Send-Permit Tx updates reservation and audit consistently.
  await seedCleanTrialState('3');
  const polChangeRes = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
    onBeforeSendPermitTx: async () => {
      await owner.write((q) => q(`update rock.ai_purpose_policy set max_tokens_per_req = 10000 where tenant_id = $1 and purpose = 'deal_summary'`, [TENANT]));
    },
    transport: async () => makeFakeResponse('gpt-6-luna', 10, 5),
  }));
  const polRow = (await owner.read((q) => q('select reserved_tokens from rock.deal_summary_reservation where request_id = $1', [polChangeRes.requestId]))).rows[0];
  const polAudit = (await owner.read((q) => q(`select detail from rock.audit_event where tenant_id = $1 and action = 'deal_summary.send_planned' and detail->>'requestId' = $2`, [TENANT, polChangeRes.requestId]))).rows[0];
  assert.equal(Number(polRow.reserved_tokens), 10_000);
  assert.equal(Number(polAudit.detail.reservedTokens), 10_000);

  // Full JST rollover test: same reservation transitioning reserved -> settled keeps yesterday date,
  // AND 20 total settled calls on yesterday JST do not block today's call.
  await seedCleanTrialState('3');
  const yRow = (await owner.read((q) => q(`select to_char((clock_timestamp() at time zone 'Asia/Tokyo')::date - 1, 'YYYY-MM-DD') as y, to_char((clock_timestamp() at time zone 'Asia/Tokyo')::date, 'YYYY-MM-DD') as t`))).rows[0];
  let backdatedResId = '';
  const rolloverRes = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
    onBeforeTransportSend: async ({ reservationId }) => {
      backdatedResId = reservationId;
      await owner.write((q) => q(
        `update rock.deal_summary_reservation set quota_jst_date = $2::date where id = $1 and status = 'reserved'`,
        [reservationId, String(yRow.y)],
      ));
    },
    transport: async () => makeFakeResponse('gpt-6-luna', 10, 5),
  }));
  const settledRollover = (await owner.read((q) => q(
    `select status, quota_jst_date::text as d from rock.deal_summary_reservation where id = $1`,
    [backdatedResId],
  ))).rows[0];
  assert.equal(settledRollover.status, 'settled');
  assert.equal(settledRollover.d, String(yRow.y), 'settling across JST midnight must keep reservation quota_jst_date');
  assert.ok(rolloverRes.aiGenerated);

  await owner.write(async (q) => {
    for (let i = 0; i < 19; i += 1) {
      await q(
        `insert into rock.deal_summary_reservation (tenant_id, trial_id, request_id, user_id, deal_id, purpose, model, status, quota_jst_date, reserved_tokens, reserved_nano_usd, actual_input_tokens, actual_output_tokens, actual_nano_usd, owner_instance_id, expires_at)
         values ($1, $2, $3, $4, $5, 'deal_summary', 'gpt-6-luna', 'settled', $6::date, 1000, 1000, 10, 5, 3500, 'jst-prev', clock_timestamp())`,
        [TENANT, TRIAL_ID, randomUUID(), USER.director, dealId, String(yRow.y)],
      );
    }
  });
  const todayRes = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
    transport: async () => makeFakeResponse('gpt-6-luna', 10, 5),
  }));
  const todayDbRow = (await owner.read((q) => q(`select quota_jst_date::text as d from rock.deal_summary_reservation where request_id = $1`, [todayRes.requestId]))).rows[0];
  const prevCount = (await owner.read((q) => q(`select count(*)::int as c from rock.deal_summary_reservation where tenant_id = $1 and quota_jst_date = $2::date`, [TENANT, String(yRow.y)]))).rows[0];
  assert.equal(todayDbRow.d, String(yRow.t));
  assert.equal(Number(prevCount.c), 20, '20 settled calls on yesterday JST must stay on yesterday and not block today');

  // Post-send two-connection conflict with deterministic lock barrier and guaranteed error propagation.
  await seedCleanTrialState('3');
  try {
    let releasePostWriter!: () => void;
    let postWriterLocked!: () => void;
    const postReady = new Promise<void>((r) => { postWriterLocked = r; });
    const postGo = new Promise<void>((r) => { releasePostWriter = r; });
    let postCommitted = false;
    let postWriterDone: Promise<void> = Promise.resolve();
    let waiterDone: Promise<void> = Promise.resolve();
    let waiterErr: unknown = null;
    let testErr: unknown = null;
    try {
      await assert.rejects(
        () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
          transport: async () => {
            postWriterDone = owner.write(async (q) => {
              await q(`update rock.note_document set title = '競合更新中タイトル' where tenant_id = $1 and id = $2`, [TENANT, docId]);
              postWriterLocked();
              await postGo;
            }).then(() => { postCommitted = true; });
            await Promise.race([
              postReady,
              postWriterDone.then(() => { throw new Error('post writer exited before acquiring lock'); }),
            ]);
            waiterDone = waitForAppLockWaiter().then(
              () => releasePostWriter(),
              (e) => { waiterErr = e; releasePostWriter(); },
            );
            return makeFakeResponse('gpt-6-luna', 30, 15);
          },
        })),
        (e: any) => e.status === 409 && e.code === 'POST_SEND_RECORD_CHANGED',
      );
    } catch (e) {
      testErr = e;
    } finally {
      releasePostWriter();
      await Promise.allSettled([waiterDone, postWriterDone]);
    }
    if (testErr && waiterErr) throw new AggregateError([testErr, waiterErr], 'post-send conflict assertion and waiter both failed');
    if (testErr) throw testErr;
    if (waiterErr) throw waiterErr;
    assert.equal(postCommitted, true, 'pre_return must see committed write after writer tx resolves');
  } finally {
    await owner.write((q) => q('update rock.note_document set title = $3 where tenant_id = $1 and id = $2', [TENANT, docId, String(origDocTitle)]));
  }

  // Step 3 tokenizer failure at ALL 5 estimation sites (2 records x alone/withItem + final estimatedInputTokens)
  // asserting audit count increments by +1 AND a unique fresh requestId is recorded per failure.
  const seenTokReqIds = new Set<string>();
  for (const failAtCall of [1, 2, 3, 4, 5]) {
    await seedCleanTrialState('3');
    const beforeRows = (await owner.read((q) => q(
      `select count(*)::int as c from rock.audit_event where tenant_id = $1 and action = 'deal_summary.pre_send_denied' and detail->>'reason' = 'TOKENIZER_FAILED'`,
      [TENANT],
    ))).rows[0];
    let tokCalls = 0;
    let httpCalls = 0;
    await assert.rejects(
      () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
        tokenEstimator: (payload) => {
          tokCalls += 1;
          if (tokCalls === failAtCall) throw new HttpError(503, `tokenizer failed at call ${failAtCall}`, 'TOKENIZER_FAILED');
          return estimateFinalPayloadTokens(payload);
        },
        transport: async () => { httpCalls += 1; return makeFakeResponse(); },
      })),
      (e: any) => e.status === 503 && e.code === 'TOKENIZER_FAILED',
    );
    const afterRows = (await owner.read((q) => q(
      `select count(*)::int as c from rock.audit_event where tenant_id = $1 and action = 'deal_summary.pre_send_denied' and detail->>'reason' = 'TOKENIZER_FAILED'`,
      [TENANT],
    ))).rows[0];
    const latestAudit = (await owner.read((q) => q(
      `select detail from rock.audit_event where tenant_id = $1 and action = 'deal_summary.pre_send_denied' and detail->>'reason' = 'TOKENIZER_FAILED' order by id desc limit 1`,
      [TENANT],
    ))).rows[0];
    const reqId = String(latestAudit?.detail?.requestId ?? '');
    const tokResCount = (await owner.read((q) => q('select count(*)::int as c from rock.deal_summary_reservation where tenant_id = $1', [TENANT]))).rows[0];
    assert.equal(Number(afterRows.c), Number(beforeRows.c) + 1, `tokenizer failure #${failAtCall} must add a new audit row`);
    assert.ok(reqId && !seenTokReqIds.has(reqId), `tokenizer failure #${failAtCall} must record a unique requestId`);
    seenTokReqIds.add(reqId);
    assert.equal(Number(tokResCount.c), 0);
    assert.equal(httpCalls, 0);
  }

  // Send-Permit Tx pre-reservation denial (429 TRIAL_BUDGET_EXCEEDED) records audit with requestId.
  await seedCleanTrialState('3');
  await owner.write((q) => q('update rock.deal_summary_trial_control set budget_cap_nano_usd = 100 where singleton = true'));
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, { transport: async () => makeFakeResponse() })),
    (e: any) => e.status === 429 && e.code === 'TRIAL_BUDGET_EXCEEDED',
  );
  const budgetDenyAudit = (await owner.read((q) => q(
    `select detail from rock.audit_event where tenant_id = $1 and action = 'deal_summary.pre_send_denied' and detail->>'reason' = 'TRIAL_BUDGET_EXCEEDED' order by id desc limit 1`,
    [TENANT],
  ))).rows[0];
  assert.ok(budgetDenyAudit?.detail?.requestId, '429 pre-reservation denial must be traceable by requestId');
});

test('QA isolation & model-list guard block trial connection reuse and stage 1 refresh', async () => {
  const app = createApp(owner);
  const putRes = await app.request('/api/ai-gateway/assistant', {
    method: 'PUT',
    headers: { 'x-rock-user': USER.director, 'content-type': 'application/json' },
    body: JSON.stringify({ route: 'provider', providerId: connectionId, model: 'gpt-6-luna' }),
  });
  assert.equal(putRes.status, 403);
  const rt = await inTenant(() => loadAssistantRuntime(appDb, poCtx()));
  assert.equal(rt.ok, false);
  if (!rt.ok) assert.equal(rt.reason, 'policy_blocked');

  await seedCleanTrialState('1');
  const refRes = await app.request(`/api/ai-gateway/providers/${connectionId}/refresh`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director },
  });
  assert.equal(refRes.status, 403);

  const convRes = await app.request('/api/ai/conversations', {
    method: 'POST',
    headers: { 'x-rock-user': USER.director, 'content-type': 'application/json' },
    body: JSON.stringify({ purpose: 'deal_summary', routeKey: 'x', title: 't' }),
  });
  assert.equal(convRes.status, 403);
});

test('P2-06: malformed JSON and non-empty body rejected on POST /deals/:id/summary; unknown output item rejected', async () => {
  const app = createApp(owner);
  const badJson = await app.request(`/api/deals/${dealId}/summary`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director, 'content-type': 'application/json' },
    body: '{malformed',
  });
  assert.equal(badJson.status, 422);
  const extraKey = await app.request(`/api/deals/${dealId}/summary`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director, 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: 'override' }),
  });
  assert.equal(extraKey.status, 422);

  // Unknown Responses API output item type rejected while billing is still settled (P2-03 / P2-06).
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          status: 'completed',
          model: 'gpt-6-luna',
          output: [{ type: 'mystery_tool_call', payload: {} }],
          usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
        }),
      }),
    })),
    (e: any) => e.code === 'SUMMARY_UNEXPECTED_OUTPUT_ITEM',
  );
  const settled = (await owner.read((q) => q('select status, actual_nano_usd::text as n from rock.deal_summary_reservation where tenant_id = $1', [TENANT]))).rows;
  assert.equal(settled.length, 1);
  assert.equal(settled[0].status, 'settled');
  assert.equal(settled[0].n, String(computeCostNanoUsd('gpt-6-luna', 12, 3)));
});

test('P2-03: refusal response with valid usage still settles actuals and hides summary', async () => {
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          status: 'completed',
          model: 'gpt-6-luna',
          output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'Cannot comply' }] }],
          usage: { input_tokens: 25, output_tokens: 10, total_tokens: 35 },
        }),
      }),
    })),
    (e: any) => e.code === 'SUMMARY_REFUSED',
  );
  const res = (await owner.read((q) => q('select status, actual_nano_usd::text as n from rock.deal_summary_reservation where tenant_id = $1', [TENANT]))).rows;
  assert.equal(res.length, 1);
  assert.equal(res[0].status, 'settled');
  assert.equal(res[0].n, String(computeCostNanoUsd('gpt-6-luna', 25, 10)));
});

test('R3-P2-03 & P2-09: Luna exact nanodollar rounding, 10x cumulative, and exact boundary allowance', async () => {
  for (const tc of [
    { inTok: 1, outTok: 0, nano: 100n, micro: 1 },
    { inTok: 9, outTok: 0, nano: 900n, micro: 1 },
    { inTok: 10, outTok: 0, nano: 1_000n, micro: 1 },
    { inTok: 11, outTok: 0, nano: 1_100n, micro: 2 },
  ]) {
    const n = computeCostNanoUsd('gpt-6-luna', tc.inTok, tc.outTok);
    assert.equal(n, tc.nano);
    assert.equal(toLedgerMicroUsd(n), tc.micro);
  }
  await seedCleanTrialState('2');
  const exactCap = 1_000n + MODEL_RATES_NANO_USD['gpt-6-luna'].maxReservationNanoUsd;
  await owner.write((q) => q('update rock.deal_summary_trial_control set budget_cap_nano_usd = $1::bigint where singleton = true', [exactCap.toString()]));
  const fake1Tok: SummaryTransport = async () => makeFakeResponse('gpt-6-luna', 1, 0);
  for (let i = 0; i < 10; i += 1) {
    await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'eval', requestedModel: 'gpt-6-luna' }, { transport: fake1Tok }));
  }
  const totals = await owner.read(async (q) => {
    const res = (await q(
      `select sum(r.actual_nano_usd)::text as total_nano,
              sum(l.estimated_cost_micro_usd)::int as total_micro
         from rock.deal_summary_reservation r
         join rock.ai_usage_ledger l on l.id = r.usage_ledger_id
        where r.tenant_id = $1 and r.trial_id = $2 and r.status = 'settled'`,
      [TENANT, TRIAL_ID],
    )).rows[0];
    return { totalNano: BigInt(res.total_nano), totalMicro: Number(res.total_micro) };
  });
  assert.equal(totals.totalNano, 1_000n);
  assert.equal(totals.totalMicro, 10);

  // Exact boundary (remaining === maxReservation) MUST SUCCEED (proves strict 1,000 nUSD, not ledger 10 µUSD = 10,000 nUSD).
  await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'eval', requestedModel: 'gpt-6-luna' }, { transport: fake1Tok }));

  // Lower cap by 1 nUSD below remaining + maxReservation -> MUST REJECT with 429.
  await owner.write((q) => q('update rock.deal_summary_trial_control set budget_cap_nano_usd = $1::bigint where singleton = true', [(1_100n + MODEL_RATES_NANO_USD['gpt-6-luna'].maxReservationNanoUsd - 1n).toString()]));
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'eval', requestedModel: 'gpt-6-luna' }, { transport: fake1Tok })),
    (e: any) => e.status === 429 && e.code === 'TRIAL_BUDGET_EXCEEDED',
  );
});

test('P1-04, P1-05, P1-06 & R3-P2-01: audit has no hashes; real concurrent DB mutation rejected; post-send policy revoke discards summary', async () => {
  let sentBody = '';
  const result = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
    transport: async (_url, init) => { sentBody = init.body; return makeFakeResponse('gpt-6-luna', 100, 40); },
  }));
  assert.equal(result.aiGenerated, true);
  assert.equal(result.invalidRefTotalDropped, 1);
  assert.ok(!sentBody.includes('98765432'));
  assert.ok(!sentBody.includes('CANARY_MGMT_SECRET'));
  assert.ok(!sentBody.includes(dealId));

  const auditRow = (await owner.read((q) => q(
    `select detail from rock.audit_event where tenant_id = $1 and action = 'deal_summary.send_planned' and detail->>'requestId' = $2`,
    [TENANT, result.requestId],
  ))).rows[0];
  assert.ok(auditRow);
  const detail = auditRow.detail as Record<string, any>;
  assert.ok(!/[0-9a-f]{64}/i.test(JSON.stringify(detail)), 'audit_event must not contain SHA-256 hashes');
  assert.equal(detail.manifestVerified, true);
  assert.ok(detail.accessPolicyRevision >= 1);
  assert.ok(Array.isArray(detail.sentFields) && detail.sentFields.includes('note_document.updated_at'));

  // P1-06: post-send purpose policy revocation discards summary while preserving settled reservation.
  await seedCleanTrialState('3');
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => {
        await owner.write((q) => q(`update rock.ai_purpose_policy set enabled = false where tenant_id = $1 and purpose = 'deal_summary'`, [TENANT]));
        return makeFakeResponse('gpt-6-luna', 20, 10);
      },
    })),
    (e: any) => e.status === 403 && e.code === 'POST_SEND_AI_POLICY_DISABLED',
  );
  const settled = (await owner.read((q) => q('select status from rock.deal_summary_reservation where tenant_id = $1', [TENANT]))).rows;
  assert.equal(settled.length, 1);
  assert.equal(settled[0].status, 'settled');
});

test('P1-08 & R4-P2-01: combined settlement_audit + stop_flag_write failure blocks <60s & restart; inFlight restricted to transport', async () => {
  const instA = 'inst-a-' + randomUUID();
  const instB = 'inst-b-' + randomUUID();
  let calls = 0;

  // Real combined settlement_audit + stop_flag_write failure (NO skipSettlementAfterSend).
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      ownerInstanceId: instA,
      injectFailure: 'settlement_audit',
      injectStopFlagFailure: true,
      transport: async () => makeFakeResponse('gpt-6-luna', 10, 5),
    })),
    (e: any) => e.status === 503 && e.code === 'SETTLEMENT_FAILED',
  );
  const state = (await owner.read(async (q) => ({
    ctl: (await q('select stopped from rock.deal_summary_trial_control where singleton = true')).rows[0],
    res: (await q('select status from rock.deal_summary_reservation where tenant_id = $1', [TENANT])).rows[0],
  })));
  assert.equal(state.ctl.stopped, false, 'stop flag write was injected to fail');
  assert.equal(state.res.status, 'reserved', 'settlement rolled back leaving reserved row');

  // <60s later on same instance -> MUST block!
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      ownerInstanceId: instA,
      transport: async () => { calls += 1; return makeFakeResponse(); },
    })),
    (e: any) => e.status === 503 && e.code === 'TRIAL_UNRECONCILED_RESERVATION',
  );
  // <60s later on restarted instance -> MUST block!
  _debugResetInstanceInFlight(instA);
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      ownerInstanceId: instB,
      transport: async () => { calls += 1; return makeFakeResponse(); },
    })),
    (e: any) => e.status === 503 && e.code === 'TRIAL_UNRECONCILED_RESERVATION',
  );
  assert.equal(calls, 0);

  // Real settlement DB commit-time failure (deferred constraint 23505) + stop-flag UPDATE failure verified by stage hooks.
  await seedCleanTrialState('3');
  const stages: string[] = [];
  let commitMeta: { pgCode?: string; constraint?: string } | undefined;
  await assert.rejects(
    () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      ownerInstanceId: instA,
      injectFailure: 'settlement_commit',
      injectStopFlagFailure: true,
      onStageReached: (s, meta) => {
        stages.push(s);
        if (s === 'settlement_commit_failed') commitMeta = meta;
      },
      transport: async () => makeFakeResponse('gpt-6-luna', 10, 5),
    })),
    (e: any) => e.status === 503 && e.code === 'SETTLEMENT_FAILED',
  );
  assert.deepEqual(stages, ['settlement_sql_done', 'settlement_commit_failed', 'stop_flag_update_attempt']);
  assert.equal(commitMeta?.pgCode, '23505');
  assert.equal(commitMeta?.constraint, '_ds_commit_fail_probe_pkey');

  // Independent concurrent call launched INSIDE active uncommitted settlement Tx blocks until commit fails, then rejects 503.
  await seedCleanTrialState('3');
  let concurrentCalls = 0;
  let concurrentInSettlementPromise: Promise<PromiseSettledResult<any>> = Promise.resolve({ status: 'fulfilled', value: undefined });
  let releaseSettlement!: () => void;
  let settlementWaitErr: unknown = null;
  const settlementGo = new Promise<void>((r) => { releaseSettlement = r; });
  let concOutcome!: PromiseSettledResult<any>;
  let settlementTestErr: unknown = null;
  try {
    await assert.rejects(
      () => inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
        ownerInstanceId: instA,
        injectFailure: 'settlement_commit',
        injectStopFlagFailure: true,
        onInSettlementTx: async () => {
          concurrentInSettlementPromise = settle(inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
            ownerInstanceId: instA,
            transport: async () => { concurrentCalls += 1; return makeFakeResponse(); },
          })));
          try {
            await Promise.race([
              waitForAppLockWaiter(),
              concurrentInSettlementPromise.then((o) => {
                if (o.status === 'rejected') throw o.reason;
                throw new Error('concurrent settlement call resolved before encountering lock contention');
              }),
            ]);
          } catch (e) {
            settlementWaitErr = e;
          } finally {
            releaseSettlement();
          }
          await settlementGo;
        },
        transport: async () => makeFakeResponse('gpt-6-luna', 10, 5),
      })),
      (e: any) => e.status === 503 && e.code === 'SETTLEMENT_FAILED',
    );
  } catch (e) {
    settlementTestErr = e;
  } finally {
    releaseSettlement();
    concOutcome = await concurrentInSettlementPromise;
  }
  if (settlementTestErr && settlementWaitErr) throw new AggregateError([settlementTestErr, settlementWaitErr], 'settlement conflict assertion and waiter both failed');
  if (settlementTestErr) throw settlementTestErr;
  if (settlementWaitErr) throw settlementWaitErr;
  assert.equal(concOutcome.status, 'rejected');
  assert.equal((concOutcome as PromiseRejectedResult).reason?.status, 503);
  assert.equal((concOutcome as PromiseRejectedResult).reason?.code, 'TRIAL_UNRECONCILED_RESERVATION');
  assert.equal(concurrentCalls, 0);

  // Active inFlight registry holds reservation strictly during transport(); cleared before settlement, blocking independent concurrent calls.
  await seedCleanTrialState('3');
  let seenDuringTransport = false;
  let seenAfterTransportBeforeSettlement = true;
  let blockedDuringSettlement = false;
  let capturedResId = '';
  await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
    ownerInstanceId: instA,
    onBeforeTransportSend: async ({ reservationId }) => {
      capturedResId = reservationId;
      seenDuringTransport = _debugHasInFlightReservation(instA, reservationId);
    },
    onAfterTransportBeforeSettlement: async ({ reservationId }) => {
      seenAfterTransportBeforeSettlement = _debugHasInFlightReservation(instA, reservationId);
      try {
        await executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
          ownerInstanceId: instA,
          transport: async () => { calls += 1; return makeFakeResponse(); },
        });
      } catch (e: any) {
        blockedDuringSettlement = e?.status === 503 && e?.code === 'TRIAL_UNRECONCILED_RESERVATION';
      }
    },
    transport: async () => makeFakeResponse('gpt-6-luna', 10, 5),
  }));
  assert.equal(seenDuringTransport, true);
  assert.equal(seenAfterTransportBeforeSettlement, false, 'inFlight must be deleted before settlement begins');
  assert.equal(blockedDuringSettlement, true, 'independent request during settlement must be rejected with 503');
  assert.equal(calls, 0);
  assert.equal(_debugHasInFlightReservation(instA, capturedResId), false);
});

test('P3-03: 10-way concurrent reservation serialization with deterministic arrival barrier', async () => {
  await seedCleanTrialState('2');
  const twoCap = MODEL_RATES_NANO_USD['gpt-6-luna'].maxReservationNanoUsd * 2n;
  await owner.write((q) => q('update rock.deal_summary_trial_control set budget_cap_nano_usd = $1::bigint where singleton = true', [twoCap.toString()]));

  let arrived = 0;
  let budgetRejected = 0;
  let release!: () => void;
  const ready = new Promise<void>((res, rej) => {
    const start = Date.now();
    // Wait until 2 requests enter transport() AND the other 8 settle as TRIAL_BUDGET_EXCEEDED (fail fast after 5s).
    const check = setInterval(() => {
      if (arrived >= 2 && budgetRejected >= 8) { clearInterval(check); res(); }
      else if (Date.now() - start > 5000) { clearInterval(check); rej(new Error(`arrived=${arrived}, rejected=${budgetRejected} after 5s`)); }
    }, 5);
  });
  const barrier = new Promise<void>((r) => { release = r; });
  const slowTransport: SummaryTransport = async () => {
    arrived += 1;
    await barrier;
    return makeFakeResponse('gpt-6-luna', 100, 50);
  };

  const promises = Array.from({ length: 10 }, () =>
    inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'eval', requestedModel: 'gpt-6-luna' }, { transport: slowTransport }))
      .catch((e) => {
        if ((e as any)?.code === 'TRIAL_BUDGET_EXCEEDED') budgetRejected += 1;
        throw e;
      }),
  );
  const settledPromise = Promise.allSettled(promises);
  await ready;
  release();
  const outcomes = await settledPromise;
  const rejectedCodes = outcomes
    .filter((o): o is PromiseRejectedResult => o.status === 'rejected')
    .map((o) => (o.reason as any)?.code ?? String(o.reason));
  assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 2, `rejected=${JSON.stringify(rejectedCodes)}`);
  assert.equal(rejectedCodes.filter((c) => c === 'TRIAL_BUDGET_EXCEEDED').length, 8, `rejected=${JSON.stringify(rejectedCodes)}`);
  assert.equal(arrived, 2);
});

test('P3-01: oversized single record vs cumulative truncation counted separately; 0 eligible skips model call', async () => {
  await seedCleanTrialState('3');
  const hugeBody = '議事録'.repeat(16_000);
  const hugeEvt = await owner.write(async (q) => {
    const r = (await q(
      `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body) values ($1, $2, $3, 'note', $4) returning id, kind, body, created_at`,
      [TENANT, dealId, USER.director, hugeBody],
    )).rows[0];
    const ts = new Date(r.created_at).toISOString();
    await q(
      `insert into rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, entity_type, deal_id, entity_id, expected_event_kind, expected_event_ts, content_sha256)
       values ($1, $2, $3, 'deal_event', $4, $5, $6, $7::timestamptz, $8)`,
      [TENANT, TRIAL_ID, DATASET_VERSION, dealId, String(r.id), String(r.kind), ts, hashActivityContent({ dealId, kind: String(r.kind), createdAtIso: ts, body: hugeBody })],
    );
    return r;
  });
  try {
    let calls = 0;
    const okRes = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => { calls += 1; return makeFakeResponse('gpt-6-luna', 100, 40); },
    }));
    assert.equal(calls, 1);
    assert.equal(okRes.counts.excludedOversized, 1);
    assert.equal(okRes.counts.excludedTruncated, 0);

    // Positive excludedTruncated test: lower max_tokens_per_req so two medium records fit individually but not together.
    const medBody = '要件確認'.repeat(300);
    const medIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const m = await owner.write(async (q) => {
        const r = (await q(
          `insert into rock.deal_event (tenant_id, deal_id, actor_id, kind, body) values ($1, $2, $3, 'note', $4) returning id, kind, body, created_at`,
          [TENANT, dealId, USER.director, medBody],
        )).rows[0];
        const ts = new Date(r.created_at).toISOString();
        await q(
          `insert into rock.deal_summary_manifest (tenant_id, trial_id, dataset_version, entity_type, deal_id, entity_id, expected_event_kind, expected_event_ts, content_sha256)
           values ($1, $2, $3, 'deal_event', $4, $5, $6, $7::timestamptz, $8)`,
          [TENANT, TRIAL_ID, DATASET_VERSION, dealId, String(r.id), String(r.kind), ts, hashActivityContent({ dealId, kind: String(r.kind), createdAtIso: ts, body: medBody })],
        );
        return r;
      });
      medIds.push(String(m.id));
    }
    try {
      await owner.write((q) => q(`update rock.ai_purpose_policy set max_tokens_per_req = 6500 where tenant_id = $1 and purpose = 'deal_summary'`, [TENANT]));
      const truncRes = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
        transport: async () => { calls += 1; return makeFakeResponse('gpt-6-luna', 100, 40); },
      }));
      assert.equal(calls, 2);
      assert.ok(truncRes.counts.excludedTruncated >= 1, `expected excludedTruncated >= 1, got ${JSON.stringify(truncRes.counts)}`);
    } finally {
      await owner.write((q) => q(`update rock.ai_purpose_policy set max_tokens_per_req = 16000 where tenant_id = $1 and purpose = 'deal_summary'`, [TENANT]));
      for (const id of medIds) {
        await owner.write((q) => q('delete from rock.deal_event where tenant_id = $1 and id = $2::bigint', [TENANT, id]));
      }
    }

    await owner.write((q) => q(`delete from rock.deal_summary_manifest where tenant_id = $1 and deal_id = $2 and entity_type <> 'deal'`, [TENANT, dealId]));
    const emptyRes = await inTenant(() => executeDealSummary(appDb, poCtx(), { dealId, entryKind: 'ui' }, {
      transport: async () => { calls += 1; return makeFakeResponse(); },
    }));
    assert.equal(calls, 2);
    assert.equal(emptyRes.counts.sent, 0);
    assert.equal(emptyRes.aiGenerated, false);
  } finally {
    await owner.write((q) => q('delete from rock.deal_event where tenant_id = $1 and id = $2::bigint', [TENANT, String(hugeEvt.id)]));
  }
});

test('HTTP safety rejects private IP and 3xx redirects; tokenizer and schema validator checks', async () => {
  await assert.rejects(
    () => safeRequest('http://10.0.0.1/v1/responses', { timeoutMs: 500, maxBytes: 1024, policy: { allowExplicitLoopback: false, rejectRedirects: true } }),
    (e: unknown) => e instanceof UnsafeProviderHostError,
  );
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'https://example.com/' });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(
      () => safeRequest(`http://127.0.0.1:${port}/redir`, { timeoutMs: 1000, maxBytes: 1024, policy: { allowExplicitLoopback: true, rejectRedirects: true } }),
      (e: unknown) => e instanceof RedirectNotAllowedError,
    );
  } finally {
    server.close();
  }
  assert.ok(estimateFinalPayloadTokens({ text: '商談の経緯🚀 "quoted" \\ escaped \n改行' }) > 20);
  assert.throws(() => validateSummaryOutput('{"timeline":[],"agreements":[],"openIssues":[],"notInRecords":[],"extra":[]}'));
  assert.throws(() => validateSummaryOutput(JSON.stringify({ timeline: [{ text: 'ok', refs: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'] }], agreements: [], openIssues: [], notInRecords: [] })));
  await assert.rejects(() => owner.write((q) => q('delete from rock.deal_summary_trial_control where singleton = true')), /cannot be deleted/);
});

test('business continuity: deal read, update, and note work while AI trial is stopped', async () => {
  await owner.write((q) => q('update rock.deal_summary_trial_control set stopped = true, stop_reason = $1 where singleton = true', ['TEST_STOP']));
  const app = createApp(owner);
  const getRes = await app.request(`/api/deals/${dealId}`, { headers: { 'x-rock-user': USER.director } });
  assert.equal(getRes.status, 200);
  const dealBefore = await getRes.json() as { version: number; next_step: string };
  const patchRes = await app.request(`/api/deals/${dealId}`, {
    method: 'PATCH',
    headers: { 'x-rock-user': USER.director, 'content-type': 'application/json' },
    body: JSON.stringify({ version: dealBefore.version, nextStep: '停止中の通常更新テスト' }),
  });
  assert.equal(patchRes.status, 200);
  const noteRes = await app.request(`/api/deals/${dealId}/notes`, {
    method: 'POST',
    headers: { 'x-rock-user': USER.director, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'note', body: '停止中の通常メモ追加テスト' }),
  });
  assert.equal(noteRes.status, 201);
  await owner.write((q) => q(`update rock.deal set next_step = $2, version = $3 where tenant_id = $1 and id = $4`, [TENANT, dealBefore.next_step, dealBefore.version, dealId]));
});
