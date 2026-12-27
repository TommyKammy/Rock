import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createServer, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let vite: ViteDevServer; let React: any; let act: any; let createRoot: any; let AiPolicyPanel: any; let dom: JSDOM;
let handler: (method: string, path: string, body: any) => any;
let confirmMessages: string[] = [];

const jsonResponse = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const flush = async (ms = 0) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };
const buttonByText = (container: Element, label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label)) as HTMLButtonElement | undefined;

const basePolicy = (over: Record<string, any> = {}) => ({
  declaredMode: 'synthetic-only', effectiveMode: 'synthetic-only',
  syntheticOnly: { approver: 'PO', purpose: '合成評価', expiresAt: '2027-03-31T14:59:59.000Z' },
  policyStoreAvailable: true,
  externalAiEnvEnabled: false, externalAiOverride: null, externalAiEnabled: false, externalAiSource: 'env',
  externalAiAllowed: false, externalAiReason: 'external_ai_disabled', externalAiMessage: '外部AI送信が無効です。',
  mcpEnvEnabled: false, mcpAllowed: false, mcpReason: 'mcp_disabled', mcpMessage: 'MCPは無効です。',
  runtimeStopped: false, stoppedAt: null, updatedAt: null, routeClass: 'unknown', errors: [],
  ...over,
});

async function mountPanel() {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(AiPolicyPanel, { onChanged: () => {} })); });
  await flush(25);
  return { root, container };
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8790/' });
  const w = dom.window as any;
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'HTMLButtonElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'MutationObserver']) {
    try { Object.defineProperty(globalThis, key, { value: w[key] ?? w, configurable: true, writable: true }); } catch { /* already provided */ }
  }
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  (w as any).confirm = (msg: string) => { confirmMessages.push(msg); return true; };
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).fetch = async (input: any, init: any = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const url = new URL(String(input), 'http://127.0.0.1:8790');
    let body: any;
    if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    return handler(method, url.pathname + url.search, body);
  };
  React = await import('react'); act = React.act; const rd = await import('react-dom/client'); createRoot = rd.createRoot;
  vite = await createServer({ configFile: false, root: ROOT, plugins: [react()], resolve: { alias: { '@': resolve(ROOT, 'src') } }, server: { middlewareMode: true, hmr: false, watch: null }, appType: 'custom', logLevel: 'silent' });
  const mod = await vite.ssrLoadModule('/src/views/AiGatewayPanel.tsx'); AiPolicyPanel = mod.AiPolicyPanel;
});
after(async () => { await vite?.close(); dom?.window.close(); });

test('AiPolicyPanel DOM: synthetic-only enable confirms all-tenant scope and updates UI', async () => {
  confirmMessages = [];
  let state = basePolicy();
  const requests: { method: string; path: string; body: any }[] = [];
  handler = (method, path, body) => {
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/ai-gateway/policy') return jsonResponse(200, state);
    if (method === 'PUT' && path === '/api/ai-gateway/external-ai') {
      state = basePolicy({ externalAiOverride: body.enabled, externalAiEnabled: body.enabled, externalAiSource: 'webui', externalAiAllowed: body.enabled, externalAiReason: body.enabled ? 'allowed' : 'external_ai_disabled', externalAiMessage: null });
      return jsonResponse(200, state);
    }
    return jsonResponse(404, { error: 'unexpected ' + method + ' ' + path });
  };
  const { root, container } = await mountPanel();
  try {
    const btn = buttonByText(container, '外部AI送信を有効にする');
    assert.ok(btn, 'enable button rendered');
    assert.equal(btn.disabled, false);
    await act(async () => { btn.click(); });
    await flush(25);
    assert.equal(confirmMessages.length, 1);
    assert.match(confirmMessages[0], /全テナント/);
    assert.ok(requests.some((r) => r.method === 'PUT' && r.path === '/api/ai-gateway/external-ai' && r.body?.enabled === true));
    assert.match(container.textContent ?? '', /有効（合成データ評価）/);
    assert.match(container.textContent ?? '', /WebUI（管理者設定）/);
    assert.ok(buttonByText(container, '外部AI送信を無効にする'));
  } finally {
    await act(async () => { root.unmount(); }); container.remove();
  }
});

test('AiPolicyPanel DOM: emergency stop disables enable button', async () => {
  handler = (_method, path) => path === '/api/ai-gateway/policy'
    ? jsonResponse(200, basePolicy({ runtimeStopped: true, externalAiReason: 'emergency_stopped', mcpReason: 'emergency_stopped' }))
    : jsonResponse(404, { error: 'not found' });
  const { root, container } = await mountPanel();
  try {
    const btn = buttonByText(container, '外部AI送信を有効にする');
    assert.ok(btn); assert.equal(btn.disabled, true);
    assert.match(container.textContent ?? '', /緊急停止中/);
    assert.ok(buttonByText(container, '緊急停止を解除'));
  } finally {
    await act(async () => { root.unmount(); }); container.remove();
  }
});

test('AiPolicyPanel DOM: policy store outage is distinct from emergency stop and suppresses toggle/resume until reload recovers', async () => {
  let available = false;
  handler = (_method, path) => {
    if (path !== '/api/ai-gateway/policy') return jsonResponse(404, { error: 'not found' });
    return jsonResponse(200, available
      ? basePolicy()
      : basePolicy({
          policyStoreAvailable: false, externalAiSource: 'unavailable', externalAiReason: 'policy_store_unavailable',
          mcpReason: 'policy_store_unavailable', runtimeStopped: true,
          externalAiMessage: '外部送信ポリシーの停止状態を確認できないため、処理を中止しました。管理者に確認してください。',
        }));
  };
  const { root, container } = await mountPanel();
  try {
    const text = container.textContent ?? '';
    const dlText = container.querySelector('dl')?.textContent ?? '';
    assert.match(text, /状態取得エラー（停止中）/);
    assert.match(dlText, /外部AI：取得不能（安全のため停止）/);
    assert.match(dlText, /MCP：取得不能（安全のため停止）/);
    assert.match(dlText, /外部AIの設定元：取得不能/);
    assert.doesNotMatch(dlText, /緊急停止中/);
    assert.doesNotMatch(text, /緊急停止なし/);
    assert.equal(buttonByText(container, '外部AI送信を有効にする'), undefined);
    assert.equal(buttonByText(container, '外部AI送信を無効にする'), undefined);
    assert.equal(buttonByText(container, '緊急停止を解除'), undefined);
    assert.equal(buttonByText(container, '環境単位の緊急停止'), undefined);
    const refresh = buttonByText(container, 'ポリシー状態を更新');
    assert.ok(refresh); assert.equal(refresh.disabled, false);

    available = true;
    await act(async () => { refresh.click(); });
    await flush(25);
    assert.match(container.textContent ?? '', /緊急停止なし/);
    assert.ok(buttonByText(container, '外部AI送信を有効にする'));
  } finally {
    await act(async () => { root.unmount(); }); container.remove();
  }
});

test('AiPolicyPanel DOM: real-data environment hides enable button and explains why', async () => {
  handler = (_method, path) => path === '/api/ai-gateway/policy'
    ? jsonResponse(200, basePolicy({ declaredMode: 'real', effectiveMode: 'real', syntheticOnly: null, externalAiReason: 'real_data_policy_not_ready', mcpReason: 'real_data_mcp_disabled' }))
    : jsonResponse(404, { error: 'not found' });
  const { root, container } = await mountPanel();
  try {
    assert.equal(buttonByText(container, '外部AI送信を有効にする'), undefined);
    assert.match(container.textContent ?? '', /実データ環境では外部AI送信を有効化できません/);
  } finally {
    await act(async () => { root.unmount(); }); container.remove();
  }
});

test('AiPolicyPanel DOM: reload HTTP failure (including empty error body) hides stale declaration/notice/buttons and recovers on refresh (M3-R)', async () => {
  let reloadMode: 'ok' | 'http500' | 'empty500' = 'ok';
  let state = basePolicy();
  handler = (method, path, body) => {
    if (method === 'PUT' && path === '/api/ai-gateway/external-ai') {
      state = basePolicy({ externalAiOverride: body.enabled, externalAiEnabled: body.enabled, externalAiSource: 'webui', externalAiAllowed: body.enabled, externalAiReason: 'allowed', externalAiMessage: null });
      return jsonResponse(200, state);
    }
    if (path !== '/api/ai-gateway/policy') return jsonResponse(404, { error: 'not found' });
    if (reloadMode === 'http500') return jsonResponse(500, { error: 'ポリシーAPIに接続できませんでした。' });
    if (reloadMode === 'empty500') return jsonResponse(500, { error: '' });
    return jsonResponse(200, state);
  };
  const { root, container } = await mountPanel();
  try {
    const enableBtn = buttonByText(container, '外部AI送信を有効にする');
    assert.ok(enableBtn, 'initial 200 renders enable button');
    await act(async () => { enableBtn.click(); });
    await flush(25);
    assert.match(container.textContent ?? '', /外部AI送信を有効にしました。/);
    assert.match(container.textContent ?? '', /承認者: PO/);

    reloadMode = 'http500';
    const refresh = buttonByText(container, 'ポリシー状態を更新');
    assert.ok(refresh);
    await act(async () => { refresh.click(); });
    await flush(25);
    const failedText = container.textContent ?? '';
    assert.match(failedText, /状態未確認（再取得失敗）/);
    assert.match(failedText, /ポリシーAPIに接続できませんでした。/);
    assert.doesNotMatch(failedText, /合成データ専用/);
    assert.doesNotMatch(failedText, /承認者: PO/);
    assert.doesNotMatch(failedText, /用途: 合成評価/);
    assert.doesNotMatch(failedText, /外部AI送信を有効にしました。/);
    assert.doesNotMatch(failedText, /安全のため停止/);
    assert.equal(buttonByText(container, '外部AI送信を有効にする'), undefined);
    assert.equal(buttonByText(container, '外部AI送信を無効にする'), undefined);
    assert.equal(buttonByText(container, '緊急停止を解除'), undefined);
    assert.equal(buttonByText(container, '環境単位の緊急停止'), undefined);
    assert.equal(refresh.disabled, false);

    // Empty error message string {"error":""} must still enter reloadFailed state with a fallback message.
    reloadMode = 'empty500';
    const emptyRetryBtn = buttonByText(container, 'ポリシー状態を更新');
    assert.ok(emptyRetryBtn);
    await act(async () => { emptyRetryBtn.click(); });
    await flush(25);
    const emptyFailedText = container.textContent ?? '';
    assert.match(emptyFailedText, /状態未確認（再取得失敗）/);
    assert.match(emptyFailedText, /ポリシー状態を取得できませんでした。/);
    assert.doesNotMatch(emptyFailedText, /合成データ専用/);
    assert.doesNotMatch(emptyFailedText, /承認者: PO/);
    assert.equal(buttonByText(container, '外部AI送信を無効にする'), undefined);

    reloadMode = 'ok';
    const retryRefresh = buttonByText(container, 'ポリシー状態を更新');
    assert.ok(retryRefresh); assert.equal(retryRefresh.disabled, false);
    await act(async () => { retryRefresh.click(); });
    await flush(25);
    const recoveredText = container.textContent ?? '';
    assert.match(recoveredText, /合成データ専用/);
    assert.match(recoveredText, /緊急停止なし/);
    assert.doesNotMatch(recoveredText, /外部AI送信を有効にしました。/);
    assert.ok(buttonByText(container, '外部AI送信を無効にする'), 'controls return once reload succeeds');
  } finally {
    await act(async () => { root.unmount(); }); container.remove();
  }
});
