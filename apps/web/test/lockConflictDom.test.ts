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
let DealDrawer: any;
let CaseDrawer: any;
let AttachmentsPanel: any;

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
  if (w.HTMLDialogElement?.prototype && !w.HTMLDialogElement.prototype.showModal) {
    w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event('close')); };
  }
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
  DealDrawer = (await vite.ssrLoadModule('/src/views/DealDrawer.tsx')).DealDrawer;
  CaseDrawer = (await vite.ssrLoadModule('/src/views/Cases.tsx')).CaseDrawer;
  AttachmentsPanel = (await vite.ssrLoadModule('/src/ui/AttachmentsPanel.tsx')).AttachmentsPanel;
});

after(async () => {
  await vite.close();
  dom.window.close();
});

test('DealDrawer omits reload-discards-edits hint on LOCK_CONFLICT and keeps it on stale 409', async () => {
  const baseDeal = {
    id: '00000000-0000-4000-8000-0000000000d1',
    name: 'テスト商談',
    account_id: '00000000-0000-4000-8000-0000000000a1',
    account_name: 'テスト取引先',
    owner_id: '00000000-0000-4000-8000-0000000000u1',
    owner_name: '営業 太郎',
    stage: 'contact',
    amount: 100000,
    close_date: '2027-06-30',
    next_step: '初期次の一手',
    next_step_due_date: null,
    lost_reason: '',
    primary_contact_id: null,
    custom: {},
    version: 1,
    is_open: true,
    is_stalled: false,
    is_overdue: false,
    is_next_step_overdue: false,
    quiet_days: 0,
    events: [],
  };
  let patchResp = { status: 409, body: { error: 'ほかの処理と重なりました。もう一度お試しください。', code: 'LOCK_CONFLICT', errorId: 'err_1' } };
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === `/api/deals/${baseDeal.id}`) return jsonResponse(200, baseDeal);
    if (method === 'PATCH' && path === `/api/deals/${baseDeal.id}`) return jsonResponse(patchResp.status, patchResp.body);
    if (method === 'GET' && path.startsWith('/api/assistant/status')) return jsonResponse(200, { enabled: false });
    if (method === 'GET' && path.includes('/timeline')) return jsonResponse(200, { scope: {}, viewId: 'v1', accessVersion: 1, entries: [], nextCursor: null, capabilities: {} });
    if (method === 'GET' && path.startsWith('/api/contacts')) return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/deals/') && path.endsWith('/contacts')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path.startsWith('/api/attachments')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path.startsWith('/api/deals/') && path.endsWith('/proposals')) return jsonResponse(200, { enabled: false, openProposals: [] });
    if (method === 'GET' && path.startsWith('/api/deals/') && path.endsWith('/agent-drafts')) return jsonResponse(200, { drafts: [] });
    if (method === 'GET' && path.startsWith('/api/deals/') && path.endsWith('/team')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path.startsWith('/api/users')) return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/pipelines')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path.startsWith('/api/quotes')) return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/tasks')) return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/email-templates')) return jsonResponse(200, { items: [] });
    if (method === 'GET' && path.startsWith('/api/deal-summary')) return jsonResponse(200, { enabled: false });
    return jsonResponse(200, { items: [] });
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const me = {
    user: { id: '00000000-0000-4000-8000-0000000000u1', name: '営業 太郎', role: '営業' },
    isAdmin: false,
    isManager: false,
    permissions: { dealWritableFields: ['name', 'stage', 'amount', 'close_date', 'next_step', 'lost_reason', 'primary_contact_id', 'owner_id'] },
    visibleUsers: [{ id: '00000000-0000-4000-8000-0000000000u1', name: '営業 太郎', role: '営業' }],
  };
  try {
    await act(async () => {
      root.render(React.createElement(DealDrawer, {
        id: baseDeal.id,
        me,
        users: me.visibleUsers,
        onClose: () => {},
        changed: () => {},
        say: () => {},
      }));
    });
    await flush(80);

    const nameInput = container.querySelector('input[name="name"]') as HTMLInputElement;
    assert.ok(nameInput, 'deal name input rendered');
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(nameInput, '編集中商談名');
      nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });

    const saveBtn = [...container.querySelectorAll('button[type="submit"]')].find((b) => b.textContent?.includes('保存')) as HTMLButtonElement;
    assert.ok(saveBtn, 'save button rendered');
    await act(async () => { saveBtn.click(); });
    await flush(60);

    const alert1 = container.querySelector('[role="alert"]')?.textContent ?? '';
    assert.ok(alert1.includes('ほかの処理と重なりました'), `LOCK_CONFLICT message shown: ${alert1}`);
    assert.equal(alert1.includes('「読み直す」を押すと、入力中の内容は消えます'), false, 'no reload-discards-edits suffix on LOCK_CONFLICT');
    assert.equal(nameInput.value, '編集中商談名', 'user input preserved');

    patchResp = { status: 409, body: { error: 'ほかの人が先に更新しました。最新の内容を読み直してください。', code: 'STALE_DEAL_VERSION', errorId: 'err_2' } };
    await act(async () => { saveBtn.click(); });
    await flush(60);
    const alert2 = container.querySelector('[role="alert"]')?.textContent ?? '';
    assert.ok(alert2.includes('「読み直す」を押すと、入力中の内容は消えます'), `stale 409 keeps reload hint: ${alert2}`);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('CaseDetailModal does not flag reload conflict on LOCK_CONFLICT, but keeps conflict flag on stale PATCH and archive 409', async () => {
  const caseDetail = {
    id: '00000000-0000-4000-8000-0000000000c1',
    case_number: 'CS-001',
    account_id: '00000000-0000-4000-8000-0000000000a1',
    account_name: 'テスト取引先',
    contact_id: null,
    contact_name: null,
    contract_id: null,
    contract_number: null,
    asset_id: null,
    asset_code: null,
    product_id: null,
    product_code: null,
    subject: 'テストケース',
    description: '内容',
    category: 'inquiry',
    priority: 'normal',
    status: 'new',
    due_at: null,
    root_cause: '',
    corrective_action: '',
    action_due_date: null,
    rma_number: '',
    owner_id: '00000000-0000-4000-8000-0000000000u1',
    owner_name: '営業 太郎',
    version: 1,
    overdue: false,
    events: [],
    created_at: '2027-01-01T00:00:00Z',
    updated_at: '2027-01-01T00:00:00Z',
  };
  let nextResp = { status: 409, body: { error: 'ほかの処理と重なりました。もう一度お試しください。', code: 'LOCK_CONFLICT', errorId: 'err_1' } };
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === `/api/cases/${caseDetail.id}`) return jsonResponse(200, caseDetail);
    if (method === 'PATCH' && path === `/api/cases/${caseDetail.id}`) return jsonResponse(nextResp.status, nextResp.body);
    if (method === 'POST' && path === `/api/cases/${caseDetail.id}/archive`) return jsonResponse(nextResp.status, nextResp.body);
    return jsonResponse(200, {});
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(CaseDrawer, {
        id: caseDetail.id,
        onClose: () => {},
        onChanged: () => {},
        say: () => {},
      }));
    });
    await flush(80);

    const statusBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('対応中')) as HTMLButtonElement;
    assert.ok(statusBtn, 'status button rendered');
    await act(async () => { statusBtn.click(); });
    await flush(50);

    const text1 = container.textContent ?? '';
    assert.ok(text1.includes('ほかの処理と重なりました'), `LOCK_CONFLICT message displayed: ${text1}`);
    assert.equal(text1.includes('最新を読み直す'), false, 'no reload-conflict button on LOCK_CONFLICT');

    // Stale 409 on PATCH triggers reload-conflict button
    nextResp = { status: 409, body: { error: 'ほかの人が先に更新しました。', code: 'CONFLICT', errorId: 'err_2' } };
    await act(async () => { statusBtn.click(); });
    await flush(50);
    assert.ok((container.textContent ?? '').includes('最新を読み直す'), 'stale 409 shows reload button');

    // Case archive 409 keeps reload-conflict button even with LOCK_CONFLICT (unchanged existing behavior)
    await act(async () => {
      const reloadBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('最新を読み直す')) as HTMLButtonElement;
      reloadBtn?.click();
    });
    await flush(50);
    nextResp = { status: 409, body: { error: 'ほかの処理と重なりました。', code: 'LOCK_CONFLICT', errorId: 'err_3' } };
    const archiveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('アーカイブ')) as HTMLButtonElement;
    assert.ok(archiveBtn, 'archive button rendered');
    await act(async () => { archiveBtn.click(); });
    await flush(50);
    assert.ok((container.textContent ?? '').includes('最新を読み直す'), 'archive 409 keeps conflict button');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('AttachmentsPanel keeps selected file and offers one-click retry on LOCK_CONFLICT', async () => {
  let uploadCount = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.startsWith('/api/attachments')) return jsonResponse(200, { items: [] });
    if (method === 'POST' && path === '/api/attachments') {
      uploadCount += 1;
      if (uploadCount === 1) {
        return jsonResponse(409, { error: 'ほかの処理と重なりました。もう一度お試しください。', code: 'LOCK_CONFLICT', errorId: 'err_a1' });
      }
      return jsonResponse(201, {
        id: '00000000-0000-4000-8000-0000000000f1',
        objectType: 'contact',
        objectId: '00000000-0000-4000-8000-0000000000k1',
        fileName: 'memo.txt',
        contentType: 'text/plain',
        sizeBytes: 5,
        uploaderName: '営業 太郎',
        createdAt: '2027-01-01T00:00:00Z',
      });
    }
    return jsonResponse(200, { items: [] });
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, {
        objectType: 'contact',
        objectId: '00000000-0000-4000-8000-0000000000k1',
        canWrite: true,
      }));
    });
    await flush(50);

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    assert.ok(fileInput, 'file input rendered');
    const file = new dom.window.File(['hello'], 'memo.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await flush(60);

    assert.equal(uploadCount, 1);
    const retryBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('もう一度アップロード')) as HTMLButtonElement;
    assert.ok(retryBtn, 'retry button rendered after LOCK_CONFLICT');
    assert.ok((container.textContent ?? '').includes('memo.txt'), 'selected file name shown');

    await act(async () => { retryBtn.click(); });
    await flush(60);
    assert.equal(uploadCount, 2, 'retry re-uploaded without re-selecting file');
    assert.equal([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('もう一度アップロード')), false, 'retry button cleared after success');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('AttachmentsPanel keeps selected file and retry button even when a delayed list GET resolves after LOCK_CONFLICT, and clears on target switch', async () => {
  let uploadCount = 0;
  let resolveInitialGet!: () => void;
  let firstGet = true;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.startsWith('/api/attachments')) {
      if (firstGet) {
        firstGet = false;
        await new Promise<void>((r) => { resolveInitialGet = r; });
      }
      return jsonResponse(200, { items: [] });
    }
    if (method === 'POST' && path === '/api/attachments') {
      uploadCount += 1;
      return jsonResponse(409, { error: 'ほかの処理と重なりました。もう一度お試しください。', code: 'LOCK_CONFLICT', errorId: 'err_a2' });
    }
    return jsonResponse(200, { items: [] });
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, {
        objectType: 'contact',
        objectId: '00000000-0000-4000-8000-0000000000k1',
        canWrite: true,
      }));
    });
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new dom.window.File(['hello'], 'delayed.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await flush(40);
    assert.equal(uploadCount, 1);

    // Resolve delayed initial GET AFTER upload returned LOCK_CONFLICT.
    await act(async () => { resolveInitialGet(); });
    await flush(40);
    assert.ok(
      [...container.querySelectorAll('button')].some((b) => b.textContent?.includes('もう一度アップロード')),
      'retry button must stay visible after delayed list GET resolves',
    );
    assert.ok((container.textContent ?? '').includes('delayed.txt'));

    // Switching target record clears pending retryFile.
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, {
        objectType: 'contact',
        objectId: '00000000-0000-4000-8000-0000000000k2',
        canWrite: true,
      }));
    });
    await flush(40);
    assert.equal(
      [...container.querySelectorAll('button')].some((b) => b.textContent?.includes('もう一度アップロード')),
      false,
      'retry button must clear when switching target record',
    );
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('AttachmentsPanel ignores delayed POST LOCK_CONFLICT after switching target record so retry never uploads to the wrong record', async () => {
  const postTargets: string[] = [];
  let resolveUploadA!: () => void;
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/attachments')) return jsonResponse(200, { items: [] });
    if (method === 'POST' && path === '/api/attachments') {
      const targetId = body instanceof FormData ? String(body.get('objectId') ?? '') : '';
      postTargets.push(targetId);
      if (targetId.endsWith('k1')) {
        await new Promise<void>((r) => { resolveUploadA = r; });
        return jsonResponse(409, { error: 'ほかの処理と重なりました。もう一度お試しください。', code: 'LOCK_CONFLICT', errorId: 'err_a3' });
      }
      return jsonResponse(201, {
        id: '00000000-0000-4000-8000-0000000000f9',
        objectType: 'account',
        objectId: targetId,
        fileName: 'from-a.txt',
        contentType: 'text/plain',
        sizeBytes: 5,
        uploaderName: '営業 太郎',
        createdAt: '2027-01-01T00:00:00Z',
      });
    }
    return jsonResponse(200, { items: [] });
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, {
        objectType: 'account',
        objectId: '00000000-0000-4000-8000-0000000000k1',
        canWrite: true,
      }));
    });
    await flush(30);

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new dom.window.File(['hello'], 'from-a.txt', { type: 'text/plain' });
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    });
    await flush(20);
    assert.deepEqual(postTargets, ['00000000-0000-4000-8000-0000000000k1']);

    // Switch component to record B BEFORE record A's POST completes.
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, {
        objectType: 'account',
        objectId: '00000000-0000-4000-8000-0000000000k2',
        canWrite: true,
      }));
    });
    await flush(30);

    // Resolve record A's POST with 409 LOCK_CONFLICT.
    await act(async () => { resolveUploadA(); });
    await flush(40);

    assert.equal(
      [...container.querySelectorAll('button')].some((b) => b.textContent?.includes('もう一度アップロード')),
      false,
      'stale POST LOCK_CONFLICT from record A must not display retry button on record B',
    );
    assert.deepEqual(postTargets, ['00000000-0000-4000-8000-0000000000k1'], 'no POST should have been sent to record B');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('AttachmentsPanel ignores stale POST across A->B->A switch and clears previous items on target switch even if new GET fails', async () => {
  let resolveFirstA!: () => void;
  let resolveSecondA!: () => void;
  let uploadCount = 0;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.includes('objectId=00000000-0000-4000-8000-0000000000k1')) {
      return jsonResponse(200, {
        items: [{
          id: '00000000-0000-4000-8000-0000000000f1',
          objectType: 'account',
          objectId: '00000000-0000-4000-8000-0000000000k1',
          fileName: 'record-a-existing.txt',
          contentType: 'text/plain',
          sizeBytes: 10,
          uploaderName: '営業 太郎',
          createdAt: '2027-01-01T00:00:00Z',
        }],
      });
    }
    if (method === 'GET' && path.includes('objectId=00000000-0000-4000-8000-0000000000k2')) {
      return jsonResponse(500, { error: '取得に失敗しました。' });
    }
    if (method === 'POST' && path === '/api/attachments') {
      uploadCount += 1;
      if (uploadCount === 1) {
        await new Promise<void>((r) => { resolveFirstA = r; });
        return jsonResponse(409, { error: 'ほかの処理と重なりました。', code: 'LOCK_CONFLICT', errorId: 'err_old' });
      }
      await new Promise<void>((r) => { resolveSecondA = r; });
      return jsonResponse(201, {
        id: '00000000-0000-4000-8000-0000000000f2',
        objectType: 'account',
        objectId: '00000000-0000-4000-8000-0000000000k1',
        fileName: 'second.txt',
        contentType: 'text/plain',
        sizeBytes: 6,
        uploaderName: '営業 太郎',
        createdAt: '2027-01-01T00:00:00Z',
      });
    }
    return jsonResponse(200, { items: [] });
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, { objectType: 'account', objectId: '00000000-0000-4000-8000-0000000000k1', canWrite: true }));
    });
    await flush(30);
    assert.ok((container.textContent ?? '').includes('record-a-existing.txt'));

    // Start first.txt upload on A
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', { value: [new dom.window.File(['first'], 'first.txt', { type: 'text/plain' })], configurable: true });
    await act(async () => { fileInput.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await flush(20);

    // Switch to B where GET fails: A's items must be cleared immediately!
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, { objectType: 'account', objectId: '00000000-0000-4000-8000-0000000000k2', canWrite: true }));
    });
    await flush(30);
    assert.equal((container.textContent ?? '').includes('record-a-existing.txt'), false, 'items from record A must be cleared when switching to B even if B GET fails');
    assert.ok((container.textContent ?? '').includes('取得に失敗しました。'));

    // Switch back to A (fresh remounted inner component) and start second.txt upload
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, { objectType: 'account', objectId: '00000000-0000-4000-8000-0000000000k1', canWrite: true }));
    });
    await flush(30);
    const fileInput2 = container.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(fileInput2, 'files', { value: [new dom.window.File(['second'], 'second.txt', { type: 'text/plain' })], configurable: true });
    await act(async () => { fileInput2.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await flush(20);
    assert.equal(uploadCount, 2);

    // Resolve stale first.txt POST with 409 LOCK_CONFLICT: must NOT show retry button or clear busy!
    await act(async () => { resolveFirstA(); });
    await flush(30);
    assert.equal((container.textContent ?? '').includes('first.txt'), false, 'stale first.txt LOCK_CONFLICT must not reappear after A->B->A');
    assert.equal([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('もう一度アップロード')), false);
    assert.ok((container.textContent ?? '').includes('送信中…'), 'second.txt upload must remain busy');

    await act(async () => { resolveSecondA(); });
    await flush(30);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('AttachmentsPanel isolates delayed DELETE error from new target upload and ignores stale GET within same target', async () => {
  let resolveDelA!: () => void;
  let resolveFirstGetB!: () => void;
  let resolveUploadB!: () => void;
  let getBCount = 0;
  const origConfirm = dom.window.confirm;
  dom.window.confirm = () => true;
  (globalThis as any).confirm = () => true;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.includes('objectId=00000000-0000-4000-8000-0000000000k1')) {
      return jsonResponse(200, {
        items: [{
          id: '00000000-0000-4000-8000-0000000000d1',
          objectType: 'account',
          objectId: '00000000-0000-4000-8000-0000000000k1',
          fileName: 'a-file.txt',
          contentType: 'text/plain',
          sizeBytes: 5,
          uploaderName: '営業 太郎',
          createdAt: '2027-01-01T00:00:00Z',
        }],
      });
    }
    if (method === 'DELETE' && path === '/api/attachments/00000000-0000-4000-8000-0000000000d1') {
      await new Promise<void>((r) => { resolveDelA = r; });
      return jsonResponse(500, { error: '削除失敗A' });
    }
    if (method === 'GET' && path.includes('objectId=00000000-0000-4000-8000-0000000000k2')) {
      getBCount += 1;
      if (getBCount === 1) {
        await new Promise<void>((r) => { resolveFirstGetB = r; });
        return jsonResponse(200, { items: [] });
      }
      return jsonResponse(200, {
        items: [{
          id: '00000000-0000-4000-8000-0000000000b2',
          objectType: 'account',
          objectId: '00000000-0000-4000-8000-0000000000k2',
          fileName: 'new-b.txt',
          contentType: 'text/plain',
          sizeBytes: 5,
          uploaderName: '営業 太郎',
          createdAt: '2027-01-01T00:00:00Z',
        }],
      });
    }
    if (method === 'POST' && path === '/api/attachments') {
      await new Promise<void>((r) => { resolveUploadB = r; });
      return jsonResponse(201, {
        id: '00000000-0000-4000-8000-0000000000b2',
        objectType: 'account',
        objectId: '00000000-0000-4000-8000-0000000000k2',
        fileName: 'new-b.txt',
        contentType: 'text/plain',
        sizeBytes: 5,
        uploaderName: '営業 太郎',
        createdAt: '2027-01-01T00:00:00Z',
      });
    }
    return jsonResponse(200, { items: [] });
  };

  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, { objectType: 'account', objectId: '00000000-0000-4000-8000-0000000000k1', canWrite: true }));
    });
    await flush(30);

    // Start DELETE on A (pending)
    const buttonsA = [...container.querySelectorAll('li button')] as HTMLButtonElement[];
    const delBtn = buttonsA[1]!;
    await act(async () => { delBtn.click(); });
    await flush(20);

    // Switch to B (new inner component instance; first GET on B stays pending)
    await act(async () => {
      root.render(React.createElement(AttachmentsPanel, { objectType: 'account', objectId: '00000000-0000-4000-8000-0000000000k2', canWrite: true }));
    });
    await flush(20);
    assert.equal((container.textContent ?? '').includes('a-file.txt'), false, 'record A items cleared immediately on remount');

    // Start upload on B
    const fileInputB = container.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(fileInputB, 'files', { value: [new dom.window.File(['new-b'], 'new-b.txt', { type: 'text/plain' })], configurable: true });
    await act(async () => { fileInputB.dispatchEvent(new dom.window.Event('change', { bubbles: true })); });
    await flush(20);
    assert.ok((container.textContent ?? '').includes('送信中…'));

    // Resolve delayed DELETE error from A -> must NOT leak error or clear busy on B!
    await act(async () => { resolveDelA(); });
    await flush(30);
    assert.equal((container.textContent ?? '').includes('削除失敗A'), false, 'delayed DELETE error from A must not show on B');
    assert.ok((container.textContent ?? '').includes('送信中…'), 'B upload must stay busy');

    // Resolve upload on B -> triggers second GET (which resolves with new-b.txt)
    await act(async () => { resolveUploadB(); });
    await flush(30);
    assert.ok((container.textContent ?? '').includes('new-b.txt'));

    // Now resolve stale first GET on B (returning []) -> must NOT overwrite newer list!
    await act(async () => { resolveFirstGetB(); });
    await flush(30);
    assert.ok((container.textContent ?? '').includes('new-b.txt'), 'stale earlier GET must not overwrite newer attachment list');
  } finally {
    dom.window.confirm = origConfirm;
    delete (globalThis as any).confirm;
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
