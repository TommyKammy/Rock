// Local LiteLLM-compatible Admin/OpenAI API used for local development, demos and contract tests.
// The HTTP contract mirrors the subset of LiteLLM proxy endpoints Rock's AI gateway settings call:
//   GET /health/liveliness, GET /model/info, GET /key/list, POST /key/generate, POST /key/delete,
//   GET /key/info, GET /spend/logs (v1 summary default), GET /spend/logs/v2 (paginated), GET /v1/models, POST /v1/chat/completions.
// Production can point Rock at a real LiteLLM proxy instead of this in-memory/file-backed implementation.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export type LocalModel = { id: string; model_name: string; upstream: string; inputPer1k: number; outputPer1k: number; created: number };
export type LocalKey = { token: string; keyHash: string; keyPrefix: string; alias: string; models: string[]; maxBudgetUsd: number | null; budgetDuration: string | null; budgetResetAt?: string | null; spendUsd: number; expiresAt: string | null; createdAt: string; rpmLimit: number | null; tpmLimit: number | null };
export type LocalLog = { request_id: string; api_key: string; model: string; spend: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; startTime: string; endTime: string; status: string };
export type LocalLiteLlmState = { models: LocalModel[]; keys: LocalKey[]; logs: LocalLog[] };

const nowIso = () => new Date().toISOString();
const round = (n: number, digits = 6) => Math.round(n * 10 ** digits) / 10 ** digits;
const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export const LOCAL_DEFAULT_ADMIN_KEY = 'sk-rock-local-admin';
const DEFAULT_MODELS: LocalModel[] = [
  { id: 'model-rock-fast', model_name: 'rock-fast', upstream: 'local/mock-fast', inputPer1k: 0.0005, outputPer1k: 0.0015, created: 1760000000 },
  { id: 'model-rock-reasoning', model_name: 'rock-reasoning', upstream: 'local/mock-reasoning', inputPer1k: 0.003, outputPer1k: 0.015, created: 1760000000 },
  { id: 'model-rock-embedding', model_name: 'rock-embedding', upstream: 'local/mock-embedding', inputPer1k: 0.0001, outputPer1k: 0, created: 1760000000 },
];
const MODEL_ALLOWED_DURATIONS = new Set(['1d', '7d', '30d', '90d', '1mo']);
function durationMs(duration: string): number {
  if (duration === '1mo') return 30 * 86400000;
  const m = /^(\d+)d$/.exec(duration); if (m) return Number(m[1]) * 86400000;
  return 30 * 86400000;
}
/** Resets a key's spend when its budget period rolls over; returns true when spend changed. */
function rollBudgetWindow(k: LocalKey): boolean {
  if (!k.budgetDuration) return false;
  const duration = durationMs(k.budgetDuration);
  if (!k.budgetResetAt) k.budgetResetAt = new Date(Date.parse(k.createdAt) + duration).toISOString();
  let changed = false;
  while (k.budgetResetAt && Date.parse(k.budgetResetAt) <= Date.now()) { k.spendUsd = 0; k.budgetResetAt = new Date(Date.parse(k.budgetResetAt) + duration).toISOString(); changed = true; }
  return changed;
}

function seededDemoState(): LocalLiteLlmState {
  const now = Date.now();
  const rawKey = 'sk-local-demo-app-key-0001';
  const day = 24 * 60 * 60 * 1000;
  const logs: LocalLog[] = [
    { request_id: 'chatcmpl-demo-1', api_key: 'tok_demo_app', model: 'rock-fast', spend: 0.0018, prompt_tokens: 620, completion_tokens: 730, total_tokens: 1350, startTime: new Date(now - 3 * 3600 * 1000).toISOString(), endTime: new Date(now - 3 * 3600 * 1000 + 800).toISOString(), status: 'success' },
    { request_id: 'chatcmpl-demo-2', api_key: 'tok_demo_app', model: 'rock-reasoning', spend: 0.0234, prompt_tokens: 1240, completion_tokens: 980, total_tokens: 2220, startTime: new Date(now - day).toISOString(), endTime: new Date(now - day + 1200).toISOString(), status: 'success' },
    { request_id: 'chatcmpl-demo-3', api_key: 'tok_demo_app', model: 'rock-fast', spend: 0.0009, prompt_tokens: 210, completion_tokens: 420, total_tokens: 630, startTime: new Date(now - 2 * day).toISOString(), endTime: new Date(now - 2 * day + 500).toISOString(), status: 'success' },
  ];
  const spend = round(logs.reduce((a, l) => a + l.spend, 0));
  return {
    models: DEFAULT_MODELS.map((m) => ({ ...m })),
    keys: [{ token: 'tok_demo_app', keyHash: sha256(rawKey), keyPrefix: '0001', alias: 'デモアプリ', models: [], maxBudgetUsd: 25, budgetDuration: '1mo', budgetResetAt: new Date(now + 20 * day).toISOString(), spendUsd: spend, expiresAt: null, createdAt: new Date(now - 10 * day).toISOString(), rpmLimit: null, tpmLimit: null }],
    logs,
  };
}

const localYen = (value: unknown): string => '¥' + Math.round(Number(value) || 0).toLocaleString('ja-JP');

/** Deterministic demo answer built from the tool results Rock actually returned (never from hard-coded CRM facts). */
function localToolAnswer(results: any[], modelName: string, sourceLabel = 'ローカル互換API'): string {
  const lines: string[] = [];
  for (const r of results) {
    if (!r || typeof r !== 'object') { lines.push('ツール結果: ' + String(r).slice(0, 300)); continue; }
    if (typeof r.error === 'string') { lines.push('データを取得できませんでした（' + r.error + '）'); continue; }
    if (r.kpi && typeof r.kpi === 'object') {
      const k = r.kpi;
      lines.push('パイプライン概要です。進行中の商談は' + k.open_count + '件（' + localYen(k.open_amount) + '）、停滞' + k.stalled_count + '件、期限超過' + k.overdue_count + '件です。');
      const attention = Array.isArray(r.attention) ? r.attention : [];
      if (attention.length) lines.push('要注意の商談: ' + attention.slice(0, 3).map((d: any) => '「' + d.name + '」（' + d.account + ' / ' + d.owner + '）次の一手: ' + (d.nextStep || '未設定')).join('、'));
      else lines.push('現在、要注意の商談はありません。');
      continue;
    }
    if (Array.isArray(r.deals)) {
      lines.push('閲覧できる商談は' + (r.total ?? r.deals.length) + '件です。');
      if (r.deals.length) lines.push(r.deals.slice(0, 3).map((d: any) => '「' + d.name + '」（' + d.account + ' / ' + d.owner + '）ステージ ' + d.stage + (d.amount !== undefined ? ' / ' + localYen(d.amount) : '') + ' / 次の一手: ' + (d.nextStep || '未設定')).join('、'));
      continue;
    }
    if (r.deal && typeof r.deal === 'object') {
      const d = r.deal;
      lines.push('商談「' + d.name + '」の詳細です。取引先 ' + d.account + '、担当 ' + d.owner + '、ステージ ' + d.stage + (d.amount !== undefined ? '、金額 ' + localYen(d.amount) : '') + '、完了予定日 ' + (d.closeDate ?? '未設定') + '、次の一手「' + (d.nextStep || '未設定') + '」です。');
      if (Array.isArray(r.recentEvents) && r.recentEvents.length) lines.push('直近の経緯は' + r.recentEvents.length + '件あります（最新: ' + (r.recentEvents[0].kind || '') + ' ' + String(r.recentEvents[0].body || '').slice(0, 80) + '）。');
      continue;
    }
    if (Array.isArray(r.tasks)) {
      lines.push('タスクは' + (r.total ?? r.tasks.length) + '件です。');
      if (r.tasks.length) lines.push(r.tasks.slice(0, 3).map((t: any) => '「' + t.title + '」（' + (t.status === 'open' ? '未完了' : '完了') + (t.dueDate ? ' / 期限 ' + t.dueDate : '') + '）').join('、'));
      continue;
    }
    if (Array.isArray(r.accounts)) {
      lines.push('取引先は' + (r.total ?? r.accounts.length) + '件です。');
      if (r.accounts.length) lines.push(r.accounts.slice(0, 3).map((a: any) => '「' + a.name + '」（進行中の商談 ' + a.openCount + '件 / ' + localYen(a.openAmount) + '）').join('、'));
      continue;
    }
    lines.push('ツール結果: ' + JSON.stringify(r).slice(0, 300));
  }
  return sourceLabel + '（model: ' + modelName + '）からの回答です。\n' + lines.join('\n');
}

/** Chooses one deterministic function call for local demos/tests when a request advertises tools. */
function pickLocalToolCall(messages: any[], tools: string[]): { name: string; args: Record<string, unknown> } | null {
  let userText = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'user') continue;
    const c = messages[i].content;
    userText = typeof c === 'string' ? c : Array.isArray(c) ? c.map((part: any) => typeof part?.text === 'string' ? part.text : '').join(' ') : '';
    break;
  }
  const has = (name: string) => tools.includes(name);
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(userText)?.[0];
  if (uuid && has('get_deal_details')) return { name: 'get_deal_details', args: { dealId: uuid } };
  if (/(タスク|ToDo|TODO|todo|やること|対応事項)/.test(userText) && has('list_tasks')) return { name: 'list_tasks', args: { status: /完了/.test(userText) ? 'done' : 'open' } };
  if (/(取引先|顧客|会社)/.test(userText) && has('search_accounts')) return { name: 'search_accounts', args: {} };
  if (/(失注|受注|提案|交渉|初回|ヒアリング)/.test(userText) && has('search_deals')) {
    const stage = /失注/.test(userText) ? 'lost' : /受注|成約/.test(userText) ? 'won' : /提案/.test(userText) ? 'proposal' : /交渉/.test(userText) ? 'negotiation' : /初回/.test(userText) ? 'contact' : 'discovery';
    return { name: 'search_deals', args: { stage, limit: 5 } };
  }
  if (/(優先|停滞|リスク|要注意|概要|パイプライン|レビュー|今月|状況|サマリー|分析)/.test(userText) && has('get_pipeline_overview')) return { name: 'get_pipeline_overview', args: {} };
  if (has('search_deals')) return { name: 'search_deals', args: { limit: 5 } };
  if (has('get_pipeline_overview')) return { name: 'get_pipeline_overview', args: {} };
  return null;
}

export type LocalLiteLlmOptions = { adminKey?: string; seedDemoData?: boolean; stateFile?: string | null; quiet?: boolean };
export type StartedLocalLiteLlm = { url: string; port: number; adminKey: string; server: Server; close: () => Promise<void> };

class LocalHttpError extends Error {
  status: number; type: string;
  constructor(status: number, message: string, type = 'invalid_request_error') { super(message); this.status = status; this.type = type; }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store' });
  res.end(payload);
}
function sendError(res: ServerResponse, e: LocalHttpError): void {
  sendJson(res, e.status, { error: { message: e.message, type: e.type, code: e.status, param: null } });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += buf.length;
    if (size > 1024 * 1024) throw new LocalHttpError(413, 'Request body too large');
    chunks.push(buf);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new LocalHttpError(400, 'Invalid JSON body'); }
}

function authToken(req: IncomingMessage): string {
  const auth = String(req.headers.authorization ?? '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return String(req.headers['x-litellm-api-key'] ?? '').trim();
}

// Local ChatGPT/OpenAI-compatible and OpenCode (pay-as-you-go / Go) provider mocks for offline demos and E2E.
// Production connections use the real provider base URLs and real API keys; these routes are loopback-only dev mocks.
type LocalProviderMockModel = { id: string; name: string; type: 'chat' | 'embedding'; efforts: string[]; tools?: boolean };
const OPENAI_MOCK_MODELS: LocalProviderMockModel[] = [
  { id: 'gpt-4.1-mini', name: 'GPT-4.1 mini', type: 'chat', efforts: [] },
  { id: 'gpt-5', name: 'GPT-5', type: 'chat', efforts: ['minimal', 'low', 'medium', 'high'] },
  { id: 'gpt-5-mini', name: 'GPT-5 mini', type: 'chat', efforts: ['minimal', 'low', 'medium', 'high'] },
  { id: 'text-embedding-3-small', name: 'Text Embedding 3 small', type: 'embedding', efforts: [] },
];
const OPENCODE_MOCK_MODELS: LocalProviderMockModel[] = [
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', type: 'chat', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', type: 'chat', efforts: ['low', 'medium', 'high'] },
  { id: 'glm-5.3', name: 'GLM 5.3', type: 'chat', efforts: [] },
  { id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', type: 'chat', efforts: ['low', 'medium', 'high'] },
  { id: 'no-tools-model', name: 'No tools model', type: 'chat', efforts: [], tools: false },
  { id: 'text-embedding-3-small', name: 'Text Embedding 3 small', type: 'embedding', efforts: [] },
];
export const LOCAL_PROVIDER_MOCK = {
  openai: { keyPrefix: 'sk-local-openai-', sampleKey: 'sk-local-openai-demo-key', models: OPENAI_MOCK_MODELS },
  opencode: { keyPrefix: 'oc_sk_local_', sampleKey: 'oc_sk_local_opencode_demo_key', models: OPENCODE_MOCK_MODELS },
  opencodeGo: { keyPrefix: 'oc_sk_local_', sampleKey: 'oc_sk_local_go_demo_key', models: OPENCODE_MOCK_MODELS },
} as const;

/** Serves offline provider mocks under /mock/openai, /mock/opencode and /mock/opencode-go. Returns false for non-mock paths. */
async function handleLocalProviderMock(req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
  if (!path.startsWith('/mock/')) return false;
  const route = (() => {
    if (path === '/mock/openai/v1/models') return { kind: 'openai' as const, action: 'models' as const };
    if (path === '/mock/openai/v1/chat/completions') return { kind: 'openai' as const, action: 'chat' as const };
    if (path === '/mock/openai/v1/responses') return { kind: 'openai' as const, action: 'responses' as const };
    if (path === '/mock/opencode/v1/models') return { kind: 'opencode' as const, action: 'models' as const };
    if (path === '/mock/opencode/openai/v1/chat/completions') return { kind: 'opencode' as const, action: 'chat' as const };
    if (path === '/mock/opencode-go/v1/models') return { kind: 'opencode_go' as const, action: 'models' as const };
    if (path === '/mock/opencode-go/openai/v1/chat/completions') return { kind: 'opencode_go' as const, action: 'chat' as const };
    return null;
  })();
  if (!route) throw new LocalHttpError(404, 'Not found: ' + method + ' ' + path, 'not_found');
  if ((route.action === 'models' && method !== 'GET') || ((route.action === 'chat' || route.action === 'responses') && method !== 'POST')) throw new LocalHttpError(405, 'Method not allowed');
  const mock = route.kind === 'openai' ? LOCAL_PROVIDER_MOCK.openai : route.kind === 'opencode' ? LOCAL_PROVIDER_MOCK.opencode : LOCAL_PROVIDER_MOCK.opencodeGo;
  const auth = authToken(req);
  if (!auth.startsWith(mock.keyPrefix)) throw new LocalHttpError(401, 'Authentication Error: invalid API key', 'authentication_error');
  const models = mock.models.filter((m) => m.type === 'chat' && m.tools !== false);
  if (route.action === 'models') {
    const data = route.kind === 'openai'
      ? OPENAI_MOCK_MODELS.map((m) => ({ id: m.id, object: 'model', created: 1760000000, owned_by: 'openai' }))
      : OPENCODE_MOCK_MODELS.map((m) => ({
          id: m.id, object: 'model', created: 1760000000, owned_by: route.kind === 'opencode' ? 'opencode' : 'opencode-go', name: m.name, type: m.type,
          capabilities: { tools: { supported: m.tools !== false }, reasoning: { supported: m.efforts.length > 0, effort: m.efforts } },
        }));
    sendJson(res, 200, { object: 'list', data }); return true;
  }
  const body = (await readBody(req)) as Record<string, any>;
  const modelId = typeof body.model === 'string' ? body.model : '';
  const model = models.find((m) => m.id === modelId);
  if (!model) throw new LocalHttpError(400, 'Unknown model: ' + modelId, 'invalid_request_error');
  if (route.action === 'responses') {
    if (route.kind !== 'openai') throw new LocalHttpError(404, 'Not found: ' + method + ' ' + path, 'not_found');
    const inputItems = Array.isArray(body.input) ? body.input as any[] : [];
    const effort = body.reasoning && typeof body.reasoning.effort === 'string' ? body.reasoning.effort : null;
    if (effort && !model.efforts.includes(effort)) throw new LocalHttpError(422, 'reasoning.effort "' + effort + '" is not supported by model ' + modelId, 'invalid_request_error');
    const toolsList = Array.isArray(body.tools) ? (body.tools as any[]).map((t) => typeof t?.name === 'string' ? t.name : typeof t?.function?.name === 'string' ? t.function.name : null).filter((name): name is string => Boolean(name)) : [];
    const conversation = inputItems.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string');
    const toolOutputs = inputItems.filter((m) => m && m.type === 'function_call_output');
    const sourceLabel = 'ローカルChatGPTモック';
    const modelLabel = modelId + (effort ? ' / effort: ' + effort : '');
    let output: Record<string, unknown>[] = [];
    let answer = '';
    let completionText = '';
    const lastUserText = [...conversation].reverse().find((m: any) => m.role === 'user')?.content ?? '';
    if (typeof lastUserText === 'string' && lastUserText.includes('長文回答テスト') && toolOutputs.length === 0) {
      answer = '長文回答テストです。' + 'あ'.repeat(4_500);
      completionText = answer;
      output = [{ type: 'message', id: 'msg_' + randomUUID().slice(0, 8), status: 'completed', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: answer, annotations: [] }] }];
    } else if (toolsList.length > 0 && toolOutputs.length > 0) {
      const results = toolOutputs.map((m: any) => { try { return JSON.parse(String(m.output)); } catch { return { error: 'ツール結果を読み取れませんでした。' }; } });
      answer = localToolAnswer(results, modelLabel, sourceLabel);
      completionText = answer;
      output = [{ type: 'message', id: 'msg_' + randomUUID().slice(0, 8), status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: answer, annotations: [] }] }];
    } else if (toolsList.length > 0) {
      const toolCall = pickLocalToolCall(conversation, toolsList);
      if (toolCall) {
        completionText = JSON.stringify(toolCall);
        output = [
          { type: 'message', id: 'msg_pre_' + randomUUID().slice(0, 8), status: 'completed', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '確認します。', annotations: [] }] },
          { type: 'reasoning', id: 'rs_' + randomUUID().slice(0, 8), summary: [] },
          { type: 'function_call', id: 'fc_' + randomUUID().slice(0, 8), call_id: 'call_' + randomUUID().slice(0, 8), name: toolCall.name, arguments: JSON.stringify(toolCall.args), status: 'completed' },
        ];
      } else {
        answer = sourceLabel + '（model: ' + modelLabel + '）からの応答です。';
        completionText = answer;
        output = [{ type: 'message', id: 'msg_' + randomUUID().slice(0, 8), status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: answer, annotations: [] }] }];
      }
    } else {
      answer = sourceLabel + '（model: ' + modelLabel + '）からの応答です。';
      completionText = answer;
      output = [{ type: 'message', id: 'msg_' + randomUUID().slice(0, 8), status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: answer, annotations: [] }] }];
    }
    const promptText = JSON.stringify(body.input ?? []) + (toolsList.length ? JSON.stringify(body.tools) : '');
    const inputTokens = Math.max(1, Math.ceil(promptText.length / 4));
    const outputTokens = Math.max(1, Math.ceil(completionText.length / 2));
    sendJson(res, 200, { id: 'resp_' + randomUUID().replaceAll('-', ''), object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', model: modelId, output, ...(answer ? { output_text: answer } : {}), usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } });
    return true;
  }
  if (!Array.isArray(body.messages) || !body.messages.length) throw new LocalHttpError(422, 'messages must be a non-empty array', 'invalid_request_error');
  const effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : null;
  if (effort && !model.efforts.includes(effort)) throw new LocalHttpError(422, 'reasoning_effort "' + effort + '" is not supported by model ' + modelId, 'invalid_request_error');
  if (route.kind === 'opencode_go' && !String(req.headers['x-opencode-session'] ?? '').startsWith('ses_')) throw new LocalHttpError(400, 'x-opencode-session header is required', 'invalid_request_error');
  const rawMessages = body.messages as any[];
  const toolsList = Array.isArray(body.tools) ? (body.tools as any[]).map((t) => typeof t?.function?.name === 'string' ? t.function.name : null).filter((name): name is string => Boolean(name)) : [];
  const trailingToolMessages: any[] = [];
  for (let i = rawMessages.length - 1; i >= 0 && rawMessages[i]?.role === 'tool'; i--) trailingToolMessages.unshift(rawMessages[i]);
  const sourceLabel = route.kind === 'openai' ? 'ローカルChatGPTモック' : route.kind === 'opencode' ? 'ローカルOpenCodeモック' : 'ローカルOpenCode Goモック';
  const modelLabel = modelId + (effort ? ' / effort: ' + effort : '');
  let toolCall: { name: string; args: Record<string, unknown> } | null = null;
  let messageObject: Record<string, unknown>;
  if (toolsList.length > 0 && trailingToolMessages.length > 0) {
    const results = trailingToolMessages.map((m) => { try { return JSON.parse(String(m.content)); } catch { return { error: 'ツール結果を読み取れませんでした。' }; } });
    messageObject = { role: 'assistant', content: localToolAnswer(results, modelLabel, sourceLabel) };
  } else if (toolsList.length > 0) {
    toolCall = pickLocalToolCall(rawMessages, toolsList);
    messageObject = toolCall
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + randomUUID().slice(0, 8), type: 'function', function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) } }] }
      : { role: 'assistant', content: sourceLabel + '（model: ' + modelLabel + '）からの応答です。' };
  } else {
    messageObject = { role: 'assistant', content: sourceLabel + '（model: ' + modelLabel + '）からの応答です。' };
  }
  const promptText = JSON.stringify(body.messages) + (toolsList.length ? JSON.stringify(body.tools) : '');
  const promptTokens = Math.max(1, Math.ceil(promptText.length / 4));
  const completionText = toolCall ? JSON.stringify(toolCall) : String(messageObject.content ?? '');
  const completionTokens = Math.max(1, Math.ceil(completionText.length / 2));
  sendJson(res, 200, {
    id: 'chatcmpl-' + randomUUID(), object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: modelId,
    choices: [{ index: 0, message: messageObject, finish_reason: toolCall ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
  });
  return true;
}

function keyObject(k: LocalKey) {
  return { token: k.token, key_name: 'sk-...' + k.keyPrefix, key_alias: k.alias, models: k.models.length ? k.models : null, spend: round(k.spendUsd), max_budget: k.maxBudgetUsd, budget_duration: k.budgetDuration, expires: k.expiresAt, created_at: k.createdAt, updated_at: k.createdAt, rpm_limit: k.rpmLimit, tpm_limit: k.tpmLimit, blocked: false, user_id: null, metadata: { alias: k.alias } };
}

export function createLocalLiteLlmHandler(options: LocalLiteLlmOptions & { state?: LocalLiteLlmState } = {}) {
  const adminKey = options.adminKey ?? LOCAL_DEFAULT_ADMIN_KEY;
  let state: LocalLiteLlmState;
  if (options.state) state = options.state;
  else if (options.stateFile && existsSync(options.stateFile)) {
    try { state = JSON.parse(readFileSync(options.stateFile, 'utf8')) as LocalLiteLlmState; } catch { state = options.seedDemoData === false ? { models: DEFAULT_MODELS.map((m) => ({ ...m })), keys: [], logs: [] } : seededDemoState(); }
  } else state = options.seedDemoData === false ? { models: DEFAULT_MODELS.map((m) => ({ ...m })), keys: [], logs: [] } : seededDemoState();
  if (!Array.isArray(state.models) || !state.models.length) state.models = DEFAULT_MODELS.map((m) => ({ ...m }));
  if (!Array.isArray(state.keys)) state.keys = [];
  if (!Array.isArray(state.logs)) state.logs = [];
  const persist = () => {
    if (!options.stateFile) return;
    try { mkdirSync(dirname(options.stateFile), { recursive: true }); const tmp = options.stateFile + '.tmp'; writeFileSync(tmp, JSON.stringify(state, null, 2)); renameSync(tmp, options.stateFile); }
    catch { console.error('[litellm-local] state file could not be saved'); }
  };
  const isAdmin = (req: IncomingMessage) => authToken(req) === adminKey;
  const requireAdmin = (req: IncomingMessage) => { if (!isAdmin(req)) throw new LocalHttpError(401, 'Authentication Error: invalid admin key', 'authentication_error'); };
  const findVirtualKey = (req: IncomingMessage): LocalKey | null => {
    const raw = authToken(req); if (!raw || raw === adminKey) return null;
    return state.keys.find((k) => k.keyHash === sha256(raw)) ?? null;
  };
  const pageParams = (url: URL) => { const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1); const size = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('size') ?? '100', 10) || 100)); return { page, size }; };
  const rateWindows = new Map<string, { requests: number[]; tokens: { at: number; tokens: number }[] }>();

  return async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://litellm.local');
      const path = url.pathname.replace(/\/+$/, '') || '/';
      const method = (req.method ?? 'GET').toUpperCase();
      if (await handleLocalProviderMock(req, res, path, method)) return;
      if (path === '/health/liveliness' || path === '/health/readiness') {
        if (method !== 'GET') throw new LocalHttpError(405, 'Method not allowed'); sendJson(res, 200, { status: 'healthy' }); return;
      }
      if (path === '/model/info' && method === 'GET') {
        requireAdmin(req);
        sendJson(res, 200, { data: state.models.map((m) => ({ model_name: m.model_name, litellm_params: { model: m.upstream }, model_info: { id: m.id, db_model: true } })) }); return;
      }
      if ((path === '/spend/logs' || path === '/spend/logs/v2') && method === 'GET') {
        requireAdmin(req);
        const apiKey = url.searchParams.get('api_key');
        const rawStart = url.searchParams.get('start_date'); const rawEnd = url.searchParams.get('end_date');
        // v2 accepts 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM:SS' (UTC, inclusive). v1 uses UTC calendar days.
        const parseUtc = (raw: string, isV2: boolean): number => {
          const value = raw.trim(); let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
          if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0);
          m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value);
          if (m && isV2) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
          throw new LocalHttpError(400, 'Invalid date format: expected YYYY-MM-DD' + (isV2 ? ' or YYYY-MM-DD HH:MM:SS' : ''));
        };
        if (path === '/spend/logs/v2') {
          if (!rawStart || !rawEnd) throw new LocalHttpError(400, 'Start date and end date are required');
          const startMs = parseUtc(rawStart, true); const endMs = parseUtc(rawEnd, true);
          const page = Math.max(1, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
          const pageSizeRaw = Number.parseInt(url.searchParams.get('page_size') ?? '50', 10) || 50; const pageSize = Math.min(1000, Math.max(1, pageSizeRaw));
          const rows = state.logs.filter((l) => { const t = Date.parse(l.startTime); if (t < startMs || t > endMs) return false; if (apiKey && l.api_key !== apiKey && l.api_key !== sha256(apiKey)) return false; return true; }).sort((a, b) => b.startTime.localeCompare(a.startTime));
          const total = rows.length; const totalPages = Math.ceil(total / pageSize); const data = rows.slice((page - 1) * pageSize, page * pageSize);
          sendJson(res, 200, { data, total, page, page_size: pageSize, total_pages: totalPages, total_is_capped: false }); return;
        }
        // Legacy v1 endpoint. With start_date + end_date it summarizes by UTC day by default (like LiteLLM); summarize=false returns individual rows.
        const summarize = url.searchParams.get('summarize') !== 'false';
        if (rawStart && rawEnd && summarize) {
          const startDayMs = parseUtc(rawStart, false); const endDayMs = parseUtc(rawEnd, false) + 86400000 - 1;
          const byDay = new Map<string, { spend: number; models: Record<string, number>; keys: Record<string, number> }>();
          for (const l of state.logs) {
            const t = Date.parse(l.startTime); if (t < startDayMs || t > endDayMs) continue; if (apiKey && l.api_key !== apiKey && l.api_key !== sha256(apiKey)) continue;
            const day = new Date(t).toISOString().slice(0, 10); const bucket = byDay.get(day) ?? { spend: 0, models: {}, keys: {} };
            bucket.spend = round(bucket.spend + l.spend); bucket.models[l.model] = round((bucket.models[l.model] ?? 0) + l.spend); bucket.keys[l.api_key] = round((bucket.keys[l.api_key] ?? 0) + l.spend); byDay.set(day, bucket);
          }
          const out: Record<string, unknown>[] = [];
          for (let t = startDayMs; t <= endDayMs; t += 86400000) { const day = new Date(t).toISOString().slice(0, 10); const b = byDay.get(day); if (b) out.push({ ...b.keys, startTime: day, spend: b.spend, users: {}, models: b.models }); }
          // LiteLLM pads trailing zero days after the last active day; mimic that without padding days before the first active day.
          if (out.length === 0) sendJson(res, 200, []);
          else { let cursor = Date.parse(String(out[out.length - 1].startTime)) + 86400000; const padded = [...out]; while (cursor <= endDayMs) { padded.push({ startTime: new Date(cursor).toISOString().slice(0, 10), spend: 0, users: {}, models: {} }); cursor += 86400000; } sendJson(res, 200, padded); }
          return;
        }
        const startMs = rawStart ? parseUtc(rawStart, false) : null; const endDayMs = rawEnd ? parseUtc(rawEnd, false) + 86400000 - 1 : null; const endAtMs = rawEnd && /[ T]d{2}:/.test(rawEnd) ? parseUtc(rawEnd, true) : endDayMs;
        const rows = state.logs.filter((l) => { const t = Date.parse(l.startTime); if (startMs !== null && t < startMs) return false; if (endAtMs !== null && t > endAtMs) return false; if (apiKey && l.api_key !== apiKey && l.api_key !== sha256(apiKey)) return false; return true; }).sort((a, b) => b.startTime.localeCompare(a.startTime));
        sendJson(res, 200, rows); return;
      }
      if (path === '/key/list' && method === 'GET') {
        requireAdmin(req);
        const { page, size } = pageParams(url); const full = url.searchParams.get('return_full_object') === 'true';
        { let rolled = false; for (const k of state.keys) { if (rollBudgetWindow(k)) rolled = true; } if (rolled) persist(); }
        const sorted = [...state.keys].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); const slice = sorted.slice((page - 1) * size, page * size);
        sendJson(res, 200, { keys: full ? slice.map(keyObject) : slice.map((k) => k.token), total_count: sorted.length, current_page: page, total_pages: Math.max(1, Math.ceil(sorted.length / size)) }); return;
      }
      if (path === '/key/info' && method === 'GET') {
        requireAdmin(req);
        const raw = url.searchParams.get('key') ?? ''; const k = state.keys.find((x) => x.token === raw || x.keyHash === sha256(raw));
        if (!k) throw new LocalHttpError(404, 'Key not found', 'not_found');
        if (rollBudgetWindow(k)) persist();
        sendJson(res, 200, { key_info: keyObject(k) }); return;
      }
      if (path === '/key/generate' && method === 'POST') {
        requireAdmin(req);
        const body = (await readBody(req)) as Record<string, unknown>;
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new LocalHttpError(422, 'Invalid key request');
        const aliasRaw = body.key_alias ?? body.key_name ?? (body.metadata as Record<string, unknown> | undefined)?.alias;
        const alias = typeof aliasRaw === 'string' ? aliasRaw.trim() : '';
        if (!alias || alias.length > 60) throw new LocalHttpError(422, 'key_alias is required (1-60 characters)');
        if (state.keys.some((k) => k.alias === alias)) throw new LocalHttpError(400, 'Key with alias ' + alias + ' already exists', 'invalid_request_error');
        let models: string[] = [];
        if (body.models !== undefined && body.models !== null) {
          if (!Array.isArray(body.models) || body.models.some((m) => typeof m !== 'string')) throw new LocalHttpError(422, 'models must be an array of model names');
          models = [...new Set(body.models as string[])]; const known = new Set(state.models.map((m) => m.model_name));
          if (models.some((m) => !known.has(m))) throw new LocalHttpError(422, 'Unknown model in key request');
        }
        let maxBudget: number | null = null;
        if (body.max_budget !== undefined && body.max_budget !== null) { if (typeof body.max_budget !== 'number' || !Number.isFinite(body.max_budget) || body.max_budget < 0 || body.max_budget > 1_000_000) throw new LocalHttpError(422, 'max_budget must be between 0 and 1000000'); if (body.max_budget > 0 && body.max_budget < 0.000001) throw new LocalHttpError(422, 'max_budget must be at least 0.000001'); maxBudget = round(body.max_budget, 6); }
        let budgetDuration: string | null = null;
        if (body.budget_duration !== undefined && body.budget_duration !== null) { if (typeof body.budget_duration !== 'string' || !MODEL_ALLOWED_DURATIONS.has(body.budget_duration)) throw new LocalHttpError(422, 'Unsupported budget_duration'); budgetDuration = body.budget_duration; }
        let expiresAt: string | null = null;
        if (body.duration !== undefined && body.duration !== null) {
          if (typeof body.duration !== 'string') throw new LocalHttpError(422, 'duration must be a string like 30d');
          const m = /^(\d+)d$/.exec(body.duration.trim()); if (!m) throw new LocalHttpError(422, 'Unsupported duration (expected e.g. 30d)');
          const days = Number(m[1]); if (!Number.isSafeInteger(days) || days < 1 || days > 3650) throw new LocalHttpError(422, 'duration is out of range'); expiresAt = new Date(Date.now() + days * 86400000).toISOString();
        }
        if (body.expires !== undefined && body.expires !== null) { if (typeof body.expires !== 'string' || Number.isNaN(Date.parse(body.expires))) throw new LocalHttpError(422, 'expires must be an ISO timestamp'); expiresAt = new Date(body.expires).toISOString(); }
        const intOrNull = (v: unknown, label: string): number | null => { if (v === undefined || v === null) return null; if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1_000_000_000) throw new LocalHttpError(422, label + ' must be a positive integer'); return v; };
        const rpmLimit = intOrNull(body.rpm_limit, 'rpm_limit'); const tpmLimit = intOrNull(body.tpm_limit, 'tpm_limit');
        const rawKey = 'sk-local-' + randomBytes(18).toString('hex'); const token = 'tok_' + randomBytes(8).toString('hex'); const createdAt = nowIso();
        const record: LocalKey = { token, keyHash: sha256(rawKey), keyPrefix: rawKey.slice(-4), alias, models, maxBudgetUsd: maxBudget, budgetDuration, budgetResetAt: budgetDuration ? new Date(Date.now() + durationMs(budgetDuration)).toISOString() : null, spendUsd: 0, expiresAt, createdAt, rpmLimit, tpmLimit };
        state.keys.push(record); persist();
        sendJson(res, 200, { key: rawKey, token, key_alias: alias, key_name: alias, models: models.length ? models : null, max_budget: maxBudget, budget_duration: budgetDuration, expires: expiresAt, created_at: createdAt, rpm_limit: rpmLimit, tpm_limit: tpmLimit }); return;
      }
      if (path === '/key/delete' && method === 'POST') {
        requireAdmin(req);
        const body = (await readBody(req)) as Record<string, unknown>;
        if (!Array.isArray(body.keys) || body.keys.length === 0 || body.keys.some((k) => typeof k !== 'string' || !k.trim())) throw new LocalHttpError(422, 'keys must be a non-empty array of key tokens');
        const wanted = body.keys as string[]; const removedTokens: string[] = [];
        state.keys = state.keys.filter((k) => { const hit = wanted.includes(k.token) || wanted.includes(k.keyHash) || wanted.some((w) => sha256(w) === k.keyHash); if (hit) removedTokens.push(k.token); return !hit; });
        if (removedTokens.length === 0) throw new LocalHttpError(404, 'Key not found', 'not_found');
        persist(); sendJson(res, 200, { message: 'Keys deleted successfully', deleted_count: removedTokens.length, deleted_keys: removedTokens }); return;
      }
      if (path === '/v1/models' && method === 'GET') {
        const admin = isAdmin(req); const key = admin ? null : findVirtualKey(req); if (!admin && !key) throw new LocalHttpError(401, 'Authentication Error: invalid API key', 'authentication_error');
        if (key && key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) throw new LocalHttpError(401, 'This key has expired', 'authentication_error');
        const allowed = key && key.models.length ? state.models.filter((m) => key.models.includes(m.model_name)) : state.models;
        sendJson(res, 200, { object: 'list', data: allowed.map((m) => ({ id: m.model_name, object: 'model', created: m.created, owned_by: 'rock-local' })) }); return;
      }
      if (path === '/v1/chat/completions' && method === 'POST') {
        const admin = isAdmin(req); const key = admin ? null : findVirtualKey(req); if (!admin && !key) throw new LocalHttpError(401, 'Authentication Error: invalid API key', 'authentication_error');
        if (key?.expiresAt && Date.parse(key.expiresAt) <= Date.now()) throw new LocalHttpError(401, 'This key has expired', 'authentication_error');
        if (key && rollBudgetWindow(key)) persist();
        const body = (await readBody(req)) as Record<string, unknown>;
        const modelName = typeof body.model === 'string' ? body.model : ''; const model = state.models.find((m) => m.model_name === modelName);
        if (!model) throw new LocalHttpError(400, 'Unknown model: ' + modelName);
        if (key && key.models.length && !key.models.includes(modelName)) throw new LocalHttpError(403, 'Key is not allowed to use model ' + modelName, 'permission_error');
        if (!Array.isArray(body.messages) || !body.messages.length) throw new LocalHttpError(422, 'messages must be a non-empty array');
        const rawMessages = Array.isArray(body.messages) ? body.messages as any[] : [];
        const toolsList = Array.isArray(body.tools)
          ? (body.tools as any[]).map((t) => typeof t?.function?.name === 'string' ? t.function.name : null).filter((name): name is string => Boolean(name))
          : [];
        const trailingToolMessages: any[] = [];
        for (let i = rawMessages.length - 1; i >= 0 && rawMessages[i]?.role === 'tool'; i--) trailingToolMessages.unshift(rawMessages[i]);
        let toolCall: { name: string; args: Record<string, unknown> } | null = null;
        let messageObject: Record<string, unknown> = { role: 'assistant', content: null };
        if (toolsList.length > 0 && trailingToolMessages.length > 0) {
          const results = trailingToolMessages.map((m) => { try { return JSON.parse(String(m.content)); } catch { return { error: 'ツール結果を読み取れませんでした。' }; } });
          messageObject = { role: 'assistant', content: localToolAnswer(results, modelName) };
        } else if (toolsList.length > 0) {
          toolCall = pickLocalToolCall(rawMessages, toolsList);
          messageObject = toolCall
            ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + randomUUID().slice(0, 8), type: 'function', function: { name: toolCall.name, arguments: JSON.stringify(toolCall.args) } }] }
            : { role: 'assistant', content: 'ローカル互換APIからの応答です（model: ' + modelName + '）。' };
        } else {
          messageObject = { role: 'assistant', content: 'ローカル互換APIからの応答です（model: ' + modelName + '）。' };
        }
        const promptText = JSON.stringify(body.messages) + (toolsList.length ? JSON.stringify(body.tools) : '');
        const promptTokens = Math.max(1, Math.ceil(promptText.length / 4));
        const completionText = toolCall ? JSON.stringify(toolCall) : String(messageObject.content ?? '');
        const completionTokens = Math.max(1, Math.ceil(completionText.length / 2));
        const spend = round((promptTokens / 1000) * model.inputPer1k + (completionTokens / 1000) * model.outputPer1k, 6);
        if (key && key.maxBudgetUsd !== null && key.spendUsd + spend > key.maxBudgetUsd + 1e-9) throw new LocalHttpError(429, 'Budget exceeded for key ' + key.alias, 'budget_exceeded');
        let window: { requests: number[]; tokens: { at: number; tokens: number }[] } | null = null;
        if (key) {
          const nowMs = Date.now(); const current = rateWindows.get(key.token) ?? { requests: [], tokens: [] }; current.requests = current.requests.filter((t) => t > nowMs - 60000); current.tokens = current.tokens.filter((e) => e.at > nowMs - 60000); window = current; rateWindows.set(key.token, current);
          if (key.rpmLimit !== null && current.requests.length >= key.rpmLimit) throw new LocalHttpError(429, 'Rate limit exceeded: max ' + key.rpmLimit + ' requests per minute', 'rate_limit_error');
          const usedTokens = current.tokens.reduce((a, e) => a + e.tokens, 0);
          if (key.tpmLimit !== null && usedTokens + promptTokens + completionTokens > key.tpmLimit) throw new LocalHttpError(429, 'Rate limit exceeded: max ' + key.tpmLimit + ' tokens per minute', 'rate_limit_error');
        }
        const started = nowIso(); const requestId = 'chatcmpl-' + randomUUID(); const finished = nowIso();
        if (key) { key.spendUsd = round(key.spendUsd + spend); if (window) { const nowMs = Date.now(); window.requests.push(nowMs); window.tokens.push({ at: nowMs, tokens: promptTokens + completionTokens }); } }
        state.logs.push({ request_id: requestId, api_key: key?.token ?? 'admin', model: modelName, spend, prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens, startTime: started, endTime: finished, status: 'success' }); persist();
        sendJson(res, 200, { id: requestId, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: modelName, choices: [{ index: 0, message: messageObject, finish_reason: toolCall ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } }); return;
      }
      throw new LocalHttpError(404, 'Not found: ' + method + ' ' + path, 'not_found');
    } catch (e) {
      if (e instanceof LocalHttpError) sendError(res, e);
      else { console.error('[litellm-local] unexpected error', e); sendJson(res, 500, { error: { message: 'Internal server error', type: 'server_error', code: 500 } }); }
    }
  };
}

/** Starts the local compatible API on a loopback port. Pass port 0 in tests to pick an ephemeral port. */
export function startLocalLiteLlmServer(options: LocalLiteLlmOptions & { port?: number; host?: string; state?: LocalLiteLlmState } = {}): Promise<StartedLocalLiteLlm> {
  const adminKey = options.adminKey ?? LOCAL_DEFAULT_ADMIN_KEY;
  const handler = createLocalLiteLlmHandler({ ...options, adminKey });
  const server = createServer((req, res) => { void handler(req, res); });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
      const address = server.address(); const port = typeof address === 'object' && address ? address.port : 0;
      resolve({ url: 'http://127.0.0.1:' + port, port, adminKey, server, close: () => new Promise<void>((ok) => server.close(() => ok())) });
    });
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.ROCK_LITELLM_LOCAL_PORT ?? 4010);
  const adminKey = process.env.ROCK_LITELLM_LOCAL_ADMIN_KEY?.trim() || LOCAL_DEFAULT_ADMIN_KEY;
  const stateFile = process.env.ROCK_LITELLM_LOCAL_STATE_FILE?.trim() || null;
  startLocalLiteLlmServer({ port, adminKey, stateFile, seedDemoData: true }).then((started) => {
    console.log('[litellm-local] listening on ' + started.url + ' (admin key from ' + (process.env.ROCK_LITELLM_LOCAL_ADMIN_KEY ? 'env' : 'default') + (stateFile ? ', state ' + stateFile : ', in-memory') + ')');
    const stop = () => { void started.close().then(() => process.exit(0)); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  }).catch((e) => { console.error('[litellm-local] failed to start', e); process.exit(1); });
}
