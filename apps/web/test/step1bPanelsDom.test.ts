import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import react from '@vitejs/plugin-react';
import { JSDOM } from 'jsdom';
import { createServer, type ViteDevServer } from 'vite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
let vite: ViteDevServer;
let React: any;
let act: any;
let createRoot: any;
let dom: JSDOM;
let ExternalSyncPanel: any;
let AutomationPanel: any;
let AiGovernancePanel: any;
let handler: (method: string, path: string, body: any) => any;

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const flush = async (ms = 25) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
};
const setNativeValue = (el: any, value: string) => {
  const proto = el instanceof dom.window.HTMLSelectElement
    ? dom.window.HTMLSelectElement.prototype
    : el instanceof dom.window.HTMLTextAreaElement
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
};
const buttonByText = (container: Element, label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label)) as HTMLButtonElement | undefined;

async function mount(Component: any, props: Record<string, any>) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(Component, props));
  });
  await flush(35);
  return { root, container };
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8790/' });
  const w = dom.window as any;
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'FormData', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'MutationObserver']) {
    try {
      Object.defineProperty(globalThis, key, { value: w[key] ?? w, configurable: true, writable: true });
    } catch { /* already provided */ }
  }
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  (globalThis as any).requestAnimationFrame = (cb: any) => setTimeout(() => cb(Date.now()), 0);
  (globalThis as any).cancelAnimationFrame = (id: any) => clearTimeout(id);
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (w as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (w as any).confirm = () => true;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).fetch = async (input: any, init: any = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const url = new URL(String(input), 'http://127.0.0.1:8790');
    let body: any;
    if (typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    return handler(method, url.pathname + url.search, body);
  };
  React = await import('react');
  act = React.act;
  const rd = await import('react-dom/client');
  createRoot = rd.createRoot;
  vite = await createServer({
    configFile: false,
    root: ROOT,
    plugins: [react()],
    resolve: { alias: { '@': resolve(ROOT, 'src') } },
    server: { middlewareMode: true, hmr: false, watch: null },
    appType: 'custom',
    logLevel: 'silent',
  });
  ExternalSyncPanel = (await vite.ssrLoadModule('/src/views/ExternalSyncPanel.tsx')).ExternalSyncPanel;
  AutomationPanel = (await vite.ssrLoadModule('/src/views/AutomationPanel.tsx')).AutomationPanel;
  AiGovernancePanel = (await vite.ssrLoadModule('/src/views/AiGovernancePanel.tsx')).AiGovernancePanel;
});

after(async () => {
  await vite?.close();
  dom?.window.close();
});

test('ExternalSyncPanel renders needs_reauth recovery banner, starts OAuth, and handles revoke messaging', async () => {
  const notices: Array<{ msg: string; bad: boolean }> = [];
  let oauthStarted = false;
  let revoked = false;
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/sync/connections') {
      return jsonResponse(200, {
        items: [{
          id: 'conn-1',
          provider: 'google',
          accountEmail: 'aoki@example.com',
          enabled: false,
          scopes: ['gmail.readonly'],
          hasToken: !revoked,
          hasRefreshToken: !revoked,
          tokenExpiresAt: '2026-12-28T00:00:00Z',
          status: revoked ? 'disconnected' : 'needs_reauth',
          lastErrorCode: revoked ? null : 'TOKEN_EXPIRED_REAUTH_REQUIRED',
          lastErrorAt: '2026-12-28T00:00:00Z',
          knownContactsOnly: true,
          lastSyncedAt: null,
          updatedAt: '2026-12-28T00:00:00Z',
        }],
      });
    }
    if (method === 'GET' && path === '/api/sync/activities?recorded=0') {
      return jsonResponse(200, { items: [] });
    }
    if (method === 'GET' && path === '/api/deals') {
      return jsonResponse(200, []);
    }
    if (method === 'POST' && path === '/api/sync/oauth/google/start') {
      oauthStarted = true;
      return jsonResponse(200, {
        provider: 'google',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
        state: 's1',
        expiresAt: '2026-12-29T01:00:00Z',
      });
    }
    if (method === 'POST' && path === '/api/sync/connections/conn-1/revoke') {
      revoked = true;
      return jsonResponse(200, { id: 'conn-1', status: 'disconnected', upstreamRevoked: false });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount(ExternalSyncPanel, { say: (msg: string, bad = false) => notices.push({ msg, bad }) });
  assert.ok(container.textContent?.includes('要再認証'));
  assert.ok(container.textContent?.includes('再認証（OAuth 開始）'));

  const reauthBtn = buttonByText(container, '再認証（OAuth 開始）')!;
  await act(async () => { reauthBtn.click(); });
  await flush(35);
  assert.equal(oauthStarted, true);
  assert.ok(container.textContent?.includes('https://accounts.google.com/o/oauth2/v2/auth?state=s1'));

  const revokeBtn = buttonByText(container, '連携解除（失効）')!;
  await act(async () => { revokeBtn.click(); });
  await flush(35);
  assert.equal(revoked, true);
  assert.ok(notices.some((n) => n.msg.includes('Rock 内のトークンを削除')));

  await act(async () => { root.unmount(); });
  container.remove();
});

test('AutomationPanel creates rules from templates without exposing raw CEL input', async () => {
  const notices: Array<{ msg: string; bad: boolean }> = [];
  let createdPayload: any = null;
  const rules: any[] = [];
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/automation/rules') return jsonResponse(200, { items: rules });
    if (method === 'GET' && path === '/api/automation/runs') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/automation/templates') {
      return jsonResponse(200, {
        items: [{
          id: 'high_value_deal_task',
          label: '高額商談の作成時にフォロータスクを作成',
          description: '指定金額以上の進行中商談を作成したらタスクを作成します。',
          triggerEvent: 'deal.created',
          params: [
            { key: 'minAmount', label: '対象金額（円以上）', type: 'integer', defaultValue: 1000000, min: 0, max: 1000000000 },
            { key: 'taskTitle', label: 'タスク名', type: 'text', defaultValue: '高額商談フォロー', maxLength: 120 },
          ],
        }],
      });
    }
    if (method === 'POST' && path === '/api/automation/rules/from-template') {
      createdPayload = body;
      const created = {
        id: 'rule-1',
        name: body.name,
        scope: body.scope,
        enabled: true,
        triggerEvent: 'deal.created',
        actions: [{ type: 'create_task', title: body.params.taskTitle }],
        createdAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:00:00Z',
      };
      rules.push(created);
      return jsonResponse(201, created);
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount(AutomationPanel, { isAdmin: true, say: (msg: string, bad = false) => notices.push({ msg, bad }) });
  await act(async () => { buttonByText(container, 'テンプレートから作成')!.click(); });
  await flush(35);
  // Zero raw CEL inputs in the DOM.
  assert.equal(container.querySelectorAll('textarea').length, 0);
  const inputNames = [...container.querySelectorAll('input,select')].map((el) => el.getAttribute('aria-label') ?? '');
  assert.ok(inputNames.every((n) => !/cel/i.test(n)));
  const nameInput = container.querySelector('input[aria-label="自動化ルール名"]') as HTMLInputElement;
  await act(async () => { setNativeValue(nameInput, '役員フォロー自動化'); });
  const submit = buttonByText(container, 'このテンプレートでルールを作成')!;
  await act(async () => { submit.closest('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);

  assert.equal(createdPayload?.templateId, 'high_value_deal_task');
  assert.equal(createdPayload?.name, '役員フォロー自動化');
  assert.equal(createdPayload?.params?.minAmount, 1000000);
  assert.ok(container.textContent?.includes('役員フォロー自動化'));
  assert.ok(notices.some((n) => n.msg.includes('作成しました')));

  await act(async () => { root.unmount(); });
  container.remove();
});

test('AiGovernancePanel switches tabs, resets ZDR attestation per endpoint, reloads policies on purpose change, and displays usage/DLP status', async () => {
  const notices: Array<{ msg: string; bad: boolean }> = [];
  const savedRoutes: any[] = [];
  let savedPolicy: any = null;
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/ai/governance/routes') {
      return jsonResponse(200, {
        items: [{
          id: 'r-1', routeKey: 'zdr-main', provider: 'openai', endpointOrigin: 'https://api.openai.com',
          zdrAttested: true, approvedBy: 'u-1', expiresAt: '2099-01-01T00:00:00Z', enabled: true, updatedAt: '2026-12-29T00:00:00Z',
        }],
      });
    }
    if (method === 'POST' && path === '/api/ai/governance/routes') {
      if (body.enabled && !body.zdrAttested) {
        return jsonResponse(422, { error: 'ZDR 確認が必要です。' });
      }
      savedRoutes.push(body);
      return jsonResponse(201, {
        id: `r-${savedRoutes.length + 1}`, ...body, approvedBy: 'u-1', updatedAt: '2026-12-29T00:00:00Z',
      });
    }
    if (method === 'GET' && path === '/api/ai/governance/policies') {
      return jsonResponse(200, {
        items: [
          {
            id: 'p-1', purpose: 'qa_assistant', allowedFields: ['name', 'stage'],
            allowFreeText: true, maxTokensPerReq: 2000, dailyUserTokenCap: 20000, dailyTenantTokenCap: 200000,
            enabled: true, updatedAt: '2026-12-29T00:00:00Z',
          },
          {
            id: 'p-2', purpose: 'email_draft', allowedFields: ['subject'],
            allowFreeText: false, maxTokensPerReq: 1000, dailyUserTokenCap: 5000, dailyTenantTokenCap: 50000,
            enabled: false, updatedAt: '2026-12-29T00:00:00Z',
          },
        ],
      });
    }
    if (method === 'POST' && path === '/api/ai/governance/policies') {
      savedPolicy = body;
      return jsonResponse(201, { id: 'p-saved', ...body, updatedAt: '2026-12-29T00:00:00Z' });
    }
    if (method === 'GET' && path === '/api/ai/governance/usage') {
      return jsonResponse(200, {
        effectiveMode: 'synthetic-only',
        presidioConfigured: false,
        today: { promptTokens: 120, completionTokens: 80, totalTokens: 200, estimatedCostMicroUsd: 400, requestCount: 2 },
        byPurpose: [{ purpose: 'qa_assistant', totalTokens: 200, estimatedCostMicroUsd: 400, requestCount: 2 }],
        items: [{
          id: 'l-1', userName: '森川 玲', purpose: 'qa_assistant', routeKey: 'zdr-main',
          model: 'gpt-test', promptTokens: 120, completionTokens: 80, estimatedCostMicroUsd: 400, createdAt: '2026-12-29T00:00:00Z',
        }],
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount(AiGovernancePanel, { say: (msg: string, bad = false) => notices.push({ msg, bad }) });
  assert.ok(container.textContent?.includes('zdr-main'));
  const routeKeyInput = container.querySelector('input[aria-label="ルートキー"]') as HTMLInputElement;
  const zdrCheckbox = container.querySelector('input[aria-label="ZDR確認済み"]') as HTMLInputElement;
  const enableCheckbox = container.querySelector('input[aria-label="ルートを有効にする"]') as HTMLInputElement;
  assert.equal(enableCheckbox.disabled, true);
  await act(async () => {
    setNativeValue(routeKeyInput, 'zdr-backup');
    zdrCheckbox.click();
  });
  await act(async () => { enableCheckbox.click(); });
  const saveBtn = buttonByText(container, '承認ルートを保存')!;
  await act(async () => { saveBtn.closest('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.equal(savedRoutes[0]?.routeKey, 'zdr-backup');
  assert.equal(savedRoutes[0]?.zdrAttested, true);
  assert.equal(savedRoutes[0]?.enabled, true);
  // After save, ZDR attestation & enable toggle are reset for the next endpoint.
  assert.equal(zdrCheckbox.checked, false);
  assert.equal(enableCheckbox.disabled, true);
  assert.ok(notices.some((n) => n.msg.includes('承認ルートを保存')));

  await act(async () => { buttonByText(container, '用途別ポリシー')!.click(); });
  await flush(35);
  assert.ok(container.textContent?.includes('AI質問応答'));
  // Initially selected qa_assistant policy should be loaded automatically without clicking Edit.
  const fieldsInput = container.querySelector('input[aria-label="許可項目"]') as HTMLInputElement;
  assert.equal(fieldsInput.value, 'name, stage');
  // Load qa_assistant (enabled=true, allowFreeText=true), then switch selector to email_draft (enabled=false, allowFreeText=false).
  const editBtns = [...container.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '編集');
  await act(async () => { editBtns[0]!.click(); });
  const purposeSelect = container.querySelector('select[aria-label="AI用途"]') as HTMLSelectElement;
  await act(async () => { setNativeValue(purposeSelect, 'email_draft'); });
  const savePolicyBtn = buttonByText(container, 'ポリシーを保存')!;
  await act(async () => { savePolicyBtn.closest('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.equal(savedPolicy?.purpose, 'email_draft');
  assert.equal(savedPolicy?.enabled, false);
  assert.equal(savedPolicy?.allowFreeText, false);
  assert.deepEqual(savedPolicy?.allowedFields, ['subject']);

  await act(async () => { buttonByText(container, '利用台帳・DLP状態')!.click(); });
  await flush(35);
  assert.ok(container.textContent?.includes('200'));
  assert.ok(container.textContent?.includes('未設定'));
  assert.ok(container.textContent?.includes('森川 玲'));

  await act(async () => { root.unmount(); });
  container.remove();
});
