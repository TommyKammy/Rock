#!/usr/bin/env node
// Standalone mock AI worker client for ADR-0008 Stage 2.
// Intentionally imports NO code from apps/ or packages/; relies strictly on docs/agent-v1.openapi.json.
// Connects ONLY to explicit loopback URLs (127.0.0.1 / localhost / ::1) and never logs tokens or payload bodies.
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function assertLoopbackBaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('ROCK_AGENT_BASE_URL must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('ROCK_AGENT_BASE_URL must use http or https');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error('Mock AI worker client only connects to loopback hosts');
  }
  return parsed.origin;
}

function assertToken(rawToken) {
  const token = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!/^rock_aw_[A-Za-z0-9_-]{32,}$/.test(token)) {
    throw new Error('ROCK_AI_WORKER_TOKEN must be set to a valid rock_aw_* token');
  }
  return token;
}

async function requestJson(fetchImpl, baseUrl, token, method, path, opts = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
    'X-Rock-Run-Id': opts.runId ?? `mock-${randomUUID()}`,
    ...(opts.headers ?? {}),
  };
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetchImpl(`${baseUrl}${path}`, {
    method,
    headers,
    body,
    redirect: 'manual',
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

/**
 * Executes the Stage 2 workflow: list -> context -> submit -> status (by id and by Idempotency-Key header).
 * Never logs raw tokens, Idempotency-Key values, or deal/document text.
 */
export async function runMockAiWorker(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseUrl = assertLoopbackBaseUrl(options.baseUrl ?? env.ROCK_AGENT_BASE_URL ?? 'http://127.0.0.1:8790');
  const token = assertToken(options.token ?? env.ROCK_AI_WORKER_TOKEN);
  const runId = options.runId ?? `mock-${randomUUID()}`;
  const idempotencyKey = options.idempotencyKey ?? `mock-idem-${randomUUID()}`;
  const effectKind = options.effectKind ?? 'task.create';

  const listRes = await requestJson(fetchImpl, baseUrl, token, 'GET', '/api/agent/v1/deals?limit=50', { runId });
  if (listRes.status !== 200 || !Array.isArray(listRes.data?.deals)) {
    throw new Error(`list failed: status=${listRes.status} code=${listRes.data?.code ?? 'UNKNOWN'}`);
  }
  const targetDeal = options.dealId
    ? listRes.data.deals.find((d) => d.id === options.dealId)
    : listRes.data.deals[0];
  if (!targetDeal) {
    return { ok: true, skipped: true, reason: 'no_target_deal', listedCount: listRes.data.deals.length };
  }

  const ctxRes = await requestJson(fetchImpl, baseUrl, token, 'GET', `/api/agent/v1/deals/${encodeURIComponent(targetDeal.id)}/context`, { runId });
  if (ctxRes.status !== 200 || !ctxRes.data?.contextId) {
    throw new Error(`context failed: status=${ctxRes.status} code=${ctxRes.data?.code ?? 'UNKNOWN'}`);
  }

  const citedRefs = [];
  if (Array.isArray(ctxRes.data.documents) && ctxRes.data.documents[0]?.id) {
    citedRefs.push(`note_document:${ctxRes.data.documents[0].id}`);
  } else if (Array.isArray(ctxRes.data.activities) && ctxRes.data.activities[0]?.id) {
    citedRefs.push(`deal_event:${ctxRes.data.activities[0].id}`);
  }

  const proposedValues = options.proposedValues ?? (
    effectKind === 'deal.update'
      ? { next_step: 'モック確認用の次回フォロー連絡' }
      : { title: `停滞フォロー確認 (${runId.slice(-8)})`, kind: 'call', priority: 'normal' }
  );

  const submitRes = await requestJson(fetchImpl, baseUrl, token, 'POST', '/api/agent/v1/drafts', {
    runId,
    headers: { 'Idempotency-Key': idempotencyKey },
    body: {
      dealId: targetDeal.id,
      effectKind,
      proposedValues,
      contextId: ctxRes.data.contextId,
      citedRefs,
    },
  });
  if (submitRes.status !== 201 || !submitRes.data?.draftId) {
    throw new Error(`submit failed: status=${submitRes.status} code=${submitRes.data?.code ?? 'UNKNOWN'}`);
  }

  const statusById = await requestJson(
    fetchImpl,
    baseUrl,
    token,
    'GET',
    `/api/agent/v1/drafts/${encodeURIComponent(submitRes.data.draftId)}`,
    { runId },
  );
  if (statusById.status !== 200) {
    throw new Error(`status by id failed: status=${statusById.status} code=${statusById.data?.code ?? 'UNKNOWN'}`);
  }

  const statusByKey = await requestJson(
    fetchImpl,
    baseUrl,
    token,
    'GET',
    '/api/agent/v1/drafts',
    { runId, headers: { 'Idempotency-Key': idempotencyKey } },
  );
  if (statusByKey.status !== 200) {
    throw new Error(`status by key failed: status=${statusByKey.status} code=${statusByKey.data?.code ?? 'UNKNOWN'}`);
  }

  return {
    ok: true,
    skipped: false,
    listedCount: listRes.data.deals.length,
    dealId: targetDeal.id,
    contextId: ctxRes.data.contextId,
    draftId: submitRes.data.draftId,
    initialStatus: submitRes.data.status,
    statusById: statusById.data,
    statusByKey: statusByKey.data,
  };
}

async function main() {
  try {
    const result = await runMockAiWorker();
    console.log(JSON.stringify({
      ok: result.ok,
      skipped: result.skipped,
      listedCount: result.listedCount,
      dealId: result.dealId ?? null,
      draftId: result.draftId ?? null,
      status: result.statusById?.status ?? null,
    }));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath && fileURLToPath(import.meta.url) === invokedPath) {
  void main();
}
