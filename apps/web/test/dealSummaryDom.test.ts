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
let DealSummaryPanel: any;
let DocumentsDialog: any;
let TimelineFeed: any;
let handler: (method: string, path: string, body: any, signal?: AbortSignal) => any;

const jsonResponse = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});
const flush = async (ms = 30) => {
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
    return handler(method, url.pathname + url.search, body, init.signal);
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
  DealSummaryPanel = (await vite.ssrLoadModule('/src/ui/DealSummaryPanel.tsx')).DealSummaryPanel;
  DocumentsDialog = (await vite.ssrLoadModule('/src/ui/DocumentsDialog.tsx')).DocumentsDialog;
  TimelineFeed = (await vite.ssrLoadModule('/src/ui/TimelineFeed.tsx')).TimelineFeed;
});

after(async () => {
  await vite.close();
  dom.window.close();
});

test('DealSummaryPanel renders plain text, shows external-send disclosure, hides AI badge when sent=0, and clears on switch', async () => {
  const openedDocs: string[] = [];
  const focusedEvents: string[] = [];
  let returnEmpty = false;
  handler = (method, path) => {
    if (method === 'GET' && path.endsWith('/summary/availability')) {
      return jsonResponse(200, { available: true, model: 'gpt-6-luna' });
    }
    if (method === 'POST' && path.endsWith('/summary')) {
      if (returnEmpty) {
        return jsonResponse(200, {
          requestId: 'req-empty',
          aiGenerated: false,
          generatedAt: '2026-12-30T10:00:00.000Z',
          model: 'gpt-6-luna',
          reasoningEffort: 'medium',
          counts: { readableTotal: 1, sent: 0, excluded: 1, excludedManifest: 0, excludedPolicy: 0, excludedOversized: 1, excludedTruncated: 0 },
          invalidRefTotalDropped: 0,
          sections: { timeline: [], agreements: [], openIssues: [], notInRecords: [] },
        });
      }
      return jsonResponse(200, {
        requestId: 'req-1',
        aiGenerated: true,
        generatedAt: '2026-12-30T10:00:00.000Z',
        model: 'gpt-6-luna',
        reasoningEffort: 'medium',
        counts: { readableTotal: 5, sent: 3, excluded: 2, excludedManifest: 0, excludedPolicy: 0, excludedOversized: 1, excludedTruncated: 1 },
        invalidRefTotalDropped: 1,
        sections: {
          timeline: [{ text: '<img src=x onerror=alert(1)> 経緯', refs: [{ ref: 'R1', kind: 'note_document', docId: 'doc-1', label: '議事録A' }], droppedInvalidRefCount: 1 }],
          agreements: [],
          openIssues: [{ text: '未解決課題', refs: [{ ref: 'R2', kind: 'deal_event', eventId: '42', eventKind: 'note', label: '活動（note）' }], droppedInvalidRefCount: 0 }],
          notInRecords: [{ text: '今回AIに渡した範囲には記載なし', refs: [], droppedInvalidRefCount: 0 }],
        },
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount(DealSummaryPanel, {
    dealId: 'd1',
    userId: 'u1',
    onOpenDocument: (id: string) => openedDocs.push(id),
    onFocusActivity: (id: string) => focusedEvents.push(id),
  });

  // P3-02: external send disclosure shown near button.
  assert.ok(container.textContent?.includes('OpenAI API'));
  assert.ok(container.textContent?.includes('30 日'));

  const btn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('経緯を要約'));
  await act(async () => { btn!.click(); });
  await flush(40);

  assert.equal(container.querySelector('img'), null, 'HTML must be rendered as plain text');
  assert.ok(container.textContent?.includes('<img src=x onerror=alert(1)> 経緯'));
  assert.ok(container.textContent?.includes('AIが作成'));
  assert.ok(container.textContent?.includes('長すぎるため除外 1件'));
  assert.ok(container.textContent?.includes('容量超過で除外 1件'));
  assert.ok(container.textContent?.includes('無効な出典番号 1件を除外'));
  assert.ok(container.textContent?.includes('出典なし'));

  const docChip = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('議事録A'));
  const evtChip = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('活動（note）'));
  docChip?.click();
  evtChip?.click();
  assert.deepEqual(openedDocs, ['doc-1']);
  assert.deepEqual(focusedEvents, ['42']);

  // P3-02: sent=0 hides AIが作成 badge.
  returnEmpty = true;
  await act(async () => { btn!.click(); });
  await flush(40);
  assert.ok(!container.textContent?.includes('AIが作成'));
  assert.ok(container.textContent?.includes('AI呼び出しを行っていません'));

  // Restored Round 1: switching dealId clears in-memory summary immediately.
  returnEmpty = false;
  await act(async () => { btn!.click(); });
  await flush(40);
  assert.ok(container.textContent?.includes('未解決課題'));
  await act(async () => {
    root.render(React.createElement(DealSummaryPanel, {
      dealId: 'd2',
      userId: 'u1',
      onOpenDocument: (id: string) => openedDocs.push(id),
      onFocusActivity: (id: string) => focusedEvents.push(id),
    }));
  });
  await flush(40);
  assert.ok(!container.textContent?.includes('未解決課題'));
  assert.ok(!container.textContent?.includes('<img src=x onerror=alert(1)>'));

  await act(async () => { root.unmount(); });
});

test('P2-07: DocumentsDialog strictInitialDoc keeps 閲覧できません even after clicking 読み直す', async () => {
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/documents') {
      return jsonResponse(200, [
        {
          id: 'other-doc',
          deal_id: 'd1',
          account_id: null,
          title: '別の議事録',
          doc: { id: 'other-doc', version: 1, title: '別の議事録', blocks: [] },
          version: 1,
          created_by: 'u1',
          created_by_name: 'PO',
          updated_by: 'u1',
          updated_by_name: 'PO',
          created_at: '2026-12-30T00:00:00Z',
          updated_at: '2026-12-30T00:00:00Z',
        },
      ]);
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount(DocumentsDialog, {
    parentType: 'deal',
    parentId: 'd1',
    initialDocId: 'missing-doc',
    strictInitialDoc: true,
    onClose: () => {},
  });
  assert.ok(dom.window.document.body.textContent?.includes('閲覧できません'));
  assert.ok(!container.querySelector('main')?.textContent?.includes('別の議事録'));

  const reloadBtn = [...dom.window.document.querySelectorAll('button')].find((b) => b.textContent?.includes('読み直す'));
  assert.ok(reloadBtn);
  await act(async () => { reloadBtn!.click(); });
  await flush(40);
  assert.ok(dom.window.document.body.textContent?.includes('閲覧できません'));
  assert.ok(!container.querySelector('main')?.textContent?.includes('別の議事録'));
  await act(async () => { root.unmount(); });
});

test('P2-08: TimelineFeed re-authorizes clicked activity via single-event API (200 shows body, 404 shows 閲覧できません)', async () => {
  let allow = true;
  let calls = 0;
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/deals/d1/timeline/context') {
      return jsonResponse(200, {
        scope: { tenantId: 't1', subject: { type: 'deal', id: 'd1' } },
        viewerKey: 'u1',
        capabilities: { commentAudiences: ['internal'], maxCommentBytes: 6000 },
      });
    }
    if (method === 'GET' && path === '/api/deals/d1/timeline/events/77') {
      calls += 1;
      if (!allow) return jsonResponse(404, { error: '活動が見つかりません。' });
      return jsonResponse(200, {
        entry: {
          id: 'evt_77',
          summary: '電話を記録しました',
          content: { body: { text: '範囲外の出典活動本文' } },
          recordedAt: '2026-12-01T00:00:00.000Z',
          actor: { label: 'PO' },
        },
      });
    }
    return jsonResponse(200, { entries: [], nextCursor: null });
  };

  const { root, container } = await mount(TimelineFeed, {
    dealId: 'd1',
    focusEventId: { id: '77', nonce: 1 },
  });
  await flush(40);
  assert.equal(calls, 1);
  assert.ok(container.textContent?.includes('範囲外の出典活動本文'));

  allow = false;
  await act(async () => {
    root.render(React.createElement(TimelineFeed, {
      dealId: 'd1',
      focusEventId: { id: '77', nonce: 2 },
    }));
  });
  await flush(40);
  assert.equal(calls, 2);
  assert.ok(container.textContent?.includes('閲覧できません'));
  assert.ok(!container.textContent?.includes('範囲外の出典活動本文'));
  await act(async () => { root.unmount(); });
});
