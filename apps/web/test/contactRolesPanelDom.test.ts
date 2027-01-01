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
let ContactRolesPanel: any;

let fetchHandler: (method: string, path: string, body: any, init: any) => Promise<any>;
const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => 'application/json' },
  text: async () => JSON.stringify(body),
  json: async () => body,
});
const flush = async (ms = 40) => {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
};
function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el.tagName === 'SELECT' ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new dom.window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  if (el.tagName === 'INPUT') el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8790/', pretendToBeVisual: true });
  const w = dom.window as any;
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'ShadowRoot', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'AbortController', 'AbortSignal', 'DOMException', 'FormData', 'File', 'Blob', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLDialogElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'customElements', 'MutationObserver']) {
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
    let body: any = init.body;
    if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    return fetchHandler(method, url.pathname + url.search, body, init);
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
  ContactRolesPanel = (await vite.ssrLoadModule('/src/ui/ContactRolesPanel.tsx')).ContactRolesPanel;
});

after(async () => {
  await vite.close();
  dom.window.close();
});

const CONTACTS = [
  { id: 'c1', name: '佐藤 健', title: '部長' },
  { id: 'c2', name: '鈴木 花', title: '課長' },
];

test('ContactRolesPanel hides add/remove controls when contactRolesToken is absent', async () => {
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      return jsonResponse(200, {
        items: [{ id: 'r1', contactId: 'c1', contactName: '佐藤 健', contactTitle: '部長', role: 'decision_maker', isPrimary: true, note: 'メモ' }],
      });
    }
    return jsonResponse(500, { error: 'unexpected' });
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(ContactRolesPanel, { dealId: 'd1', contacts: CONTACTS, onChanged: () => {} })); });
    await flush();
    assert.ok(host.textContent?.includes('佐藤 健'));
    assert.equal(host.textContent?.includes('外す'), false);
    assert.equal(host.querySelector('select[aria-label="関係者を選択"]'), null);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('ContactRolesPanel handles STALE_CONTACT_ROLES, CONTACT_ROLE_EXISTS, LOCK_CONFLICT, clears registered selection, and sends token on DELETE', async () => {
  let token = '00000000-0000-4000-8000-000000000001';
  let postMode: 'stale' | 'exists' | 'lock' | 'ok' = 'stale';
  let delMode: 'stale' | 'ok' = 'stale';
  let c2Registered = false;
  const calls: Array<{ method: string; path: string; body: any }> = [];
  fetchHandler = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === 'GET' && path === '/api/deals/d1/contacts') {
      const items = [
        { id: 'r1', contactId: 'c1', contactName: '佐藤 健', contactTitle: '部長', role: 'champion', isPrimary: false, note: '' },
        ...(c2Registered ? [{ id: 'r2', contactId: 'c2', contactName: '鈴木 花', contactTitle: '課長', role: 'evaluator', isPrimary: false, note: '' }] : []),
      ];
      return jsonResponse(200, { items, contactRolesToken: token });
    }
    if (method === 'POST' && path === '/api/deals/d1/contacts') {
      if (postMode === 'stale') {
        token = '00000000-0000-4000-8000-000000000002';
        return jsonResponse(409, { error: 'stale', code: 'STALE_CONTACT_ROLES' });
      }
      if (postMode === 'exists') {
        c2Registered = true;
        return jsonResponse(409, { error: 'exists', code: 'CONTACT_ROLE_EXISTS' });
      }
      if (postMode === 'lock') return jsonResponse(409, { error: 'lock', code: 'LOCK_CONFLICT' });
      token = '00000000-0000-4000-8000-000000000003';
      return jsonResponse(201, { id: 'r2', contactRolesToken: token });
    }
    if (method === 'DELETE' && path === '/api/deals/d1/contacts/c1') {
      if (delMode === 'stale') {
        token = '00000000-0000-4000-8000-000000000004';
        return jsonResponse(409, { error: 'stale', code: 'STALE_CONTACT_ROLES' });
      }
      token = '00000000-0000-4000-8000-000000000005';
      return jsonResponse(200, { ok: true, contactRolesToken: token });
    }
    return jsonResponse(500, { error: 'unexpected' });
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(ContactRolesPanel, { dealId: 'd1', contacts: CONTACTS, onChanged: () => {} })); });
    await flush();

    // Select c2 and enter note
    await act(async () => {
      setNativeValue(host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement, 'c2');
      setNativeValue(host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement, '下書きメモ');
    });
    const addBtn = () => [...host.querySelectorAll('button')].find((b) => b.textContent === '登録')!;

    // STALE_CONTACT_ROLES (c2 still unregistered) keeps selection + draft and reloads token
    await act(async () => { addBtn().click(); });
    await flush();
    assert.match(host.textContent ?? '', /ほかの人が先に更新しました/);
    assert.equal((host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement).value, '下書きメモ');
    assert.equal((host.querySelector('select[aria-label="関係者を選択"]') as HTMLSelectElement).value, 'c2');

    // LOCK_CONFLICT keeps inputs and asks to retry
    postMode = 'lock';
    await act(async () => { addBtn().click(); });
    await flush();
    assert.match(host.textContent ?? '', /ほかの処理と重なりました/);
    assert.equal((host.querySelector('input[placeholder="補足メモ"]') as HTMLInputElement).value, '下書きメモ');

    // CONTACT_ROLE_EXISTS reloads list where c2 is now registered -> clears contactId and disables submit (no hidden submit!)
    postMode = 'exists';
    await act(async () => { addBtn().click(); });
    await flush();
    assert.match(host.textContent ?? '', /この担当者は登録済みです/);
    assert.equal(host.querySelector('select[aria-label="関係者を選択"]'), null);
    assert.equal(calls.filter((c) => c.method === 'POST').length, 3);
    assert.equal(calls.filter((c) => c.method === 'POST')[2].body.contactRolesToken, '00000000-0000-4000-8000-000000000002');

    // DELETE STALE_CONTACT_ROLES reloads token and preserves message, then DELETE retry succeeds and clears error
    const removeBtn = () => [...host.querySelectorAll('button')].find((b) => b.textContent === '外す')!;
    await act(async () => { removeBtn().click(); });
    await flush();
    assert.match(host.textContent ?? '', /ほかの人が先に更新しました/);
    delMode = 'ok';
    await act(async () => { removeBtn().click(); });
    await flush();
    assert.equal(host.querySelector('[role="alert"]'), null);
    const dels = calls.filter((c) => c.method === 'DELETE');
    assert.equal(dels.length, 2);
    assert.deepEqual(dels[0].body, { contactRolesToken: '00000000-0000-4000-8000-000000000002' });
    assert.deepEqual(dels[1].body, { contactRolesToken: '00000000-0000-4000-8000-000000000004' });
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('ContactRolesPanel ignores late GET response and skips onChanged after switching deals during reload', async () => {
  let resolveOld!: (v: any) => void;
  let resolveReload!: (v: any) => void;
  let oldGetCount = 0;
  let changedCalls = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/deals/d-old/contacts') {
      oldGetCount += 1;
      if (oldGetCount === 1) return new Promise((resolve) => { resolveOld = resolve; });
      return new Promise((resolve) => { resolveReload = resolve; });
    }
    if (method === 'DELETE' && path === '/api/deals/d-old/contacts/c1') {
      return jsonResponse(200, { ok: true, contactRolesToken: '00000000-0000-4000-8000-000000000012' });
    }
    if (method === 'GET' && path === '/api/deals/d-new/contacts') {
      return jsonResponse(200, {
        items: [{ id: 'r-new', contactId: 'c2', contactName: '鈴木 花', contactTitle: '課長', role: 'champion', isPrimary: true, note: '新商談' }],
        contactRolesToken: '00000000-0000-4000-8000-000000000099',
      });
    }
    return jsonResponse(500, { error: 'unexpected' });
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(ContactRolesPanel, { dealId: 'd-old', contacts: CONTACTS, onChanged: () => { changedCalls += 1; } })); });
    await flush(10);
    await act(async () => {
      resolveOld(jsonResponse(200, {
        items: [{ id: 'r-old', contactId: 'c1', contactName: '佐藤 健', contactTitle: '部長', role: 'other', isPrimary: false, note: '旧商談' }],
        contactRolesToken: '00000000-0000-4000-8000-000000000011',
      }));
    });
    await flush();
    // Trigger DELETE on d-old, switch to d-new while d-old's reload GET is still pending
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent === '外す')!.click(); });
    await flush(10);
    await act(async () => { root.render(React.createElement(ContactRolesPanel, { dealId: 'd-new', contacts: CONTACTS, onChanged: () => { changedCalls += 1; } })); });
    await flush();
    assert.ok(host.textContent?.includes('鈴木 花'));

    // Resolve delayed reload for old deal -> must NOT overwrite new deal or invoke onChanged
    await act(async () => {
      resolveReload(jsonResponse(200, {
        items: [{ id: 'r-old-2', contactId: 'c1', contactName: '佐藤 健', contactTitle: '部長', role: 'other', isPrimary: false, note: '旧商談更新' }],
        contactRolesToken: '00000000-0000-4000-8000-000000000012',
      }));
    });
    await flush();
    assert.ok(host.textContent?.includes('鈴木 花'));
    assert.equal(host.textContent?.includes('旧商談'), false);
    assert.equal(changedCalls, 0);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});
