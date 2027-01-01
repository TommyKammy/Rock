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
let AiAssistant: any;
const requests: Array<{ method: string; path: string; body: any }> = [];

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const flush = async (ms = 30) => {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
};

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8790/', pretendToBeVisual: true });
  const w = dom.window as any;
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'ShadowRoot', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'FormData', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLDialogElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'customElements', 'MutationObserver']) {
    try { Object.defineProperty(globalThis, key, { value: w[key] ?? w, configurable: true, writable: true }); } catch { /* already provided */ }
  }
  Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true });
  (globalThis as any).requestAnimationFrame = (cb: any) => dom.window.requestAnimationFrame(cb);
  (globalThis as any).cancelAnimationFrame = (id: any) => dom.window.cancelAnimationFrame(id);
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (w as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).fetch = async (input: any, init: any = {}) => {
    const method = String(init.method ?? 'GET').toUpperCase();
    const url = new URL(String(input), 'http://127.0.0.1:8790');
    let body: any;
    if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    const path = url.pathname + url.search;
    requests.push({ method, path, body });
    if (method === 'GET' && path === '/api/ai-assistant/status') {
      return jsonResponse(200, { available: true, model: 'test-model', effort: null, route: 'provider', providerLabel: 'Test', reason: null, message: null });
    }
    if (method === 'POST' && path === '/api/ai-assistant/chat') {
      return jsonResponse(200, { answer: 'テスト回答', model: 'test-model', effort: null, steps: [], usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 } });
    }
    return jsonResponse(404, { error: 'not found' });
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
  AiAssistant = (await vite.ssrLoadModule('/src/views/AiAssistant.tsx')).AiAssistant;
});

after(async () => {
  await vite.close();
  dom.window.close();
});

test('AiAssistant sends historyVersion 2 with every chat request, preserves follow-up history, and rotates sessionId when clearing conversation without window errors', async () => {
  requests.length = 0;
  const windowErrors: unknown[] = [];
  const onWindowError = (event: ErrorEvent) => { windowErrors.push(event.error ?? event.message); };
  dom.window.addEventListener('error', onWindowError);
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(AiAssistant, { me: { isAdmin: false }, go: () => {} })); });
    await flush(50);

    const textarea = container.querySelector('#ai-assistant-input') as HTMLTextAreaElement;
    assert.ok(textarea, 'input rendered');
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!;

    const sendQuestion = async (q: string) => {
      await act(async () => {
        setter.call(textarea, q);
        textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      const form = container.querySelector('form') as HTMLFormElement;
      await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
      await flush(50);
    };

    await sendQuestion('1つ目の質問');
    await sendQuestion('2つ目の質問');

    const chatCalls1 = requests.filter((r) => r.method === 'POST' && r.path === '/api/ai-assistant/chat');
    assert.equal(chatCalls1.length, 2);
    assert.equal(chatCalls1[0].body.historyVersion, 2);
    assert.equal(chatCalls1[1].body.historyVersion, 2);
    assert.equal(chatCalls1[0].body.sessionId, chatCalls1[1].body.sessionId);
    assert.deepEqual(chatCalls1[1].body.messages, [
      { role: 'user', content: '1つ目の質問' },
      { role: 'assistant', content: 'テスト回答' },
      { role: 'user', content: '2つ目の質問' },
    ]);

    const clearBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('会話をクリア')) as HTMLButtonElement;
    assert.ok(clearBtn, 'clear button rendered');
    await act(async () => { clearBtn.click(); });
    await flush(30);

    await sendQuestion('クリア後の質問');
    const chatCalls2 = requests.filter((r) => r.method === 'POST' && r.path === '/api/ai-assistant/chat');
    assert.equal(chatCalls2.length, 3);
    assert.equal(chatCalls2[2].body.historyVersion, 2);
    assert.notEqual(chatCalls2[2].body.sessionId, chatCalls1[0].body.sessionId);
    assert.deepEqual(chatCalls2[2].body.messages, [{ role: 'user', content: 'クリア後の質問' }]);
    assert.deepEqual(windowErrors, [], 'no uncaught window errors during chat or clear');
  } finally {
    dom.window.removeEventListener('error', onWindowError);
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
