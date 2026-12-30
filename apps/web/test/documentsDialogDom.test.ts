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
let DocumentsDialog: any;
let handler: (method: string, path: string, body: any) => any;

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const flush = async (ms = 25) => {
  await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
};

async function mount(Component: any, props: Record<string, any>) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(Component, props)); });
  await flush(40);
  return { root, container };
}

before(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8790/' });
  const w = dom.window as any;
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'ShadowRoot', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'FormData', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLDialogElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'customElements', 'MutationObserver']) {
    try { Object.defineProperty(globalThis, key, { value: w[key] ?? w, configurable: true, writable: true }); } catch { /* already provided */ }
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
    if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = init.body; } }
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
  DocumentsDialog = (await vite.ssrLoadModule('/src/ui/DocumentsDialog.tsx')).DocumentsDialog;
});

after(async () => {
  await vite.close();
  dom.window.close();
});

const baseDoc = (id: string, title: string, version = 2) => ({
  id, deal_id: 'deal-1', account_id: null, title,
  doc: { id, version: 1, title, blocks: [] },
  version,
  created_by: 'u-1', created_by_name: '青木 陽',
  updated_by: 'u-1', updated_by_name: '青木 陽',
  created_at: '2026-12-30T00:00:00Z', updated_at: '2026-12-30T01:00:00Z',
});

const makeMe = (canArchive: boolean) => ({
  user: { id: 'u-1', name: '青木 陽', role: '営業' },
  team: [], isManager: false, isAdmin: false, stallDays: 14,
  capabilities: { NoteDocument: { read: true, create: true, update: true, archive: canArchive } },
});

test('DocumentsDialog archive button respects NoteDocument.archive capability and canWrite prop', async () => {
  const docs = [baseDoc('doc-1', '確認用議事録')];
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/deals/deal-1/documents') return jsonResponse(200, docs);
    return jsonResponse(404, { error: 'not found' });
  };

  // No capability -> hidden
  {
    const inst = await mount(DocumentsDialog, { parentType: 'deal', parentId: 'deal-1', me: makeMe(false), onClose() {} });
    try {
      const btn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ');
      assert.equal(btn, undefined, 'archive button hidden without capability');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }

  // Capability true, but canWrite false -> hidden
  {
    const inst = await mount(DocumentsDialog, { parentType: 'deal', parentId: 'deal-1', me: makeMe(true), canWrite: false, onClose() {} });
    try {
      const btn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ');
      assert.equal(btn, undefined, 'archive button hidden when canWrite is false');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }

  // Capability true + existing doc -> visible; switching to 新しい議事録 hides it
  {
    const inst = await mount(DocumentsDialog, { parentType: 'deal', parentId: 'deal-1', me: makeMe(true), onClose() {} });
    try {
      const btn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ');
      assert.ok(btn, 'archive button visible for authorized existing doc');
      const newBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('新しい議事録')) as HTMLButtonElement;
      await act(async () => { newBtn.click(); });
      await flush(25);
      const btnOnNew = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ');
      assert.equal(btnOnNew, undefined, 'archive button hidden on new unsaved doc');
    } finally {
      await act(async () => { inst.root.unmount(); });
      inst.container.remove();
    }
  }
});

test('DocumentsDialog archive confirmation dialog: AI draft warning, Escape/Cancel focus return, success reload, and 409 conflict handling', async () => {
  let docs = [baseDoc('doc-1', '根拠議事録1', 3), baseDoc('doc-2', '残る議事録2', 1)];
  let conflictNext = false;
  let changedCalls = 0;
  const archiveCalls: Array<{ id: string; version: number }> = [];

  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/deals/deal-1/documents') return jsonResponse(200, docs);
    if (method === 'POST' && path.endsWith('/archive')) {
      const id = path.split('/')[3]!;
      archiveCalls.push({ id, version: body.version });
      if (conflictNext) {
        return jsonResponse(409, { error: 'ほかの人が先に更新しました。' });
      }
      docs = docs.filter((d) => d.id !== id);
      return jsonResponse(200, baseDoc(id, 'archived', body.version + 1));
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const inst = await mount(DocumentsDialog, {
    parentType: 'deal', parentId: 'deal-1', initialDocId: 'doc-1', me: makeMe(true),
    onClose() {}, onChanged() { changedCalls += 1; },
  });
  try {
    // Open confirmation dialog
    const archiveBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ') as HTMLButtonElement;
    assert.ok(archiveBtn);
    await act(async () => { archiveBtn.click(); });
    await flush(25);

    const confirmDialog = [...dom.window.document.querySelectorAll('dialog')].find((d) => d.getAttribute('aria-label') === '議事録をアーカイブ') as HTMLDialogElement;
    assert.ok(confirmDialog, 'archive confirmation dialog must open');
    assert.ok(confirmDialog.textContent?.includes('未処理のAIの下書きは、内容と根拠が見えなくなり、修正や確定ができなくなります'), 'must warn about pending AI drafts');
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), 'やめる', 'initial focus moves to safe やめる button');

    // Cancel returns focus to アーカイブ button
    const cancelBtn = [...confirmDialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'やめる') as HTMLButtonElement;
    await act(async () => { cancelBtn.click(); });
    await flush(25);
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), 'アーカイブ', 'Cancel restores focus to アーカイブ');
    assert.equal(archiveCalls.length, 0);

    // Reopen and simulate Esc (dialog cancel + close) -> focus returns to アーカイブ button
    await act(async () => { archiveBtn.click(); });
    await flush(25);
    const confirmDialog2 = [...dom.window.document.querySelectorAll('dialog')].find((d) => d.getAttribute('aria-label') === '議事録をアーカイブ') as HTMLDialogElement;
    await act(async () => {
      const ev = new dom.window.Event('cancel', { cancelable: true });
      confirmDialog2.dispatchEvent(ev);
      if (!ev.defaultPrevented) confirmDialog2.close();
    });
    await flush(25);
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), 'アーカイブ', 'Esc restores focus to アーカイブ');

    // Simulate 409 version conflict -> displays exact conflict alert and focuses 読み直す
    conflictNext = true;
    await act(async () => { archiveBtn.click(); });
    await flush(25);
    const confirmExecConflict = [...dom.window.document.querySelectorAll('dialog[aria-label="議事録をアーカイブ"] button')].find((b) => b.textContent?.trim() === 'アーカイブする') as HTMLButtonElement;
    await act(async () => { confirmExecConflict.click(); });
    await flush(40);
    assert.equal(archiveCalls.length, 1);
    assert.deepEqual(archiveCalls[0], { id: 'doc-1', version: 3 });
    assert.ok(dom.window.document.querySelector('[role="alert"]')?.textContent?.includes('「読み直す」で最新の一覧を取得できます。'), '409 shows conflict reload message');
    assert.equal(dom.window.document.activeElement?.textContent?.trim(), '読み直す', '409 moves focus to 読み直す button');

    // Archive succeeds -> reloads list, calls onChanged, moves focus to remaining document button
    conflictNext = false;
    const archiveBtnAfter = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ') as HTMLButtonElement;
    await act(async () => { archiveBtnAfter.click(); });
    await flush(25);
    const confirmExecOk = [...dom.window.document.querySelectorAll('dialog[aria-label="議事録をアーカイブ"] button')].find((b) => b.textContent?.trim() === 'アーカイブする') as HTMLButtonElement;
    await act(async () => { confirmExecOk.click(); });
    await flush(50);
    assert.equal(archiveCalls.length, 2);
    assert.equal(changedCalls, 1);
    assert.ok(dom.window.document.body.textContent?.includes('議事録をアーカイブしました。'));
    assert.equal(dom.window.document.body.textContent?.includes('根拠議事録1'), false, 'archived doc removed from list');
    assert.ok(dom.window.document.activeElement?.textContent?.includes('残る議事録2'), 'focus moves to remaining doc in list');
  } finally {
    await act(async () => { inst.root.unmount(); });
    inst.container.remove();
  }
});

test('DocumentsDialog defers list focus restore until refreshed GET completes (remaining doc and empty list)', async () => {
  let docs = [baseDoc('doc-a', '先に消す議事録', 1), baseDoc('doc-b', '残る議事録', 1)];
  let deferNextGet = false;
  let resolveDeferredGet: ((v: any) => void) | null = null;

  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/deals/deal-1/documents') {
      if (deferNextGet) {
        deferNextGet = false;
        return new Promise((resolve) => { resolveDeferredGet = resolve; });
      }
      return jsonResponse(200, docs);
    }
    if (method === 'POST' && path.endsWith('/archive')) {
      const id = path.split('/')[3]!;
      docs = docs.filter((d) => d.id !== id);
      deferNextGet = true;
      return jsonResponse(200, baseDoc(id, 'archived', body.version + 1));
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const inst = await mount(DocumentsDialog, {
    parentType: 'deal', parentId: 'deal-1', initialDocId: 'doc-a', me: makeMe(true), onClose() {},
  });
  try {
    // 1. Archive doc-a while refresh GET is delayed -> modal stays open until GET resolves, then focus lands on doc-b.
    const archiveBtn1 = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ') as HTMLButtonElement;
    await act(async () => { archiveBtn1.click(); });
    await flush(20);
    const exec1 = [...dom.window.document.querySelectorAll('dialog[aria-label="議事録をアーカイブ"] button')].find((b) => b.textContent?.trim() === 'アーカイブする') as HTMLButtonElement;
    await act(async () => { exec1.click(); });
    await flush(25);
    assert.ok(resolveDeferredGet, 'refresh GET should be in flight');
    assert.ok(dom.window.document.querySelector('dialog[aria-label="議事録をアーカイブ"]'), 'confirm dialog stays open until refresh finishes');
    await act(async () => { resolveDeferredGet!(jsonResponse(200, docs)); resolveDeferredGet = null; });
    await flush(35);
    assert.equal(dom.window.document.querySelector('dialog[aria-label="議事録をアーカイブ"]'), null, 'confirm dialog closes after refresh');
    assert.ok(dom.window.document.activeElement?.textContent?.includes('残る議事録'), 'focus lands on remaining doc after deferred GET');

    // 2. Archive final doc-b while refresh GET is delayed -> focus lands on 「新しい議事録」.
    const archiveBtn2 = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ') as HTMLButtonElement;
    await act(async () => { archiveBtn2.click(); });
    await flush(20);
    const exec2 = [...dom.window.document.querySelectorAll('dialog[aria-label="議事録をアーカイブ"] button')].find((b) => b.textContent?.trim() === 'アーカイブする') as HTMLButtonElement;
    await act(async () => { exec2.click(); });
    await flush(25);
    assert.ok(resolveDeferredGet, 'second refresh GET should be in flight');
    await act(async () => { resolveDeferredGet!(jsonResponse(200, docs)); resolveDeferredGet = null; });
    await flush(35);
    assert.ok(dom.window.document.activeElement?.textContent?.includes('新しい議事録'), 'focus lands on new-document button when list becomes empty');
  } finally {
    await act(async () => { inst.root.unmount(); });
    inst.container.remove();
  }
});
