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
let ContactForm: any;
let Contacts: any;
let RetentionPanel: any;
let useData: any;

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
  const contactsMod = await vite.ssrLoadModule('/src/views/Contacts.tsx');
  ContactForm = contactsMod.ContactForm;
  Contacts = contactsMod.Contacts;
  RetentionPanel = (await vite.ssrLoadModule('/src/views/Settings.tsx')).RetentionPanel;
  useData = (await vite.ssrLoadModule('/src/lib/api.ts')).useData;
});

after(async () => {
  await vite.close();
  dom.window.close();
});

test('ContactForm refuses editing anonymized contact and instructs creating a new contact', async () => {
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    return jsonResponse(500, { error: 'unexpected' });
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(React.createElement(ContactForm, {
        contact: {
          id: 'c1', account_id: 'a1', account_name: 'テスト株式会社', owner_id: 'u1', owner_name: '営業',
          name: '匿名化済み担当者', title: '', department: '', email: '', phone: '', mobile: '',
          is_primary: false, custom: {}, version: 2, anonymized: true,
        },
        accounts: [],
        me: { user: { id: 'u1', name: '営業', role: 'rep' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} },
        onClose: () => {},
        onSaved: () => {},
      }));
    });
    await flush();
    assert.match(host.textContent ?? '', /匿名化済みのため編集できません/);
    assert.match(host.textContent ?? '', /新しい担当者を作成してください/);
    assert.equal(host.querySelector('input[name="name"]'), null);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('RetentionPanel confirms with server policy + contactsWithDeals and distinguishes RETENTION_CONFLICT / LOCK_CONFLICT', async () => {
  const notices: Array<{ m: string; bad?: boolean }> = [];
  const confirms: string[] = [];
  let runMode: 'retention_conflict' | 'lock_conflict' | 'ok' = 'retention_conflict';
  let confirmAnswer = true;
  let getMode: 'ok' | 'fail' | 'delayed' = 'ok';
  let previewCount = 1;
  let releaseDelayedGet: (() => void) | null = null;
  const postBodies: any[] = [];
  const origConfirm = dom.window.confirm;
  dom.window.confirm = (msg?: string) => { confirms.push(String(msg ?? '')); return confirmAnswer; };

  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path === '/api/retention') {
      if (getMode === 'fail') return jsonResponse(500, { error: 'reload failed' });
      if (getMode === 'delayed') {
        await new Promise<void>((res) => { releaseDelayedGet = res; });
      }
      return jsonResponse(200, {
        policy: { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 180 },
        updatedAt: null,
        updatedBy: null,
        preview: { leads: 0, contacts: 0, contactsWithDeals: previewCount, deals: 1, syncedActivities: 0 },
      });
    }
    if (method === 'POST' && path === '/api/retention/run') {
      postBodies.push(body);
      if (runMode === 'retention_conflict') return jsonResponse(409, { error: 'changed', code: 'RETENTION_CONFLICT' });
      if (runMode === 'lock_conflict') return jsonResponse(409, { error: 'lock', code: 'LOCK_CONFLICT' });
      return jsonResponse(200, { kinds: body.kinds, counts: { leads: 0, contacts: previewCount, deals: 1, syncedActivities: 0 }, policy: body.confirmedPolicy });
    }
    return jsonResponse(200, []);
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(React.createElement(RetentionPanel, {
        say: (m: string, bad?: boolean) => notices.push({ m, bad }),
      }));
    });
    await flush();

    const runBtn = () => [...host.querySelectorAll('button')].find((b) => /確認したうえで保持ルールを実行|読み込み中|実行中/.test(b.textContent ?? '')) as HTMLButtonElement;

    // Unsaved form edits must NOT change confirm message or POST payload (server data.policy is used).
    const leadInput = host.querySelector('input[aria-label="リード保持日数"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
      setter.call(leadInput, '999');
      leadInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await flush();

    // Cancel path sends NO POST
    confirmAnswer = false;
    await act(async () => { runBtn().click(); });
    await flush();
    assert.equal(postBodies.length, 0, 'cancel must not send POST /retention/run');
    assert.ok(confirms[0].includes('リード 365日'), confirms[0]);

    // RETENTION_CONFLICT with delayed reload keeps Run disabled until fresh GET completes
    confirmAnswer = true;
    getMode = 'delayed';
    previewCount = 2;
    await act(async () => { runBtn().click(); });
    await flush();
    assert.equal(postBodies[0].confirmedContacts, 1);
    assert.deepEqual(postBodies[0].confirmedPolicy, { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 180 });
    assert.ok(confirms[1].includes('対象担当者 1件'), confirms[1]);
    assert.ok(confirms[1].includes('商談関係者のメモと主担当の指定も消えます'), confirms[1]);
    assert.ok(confirms[1].includes('担当者 1095日 / 商談 730日'), confirms[1]);
    assert.equal(runBtn().disabled, true, 'Run must stay disabled while reload is pending');
    releaseDelayedGet?.();
    await flush();
    assert.equal(runBtn().disabled, false);
    assert.ok(notices.some((n) => n.m.includes('再度確認')));
    assert.ok(host.textContent?.includes('担当者 2件'), 'updated preview count must render after reload');

    // RETENTION_CONFLICT with failed reload keeps Run disabled until explicit reload succeeds
    getMode = 'fail';
    await act(async () => { runBtn().click(); });
    await flush();
    assert.equal(runBtn().disabled, true, 'Run must stay disabled when reload failed');
    const reloadBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('再読み込み')) as HTMLButtonElement;
    assert.ok(reloadBtn, 'reload button must appear on failed refresh');
    getMode = 'ok';
    await act(async () => { reloadBtn.click(); });
    await flush();
    assert.equal(runBtn().disabled, false);

    // LOCK_CONFLICT shows retry guidance and never auto-retries
    runMode = 'lock_conflict';
    const beforeLock = postBodies.length;
    await act(async () => { runBtn().click(); });
    await flush();
    assert.ok(notices.some((n) => n.m.includes('ほかの処理と重なりました')));
    assert.equal(postBodies.length, beforeLock + 1, 'must not auto-retry on conflict');
    assert.equal(postBodies[beforeLock].confirmedContacts, 2, 'must use fresh preview count after reload');
  } finally {
    dom.window.confirm = origConfirm;
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('ContactDrawer syncs with reloaded contact list when contact becomes anonymized', async () => {
  let contactRow = {
    id: 'c1', account_id: 'a1', account_name: 'テスト株式会社', owner_id: 'u1', owner_name: '営業',
    name: '旧担当者氏名', title: '部長', department: '営業部', email: 'old-pii@example.test', phone: '03-1111-2222', mobile: '',
    is_primary: true, custom: {}, version: 1, anonymized: false,
  };
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.startsWith('/api/contacts')) return jsonResponse(200, [contactRow]);
    if (method === 'GET' && path.startsWith('/api/accounts')) return jsonResponse(200, [{ id: 'a1', name: 'テスト株式会社' }]);
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    return jsonResponse(200, []);
  };
  const props = {
    me: { user: { id: 'u1', name: '営業', role: 'rep' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} },
    rev: 1,
    changed: () => {},
    say: () => {},
    open: () => {},
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(Contacts, props)); });
    await flush();
    const rowBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('旧担当者氏名'))!;
    await act(async () => { rowBtn.click(); });
    await flush();
    assert.ok(host.textContent?.includes('old-pii@example.test'));
    assert.ok([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '編集'));

    // Reload list with anonymized contact
    contactRow = {
      ...contactRow,
      name: '匿名化済み担当者', title: '', department: '', email: '', phone: '', mobile: '',
      is_primary: false, version: 2, anonymized: true,
    };
    await act(async () => { root.render(React.createElement(Contacts, { ...props, rev: 2 })); });
    await flush();
    assert.equal(host.textContent?.includes('old-pii@example.test'), false, 'stale PII must be cleared from open drawer');
    assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '編集'), false, 'Edit button must disappear');
    assert.match(host.textContent ?? '', /匿名化済みのため編集できません/);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('ContactForm keeps starting version across background reload and surfaces 409 conflict (P1-05)', async () => {
  let contactRow = {
    id: 'c1', account_id: 'a1', account_name: 'テスト株式会社', owner_id: 'u1', owner_name: '営業',
    name: '担当者A', title: '部長', department: '営業部', email: 'a@example.test', phone: '03-1111-1111', mobile: '',
    is_primary: false, custom: {}, version: 1, anonymized: false,
  };
  const patchBodies: any[] = [];
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/contacts')) return jsonResponse(200, [contactRow]);
    if (method === 'GET' && path.startsWith('/api/accounts')) return jsonResponse(200, [{ id: 'a1', name: 'テスト株式会社' }]);
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    if (method === 'PATCH' && path === '/api/contacts/c1') {
      patchBodies.push(body);
      return jsonResponse(409, { error: 'ほかの人が先に更新しました。最新の内容を開き直してください。' });
    }
    return jsonResponse(200, []);
  };
  const props = {
    me: { user: { id: 'u1', name: '営業', role: 'rep' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} },
    rev: 1,
    changed: () => {},
    say: () => {},
    open: () => {},
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(Contacts, props)); });
    await flush();
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('担当者A'))!.click(); });
    await flush();
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '編集')!.click(); });
    await flush();

    // Another user updates phone and advances DB version to 2 while edit dialog is open
    contactRow = { ...contactRow, phone: '03-9999-9999', version: 2 };
    await act(async () => { root.render(React.createElement(Contacts, { ...props, rev: 2 })); });
    await flush();

    // Submit form -> MUST send starting version 1 (not polled version 2) and display 409 error
    const form = host.querySelector('form')!;
    await act(async () => {
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    assert.equal(patchBodies.length, 1);
    assert.equal(patchBodies[0].version, 1, 'PATCH must send version captured when editing started');
    assert.match(host.textContent ?? '', /ほかの人が先に更新しました/);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('RestoreDialog closes and clears old name when archived contact becomes anonymized on reload (P2-09)', async () => {
  const notices: Array<{ m: string; bad?: boolean }> = [];
  let contactRow = {
    id: 'c-arch', account_id: 'a1', account_name: 'テスト株式会社', owner_id: 'u1', owner_name: '営業',
    name: '復元前の旧氏名', title: '', department: '', email: '', phone: '', mobile: '',
    is_primary: false, custom: {}, version: 1, archived_at: '2026-01-01T00:00:00Z', anonymized: false,
  };
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.startsWith('/api/contacts')) return jsonResponse(200, [contactRow]);
    if (method === 'GET' && path.startsWith('/api/accounts')) return jsonResponse(200, [{ id: 'a1', name: 'テスト株式会社' }]);
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    return jsonResponse(200, []);
  };
  const props = {
    me: { user: { id: 'u1', name: '営業', role: 'rep' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} },
    rev: 1,
    changed: () => {},
    say: (m: string, bad?: boolean) => notices.push({ m, bad }),
    open: () => {},
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(Contacts, props)); });
    await flush();
    const archBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('アーカイブ済み'))!;
    await act(async () => { archBtn.click(); });
    await flush();
    const restoreBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '復元')!;
    await act(async () => { restoreBtn.click(); });
    await flush();
    assert.ok(host.querySelector('[role="dialog"]') || host.textContent?.includes('復元しますか'), 'restore dialog should open');

    // Retention runs and anonymizes the archived contact while dialog is open
    contactRow = { ...contactRow, name: '匿名化済み担当者', version: 2, anonymized: true };
    await act(async () => { root.render(React.createElement(Contacts, { ...props, rev: 2 })); });
    await flush();
    assert.equal(host.textContent?.includes('復元前の旧氏名'), false, 'stale contact name must disappear');
    assert.equal(host.textContent?.includes('復元しますか'), false, 'restore confirmation dialog must close');
    assert.ok(notices.some((n) => n.m.includes('復元確認を閉じました')));
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('RetentionPanel offers reload recovery button after initial GET failure (P2-10)', async () => {
  let failInitial = true;
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/retention') {
      if (failInitial) return jsonResponse(500, { error: 'initial load failed' });
      return jsonResponse(200, {
        policy: { leadArchiveDays: 365, contactAnonymizeDays: 1095, dealArchiveDays: 730, syncedActivityPurgeDays: 180 },
        updatedAt: null,
        updatedBy: null,
        preview: { leads: 0, contacts: 0, contactsWithDeals: 1, deals: 1, syncedActivities: 0 },
      });
    }
    return jsonResponse(200, []);
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(RetentionPanel, { say: () => {} })); });
    await flush();
    const reloadBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('再読み込み')) as HTMLButtonElement;
    assert.ok(reloadBtn, 'reload button must be rendered when initial GET fails');
    failInitial = false;
    await act(async () => { reloadBtn.click(); });
    await flush();
    assert.ok(host.textContent?.includes('担当者 1件'), 'panel must recover after clicking reload');
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('Already-anonymized archived contact can be restored from UI (P2-09)', async () => {
  const restorePosts: any[] = [];
  const contactRow = {
    id: 'c-anon-arch', account_id: 'a1', account_name: 'テスト株式会社', owner_id: 'u1', owner_name: '営業',
    name: '匿名化済み担当者', title: '', department: '', email: '', phone: '', mobile: '',
    is_primary: false, custom: {}, version: 3, archived_at: '2026-01-01T00:00:00Z', anonymized: true,
  };
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/contacts')) return jsonResponse(200, [contactRow]);
    if (method === 'GET' && path.startsWith('/api/accounts')) return jsonResponse(200, [{ id: 'a1', name: 'テスト株式会社' }]);
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    if (method === 'POST' && path === '/api/contacts/c-anon-arch/restore') {
      restorePosts.push(body);
      return jsonResponse(200, { id: 'c-anon-arch', restored: true });
    }
    return jsonResponse(200, []);
  };
  const props = {
    me: { user: { id: 'u1', name: '営業', role: 'rep' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} },
    rev: 1,
    changed: () => {},
    say: () => {},
    open: () => {},
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(Contacts, props)); });
    await flush();
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('アーカイブ済み'))!.click(); });
    await flush();
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '復元')!.click(); });
    await flush();
    const confirmBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '復元する') as HTMLButtonElement;
    assert.ok(confirmBtn, 'restore dialog must remain open for already-anonymized contact');
    await act(async () => { confirmBtn.click(); });
    await flush();
    assert.equal(restorePosts.length, 1);
    assert.equal(restorePosts[0].version, 3);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('ArchiveContact confirmation closes on version change and sends starting version otherwise (P2-11)', async () => {
  const notices: Array<{ m: string; bad?: boolean }> = [];
  const archivePosts: any[] = [];
  let contactRow = {
    id: 'c1', account_id: 'a1', account_name: 'テスト株式会社', owner_id: 'u1', owner_name: '営業',
    name: 'アーカイブ対象', title: '', department: '', email: 'a@example.test', phone: '', mobile: '',
    is_primary: false, custom: {}, version: 1, anonymized: false,
  };
  fetchHandler = async (method, path, body) => {
    if (method === 'GET' && path.startsWith('/api/contacts')) return jsonResponse(200, [contactRow]);
    if (method === 'GET' && path.startsWith('/api/accounts')) return jsonResponse(200, [{ id: 'a1', name: 'テスト株式会社' }]);
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    if (method === 'POST' && path === '/api/contacts/c1/archive') {
      archivePosts.push(body);
      return jsonResponse(200, { id: 'c1', archived: true });
    }
    return jsonResponse(200, []);
  };
  const props = {
    me: { user: { id: 'u1', name: '営業', role: 'rep' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} },
    rev: 1,
    changed: () => {},
    say: (m: string, bad?: boolean) => notices.push({ m, bad }),
    open: () => {},
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(Contacts, props)); });
    await flush();
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('アーカイブ対象'))!.click(); });
    await flush();
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ')!.click(); });
    await flush();
    assert.ok(host.textContent?.includes('アーカイブしますか'));

    // Version advances while archive dialog is open -> dialog closes with notice
    contactRow = { ...contactRow, version: 2 };
    await act(async () => { root.render(React.createElement(Contacts, { ...props, rev: 2 })); });
    await flush();
    assert.equal(host.textContent?.includes('アーカイブしますか'), false, 'archive confirmation must close on version change');
    assert.ok(notices.some((n) => n.m.includes('アーカイブ確認を閉じました')));

    // Re-open archive dialog and confirm -> sends current version 2
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブ')!.click(); });
    await flush();
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'アーカイブする')!.click(); });
    await flush();
    assert.equal(archivePosts.length, 1);
    assert.equal(archivePosts[0].version, 2);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('useData ignores out-of-order stale contact list response so anonymized PII does not reappear (P2-12)', async () => {
  let reqMode: 'stale' | 'delay-once' | 'fresh' = 'stale';
  let resolveStale!: (v: any) => void;
  const staleRow = {
    id: 'c1', account_id: 'a1', account_name: 'テスト株式会社', owner_id: 'u1', owner_name: '営業',
    name: '匿名化前の旧氏名', title: '部長', department: '営業部', email: 'stale-pii@example.test', phone: '', mobile: '',
    is_primary: true, custom: {}, version: 1, anonymized: false,
  };
  const freshRow = {
    ...staleRow,
    name: '匿名化済み担当者', title: '', department: '', email: '', is_primary: false, version: 2, anonymized: true,
  };
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path.startsWith('/api/contacts')) {
      if (reqMode === 'delay-once') {
        reqMode = 'fresh';
        return new Promise((res) => { resolveStale = res; });
      }
      if (reqMode === 'fresh') return jsonResponse(200, [freshRow]);
      return jsonResponse(200, [staleRow]);
    }
    if (method === 'GET' && path.startsWith('/api/accounts')) return jsonResponse(200, [{ id: 'a1', name: 'テスト株式会社' }]);
    if (method === 'GET' && path.startsWith('/api/custom-fields')) return jsonResponse(200, []);
    return jsonResponse(200, []);
  };
  const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  const props = {
    me: { user: { id: 'u1', name: '営業', role: 'rep' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} },
    rev: 0,
    changed: () => {},
    say: () => {},
    open: () => {},
  };
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(Contacts, props)); });
    await flush();
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('匿名化前の旧氏名'))!.click(); });
    await flush();
    assert.ok(host.textContent?.includes('stale-pii@example.test'));

    // Trigger delayed stale request then fresh anonymized request in same effect
    reqMode = 'delay-once';
    await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange')); });
    await flush(10);
    await act(async () => { document.dispatchEvent(new dom.window.Event('visibilitychange')); });
    await flush();
    assert.equal(host.textContent?.includes('stale-pii@example.test'), false, 'fresh response should clear PII');
    assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '編集'), false);

    // Late resolution of stale request must NOT restore old PII or Edit button
    assert.ok(resolveStale, 'delayed stale request should have been captured');
    await act(async () => { resolveStale(jsonResponse(200, [staleRow])); });
    await flush();
    assert.equal(host.textContent?.includes('stale-pii@example.test'), false, 'late stale response must be ignored');
    assert.equal(host.textContent?.includes('匿名化前の旧氏名'), false, 'late stale name must be ignored');
    assert.equal([...host.querySelectorAll('button')].some((b) => b.textContent?.trim() === '編集'), false, 'Edit button must not reappear');
  } finally {
    if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
    else delete (document as any).hidden;
    await act(async () => { root.unmount(); });
    host.remove();
  }
});

test('useData suppresses overlapping background polls so slow responses still populate the view', async () => {
  let calls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((res) => { releaseFirst = res; });
  fetchHandler = async (method, path) => {
    if (method === 'GET' && path === '/api/slow-poll-test') {
      calls += 1;
      if (calls === 1) {
        await firstGate;
        return jsonResponse(200, { label: 'first-slow-value' });
      }
      return jsonResponse(200, { label: `poll-${calls}` });
    }
    return jsonResponse(200, {});
  };
  const origHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  function Probe() {
    const { data } = useData('/slow-poll-test', { pollMs: 30 });
    return React.createElement('div', { 'data-testid': 'probe' }, data ? data.label : 'loading');
  }
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(React.createElement(Probe)); });
    await flush(100); // > 3x pollMs while first request is still in flight
    assert.equal(calls, 1, 'background poll must not start while initial request is in flight');
    assert.equal(host.textContent, 'loading');

    await act(async () => { releaseFirst(); });
    await flush(10);
    assert.equal(host.textContent, 'first-slow-value', 'slow initial response must still update state');

    // Subsequent poll runs once inFlight is cleared
    await flush(60);
    assert.ok(calls >= 2, 'subsequent poll must resume after in-flight request completes');
    assert.match(host.textContent ?? '', /^poll-\d+$/);
  } finally {
    if (origHidden) Object.defineProperty(document, 'hidden', origHidden);
    else delete (document as any).hidden;
    await act(async () => { root.unmount(); });
    host.remove();
  }
});
