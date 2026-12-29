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
let AccessPolicyPanel: any;
let CustomObjectsAdminPanel: any;
let PageLayoutsPanel: any;
let CustomObjects: any;
let ContactForm: any;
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
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'FormData', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLDialogElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'MutationObserver']) {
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
  if (w.HTMLDialogElement?.prototype && !w.HTMLDialogElement.prototype.showModal) {
    w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event('close')); };
  }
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
  AccessPolicyPanel = (await vite.ssrLoadModule('/src/views/AccessPolicyPanel.tsx')).AccessPolicyPanel;
  CustomObjectsAdminPanel = (await vite.ssrLoadModule('/src/views/CustomObjectsAdminPanel.tsx')).CustomObjectsAdminPanel;
  PageLayoutsPanel = (await vite.ssrLoadModule('/src/views/PageLayoutsPanel.tsx')).PageLayoutsPanel;
  CustomObjects = (await vite.ssrLoadModule('/src/views/CustomObjects.tsx')).CustomObjects;
  ContactForm = (await vite.ssrLoadModule('/src/views/Contacts.tsx')).ContactForm;
});

after(async () => {
  await vite?.close();
  dom?.window.close();
});

test('AccessPolicyPanel displays rev/epoch, toggles deny action, and saves overrides', async () => {
  let savedBody: any = null;
  const matrix = [{
    resource: 'Deal',
    actions: ['read', 'create', 'update'],
    overridableActions: ['create', 'update'],
    fields: ['id', 'management_note'],
    overridableFields: ['management_note'],
    lockedFields: ['management_note'],
    roleGrants: {
      rep: { read: ['id'], create: ['name'], update: ['name'] },
      manager: { read: ['id', 'management_note'], create: ['name'], update: ['name'] },
      admin: { read: ['id', 'management_note'], create: ['name'], update: ['name'] },
    },
  }];
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/admin/access-policy') {
      return jsonResponse(200, { policyRevision: 1, accessEpoch: 'rock-access-v1', overrides: {}, updatedAt: null, overridableRoles: ['rep', 'manager'], lockedFields: { Deal: ['management_note'] }, adminImmutable: true, matrix });
    }
    if (method === 'PUT' && path === '/api/admin/access-policy') {
      savedBody = body;
      return jsonResponse(200, { policyRevision: 2, accessEpoch: 'rock-access-v2-deadbeef', overrides: body.overrides, updatedAt: '', overridableRoles: ['rep', 'manager'], lockedFields: { Deal: ['management_note'] }, adminImmutable: true, matrix });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const { root, container } = await mount(AccessPolicyPanel, { changed: () => {}, say: () => {} });
  assert.ok(container.textContent?.includes('rev 1'));
  assert.ok(container.textContent?.includes('admin 固定'));
  const checkbox = [...container.querySelectorAll('label')].find((l) => l.textContent?.trim() === 'create')?.querySelector('input');
  assert.ok(checkbox);
  await act(async () => { checkbox.click(); });
  await flush(15);
  const saveBtn = buttonByText(container, '変更を保存')!;
  await act(async () => { saveBtn.click(); });
  await flush(35);
  assert.deepEqual(savedBody?.overrides, { rep: { denyActions: { Deal: ['create'] } } });
  assert.ok(container.textContent?.includes('rev 2'));
  await act(async () => { root.unmount(); });
  container.remove();
});

test('CustomObjectsAdminPanel creates object and previews formula', async () => {
  const objs: any[] = [];
  handler = (method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/custom-objects')) return jsonResponse(200, { items: objs });
    if (method === 'POST' && path === '/api/custom-objects') {
      const o = { id: 'o1', ...body, active: true, revision: 1, fields: [] };
      objs.push(o);
      return jsonResponse(201, o);
    }
    if (method === 'POST' && path === '/api/custom-objects/project/formula-preview') {
      return jsonResponse(200, { ok: true, value: 750 });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const { root, container } = await mount(CustomObjectsAdminPanel, { say: () => {} });
  setNativeValue(container.querySelector('input[aria-label="オブジェクトキー"]'), 'project');
  setNativeValue(container.querySelector('input[aria-label="表示名"]'), '導入プロジェクト');
  await act(async () => { container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.ok(container.textContent?.includes('導入プロジェクト'));
  setNativeValue(container.querySelector('select[aria-label="項目型"]'), 'formula');
  setNativeValue(container.querySelector('input[aria-label="数式"]'), 'record.budget - record.spent');
  const previewBtn = buttonByText(container, '試算')!;
  await act(async () => { previewBtn.click(); });
  await flush(35);
  assert.ok(container.textContent?.includes('750'));
  await act(async () => { root.unmount(); });
  container.remove();
});

test('PageLayoutsPanel saves layout sections and CustomObjects displays computed formula value', async () => {
  let savedLayout: any = null;
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/custom-objects') {
      return jsonResponse(200, { items: [{ id: 'o1', key: 'project', label: 'PJ', pluralLabel: 'PJ一覧', description: '', visibilityScope: 'owner_hierarchy', active: true, revision: 1, fields: [{ id: 'f1', objectDefId: 'o1', key: 'budget', label: '予算', type: 'number', options: [], formulaExpr: null, formulaReturnType: null, required: false, active: true, sort: 0, revision: 1 }, { id: 'f2', objectDefId: 'o1', key: 'double_budget', label: '倍額', type: 'formula', options: [], formulaExpr: 'record.budget * 2', formulaReturnType: 'number', required: false, active: true, sort: 1, revision: 1 }] }] });
    }
    if (method === 'GET' && path.startsWith('/api/page-layouts')) return jsonResponse(200, { items: [] });
    if (method === 'PUT' && path === '/api/page-layouts/deal') {
      savedLayout = body;
      return jsonResponse(200, { id: 'l1', objectKey: 'deal', name: body.name, sections: body.sections, isDefault: true, revision: 1 });
    }
    if (method === 'GET' && path === '/api/custom-objects/project/records') {
      return jsonResponse(200, { object: { id: 'o1', key: 'project', label: 'PJ', pluralLabel: 'PJ一覧', description: '', visibilityScope: 'owner_hierarchy', active: true, revision: 1, fields: [{ id: 'f1', objectDefId: 'o1', key: 'budget', label: '予算', type: 'number', options: [], formulaExpr: null, formulaReturnType: null, required: false, active: true, sort: 0, revision: 1 }, { id: 'f2', objectDefId: 'o1', key: 'double_budget', label: '倍額', type: 'formula', options: [], formulaExpr: 'record.budget * 2', formulaReturnType: 'number', required: false, active: true, sort: 1, revision: 1 }] }, items: [{ id: 'r1', objectDefId: 'o1', name: '導入A', ownerId: 'u1', ownerName: '青木', values: { budget: 500 }, computed: { double_budget: 1000 }, computedErrors: {}, version: 1, updatedAt: '' }] });
    }
    if (method === 'GET' && path === '/api/accounts') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, []);
    return jsonResponse(404, { error: 'not found' });
  };
  const l = await mount(PageLayoutsPanel, { say: () => {} });
  setNativeValue(l.container.querySelector('input[aria-label="表示項目 1"]'), 'name,amount');
  await act(async () => { l.container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.deepEqual(savedLayout?.sections[0].fields, ['name', 'amount']);
  await act(async () => { l.root.unmount(); });
  l.container.remove();

  const c = await mount(CustomObjects, { me: { user: { id: 'u1', name: '青木', role: '営業' }, isManager: false, isAdmin: false, capabilities: {}, team: [] }, owner: '', setOwner: () => {}, open: () => {}, go: () => {}, rev: 0, changed: () => {}, say: () => {} });
  assert.ok(c.container.textContent?.includes('導入A'));
  assert.ok(c.container.textContent?.includes('500'));
  assert.ok(c.container.textContent?.includes('1000'));
  assert.ok(c.container.querySelector('input[aria-label="レコード検索"]'));
  await act(async () => { c.root.unmount(); });
  c.container.remove();
});

test('PageLayoutsPanel generates unique section IDs after deleting a middle section', async () => {
  let savedLayout: any = null;
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/custom-objects') return jsonResponse(200, { items: [] });
    if (method === 'GET' && path.startsWith('/api/page-layouts')) return jsonResponse(200, { items: [] });
    if (method === 'PUT' && path === '/api/page-layouts/deal') {
      savedLayout = body;
      return jsonResponse(200, { id: 'l1', objectKey: 'deal', name: body.name, sections: body.sections, isDefault: true, revision: 1 });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const { root, container } = await mount(PageLayoutsPanel, { say: () => {} });
  const addBtn = buttonByText(container, 'セクションを追加')!;
  await act(async () => { addBtn.click(); });
  await act(async () => { addBtn.click(); });
  // Delete the middle section (index 1).
  const removeBtns = [...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('セクション削除'));
  assert.equal(removeBtns.length, 3);
  await act(async () => { (removeBtns[1] as HTMLButtonElement).click(); });
  await act(async () => { addBtn.click(); });
  await act(async () => { container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  const ids = savedLayout?.sections.map((s: any) => s.id) ?? [];
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids).size, 3, `expected unique section IDs, got ${ids.join(',')}`);
  await act(async () => { root.unmount(); });
  container.remove();
});

test('ContactForm omits denied fields from create and edit payloads', async () => {
  const sent: Array<{ method: string; path: string; body: any }> = [];
  handler = (method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    if ((method === 'POST' && path === '/api/contacts') || (method === 'PATCH' && path === '/api/contacts/c1')) {
      sent.push({ method, path, body });
      return jsonResponse(200, { id: 'c1', account_id: 'a1', name: body.name, version: 2 });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const me = {
    user: { id: 'u1', name: '青木', role: '営業' },
    team: [],
    isManager: false,
    isAdmin: false,
    stallDays: 14,
    capabilities: {},
    contactCreateFields: ['name', 'title', 'department', 'phone', 'mobile'],
    contactUpdateFields: ['name', 'title', 'department', 'phone', 'mobile'],
  };
  const accounts = [{ id: 'a1', name: 'テスト社' }];
  const createView = await mount(ContactForm, { contact: null, accounts, defaultAccountId: 'a1', me, onClose: () => {}, onSaved: () => {} });
  assert.equal(createView.container.querySelector('input[name="email"]'), null);
  setNativeValue(createView.container.querySelector('input[name="name"]'), '新規担当');
  await act(async () => { createView.container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.equal('email' in sent[0].body, false);
  await act(async () => { createView.root.unmount(); });
  createView.container.remove();

  const editView = await mount(ContactForm, { contact: { id: 'c1', account_id: 'a1', account_name: 'テスト社', name: '既存担当', version: 1, is_primary: false }, accounts, me, onClose: () => {}, onSaved: () => {} });
  assert.equal(editView.container.querySelector('input[name="email"]'), null);
  setNativeValue(editView.container.querySelector('input[name="name"]'), '更新担当');
  await act(async () => { editView.container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.equal('email' in sent[1].body, false);
  await act(async () => { editView.root.unmount(); });
  editView.container.remove();
});

test('CustomObjectsAdminPanel clears busy preview state when formula changes mid-flight', async () => {
  let resolveFirst!: (val: unknown) => void;
  let calls = 0;
  handler = (method, path) => {
    if (method === 'GET' && path.startsWith('/api/custom-objects')) {
      return jsonResponse(200, { items: [{ id: 'o1', key: 'project', label: 'PJ', pluralLabel: 'PJ一覧', description: '', visibilityScope: 'owner_hierarchy', active: true, revision: 1, fields: [] }] });
    }
    if (method === 'POST' && path === '/api/custom-objects/project/formula-preview') {
      calls += 1;
      if (calls === 1) {
        return new Promise((resolve) => { resolveFirst = resolve; });
      }
      return jsonResponse(200, { ok: true, value: 42 });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const { root, container } = await mount(CustomObjectsAdminPanel, { say: () => {} });
  setNativeValue(container.querySelector('select[aria-label="項目型"]'), 'formula');
  setNativeValue(container.querySelector('input[aria-label="数式"]'), '1 + 1');
  const previewBtn = buttonByText(container, '試算')!;
  await act(async () => { previewBtn.click(); });
  assert.equal(previewBtn.disabled, true);
  // Edit formula while first preview is in-flight -> busy state must clear so user can re-run.
  setNativeValue(container.querySelector('input[aria-label="数式"]'), '40 + 2');
  await flush(15);
  assert.equal(previewBtn.disabled, false);
  await act(async () => { previewBtn.click(); });
  await flush(35);
  assert.ok(container.textContent?.includes('42'));
  resolveFirst(jsonResponse(200, { ok: true, value: 999 }));
  await flush(25);
  assert.ok(container.textContent?.includes('42'));
  assert.equal(container.textContent?.includes('999'), false);
  await act(async () => { root.unmount(); });
  container.remove();
});

test('CustomObjects shows pagination controls when hasMore is true', async () => {
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/custom-objects') {
      return jsonResponse(200, { items: [{ id: 'o1', key: 'project', label: 'PJ', pluralLabel: 'PJ一覧', description: '', visibilityScope: 'owner_hierarchy', active: true, revision: 1, fields: [] }] });
    }
    if (method === 'GET' && path === '/api/custom-objects/project/records') {
      return jsonResponse(200, { object: { id: 'o1', key: 'project', label: 'PJ', pluralLabel: 'PJ一覧', description: '', visibilityScope: 'owner_hierarchy', active: true, revision: 1, fields: [] }, items: [{ id: 'r1', objectDefId: 'o1', name: 'Page1Item', ownerId: 'u1', ownerName: '青木', values: {}, computed: {}, computedErrors: {}, version: 1, updatedAt: '' }], hasMore: true, offset: 0, limit: 50 });
    }
    if (method === 'GET' && path === '/api/custom-objects/project/records?limit=50&offset=50') {
      return jsonResponse(200, { object: { id: 'o1', key: 'project', label: 'PJ', pluralLabel: 'PJ一覧', description: '', visibilityScope: 'owner_hierarchy', active: true, revision: 1, fields: [] }, items: [{ id: 'r2', objectDefId: 'o1', name: 'Page2Item', ownerId: 'u1', ownerName: '青木', values: {}, computed: {}, computedErrors: {}, version: 1, updatedAt: '' }], hasMore: false, offset: 50, limit: 50 });
    }
    if (method === 'GET' && path.startsWith('/api/page-layouts')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path === '/api/accounts') return jsonResponse(200, []);
    if (method === 'GET' && path === '/api/deals') return jsonResponse(200, []);
    return jsonResponse(404, { error: 'not found' });
  };
  const c = await mount(CustomObjects, { me: { user: { id: 'u1', name: '青木', role: '営業' }, isManager: false, isAdmin: false, capabilities: {}, team: [] }, owner: '', setOwner: () => {}, open: () => {}, go: () => {}, rev: 0, changed: () => {}, say: () => {} });
  assert.ok(c.container.textContent?.includes('Page1Item'));
  const nextBtn = buttonByText(c.container, '次へ')!;
  assert.ok(nextBtn && !nextBtn.disabled);
  await act(async () => { nextBtn.click(); });
  await flush(35);
  assert.ok(c.container.textContent?.includes('Page2Item'));
  await act(async () => { c.root.unmount(); });
  c.container.remove();
});
