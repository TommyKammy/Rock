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
let WebToLeadPanel: any;
let EmailTemplatesPanel: any;
let SendEmailModal: any;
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
  if (w.HTMLDialogElement) {
    w.HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    w.HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.removeAttribute('open'); };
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
  WebToLeadPanel = (await vite.ssrLoadModule('/src/views/WebToLeadPanel.tsx')).WebToLeadPanel;
  EmailTemplatesPanel = (await vite.ssrLoadModule('/src/views/EmailTemplatesPanel.tsx')).EmailTemplatesPanel;
  SendEmailModal = (await vite.ssrLoadModule('/src/ui/SendEmailModal.tsx')).SendEmailModal;
});

after(async () => {
  await vite?.close();
  dom?.window.close();
});

test('WebToLeadPanel shows custom honeypot field in sample snippet and clears token after delete', async () => {
  let forms: any[] = [];
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/web-to-lead/forms') return jsonResponse(200, { items: forms });
    if (method === 'GET' && path === '/api/admin/org/users') return jsonResponse(200, [{ id: 'u1', name: '青木', active: true }]);
    if (method === 'POST' && path === '/api/web-to-lead/forms') {
      const f = { id: 'f1', name: body.name, slug: body.slug, tokenPrefix: 'rock_w2l_...abc123', defaultOwnerId: 'u1', defaultOwnerName: '青木', defaultSource: 'web', allowedOrigins: [], honeypotField: body.honeypotField, enabled: false, submissionCount: 0, lastSubmittedAt: null, updatedAt: '2026-12-29T00:00:00Z' };
      forms = [f];
      return jsonResponse(201, { ...f, token: 'rock_w2l_secret_once' });
    }
    if (method === 'DELETE' && path === '/api/web-to-lead/forms/f1') {
      forms = [];
      return jsonResponse(200, { ok: true });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const { root, container } = await mount(WebToLeadPanel, { say: () => {} });
  setNativeValue(container.querySelector('input[aria-label="フォーム名"]'), '資料請求');
  setNativeValue(container.querySelector('input[aria-label="フォームスラッグ"]'), 'docs');
  const hpInput = container.querySelector('input[aria-label="ハニーポット項目名"]') ?? [...container.querySelectorAll('input')].find((i) => (i as HTMLInputElement).value === '_hp');
  assert.ok(hpInput);
  setNativeValue(hpInput, 'bot_trap');
  await act(async () => { container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.ok(container.textContent?.includes('rock_w2l_secret_once'));
  assert.ok(container.textContent?.includes('"bot_trap":""'));
  const delBtn = buttonByText(container, '削除');
  assert.ok(delBtn);
  await act(async () => { delBtn.click(); });
  await flush(35);
  assert.ok(!container.textContent?.includes('rock_w2l_secret_once'));
  await act(async () => { root.unmount(); });
  container.remove();
});

test('EmailTemplatesPanel hides shared toggle for rep and allows template creation', async () => {
  const created: any[] = [];
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/email-templates') return jsonResponse(200, { items: created });
    if (method === 'POST' && path === '/api/email-templates') {
      const t = { id: 't1', ...body, createdBy: 'u1', createdByName: '青木', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' };
      created.push(t);
      return jsonResponse(201, t);
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const me = { user: { id: 'u1', name: '青木', role: '営業' }, isManager: false, isAdmin: false, capabilities: {}, team: [] };
  const { root, container } = await mount(EmailTemplatesPanel, { me, say: () => {} });
  assert.ok(!container.textContent?.includes('全社共有テンプレートにする'));
  setNativeValue(container.querySelector('input[aria-label="テンプレート名"]'), 'フォローメール');
  setNativeValue(container.querySelector('input[aria-label="件名テンプレート"]'), 'ご案内');
  setNativeValue(container.querySelector('textarea[aria-label="本文テンプレート"]'), 'お世話になっております。');
  await act(async () => { container.querySelector('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.ok(container.textContent?.includes('フォローメール'));
  await act(async () => { root.unmount(); });
  container.remove();
});

test('SendEmailModal applies rendered template and surfaces recorded=false warning', async () => {
  let sentBody: any = null;
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/sync/connections') {
      return jsonResponse(200, { items: [{ id: 'c1', provider: 'google', accountEmail: 'aoki@example.jp', enabled: true, hasToken: true }] });
    }
    if (method === 'GET' && path === '/api/email-templates') {
      return jsonResponse(200, { items: [{ id: 't1', name: '見積送付', category: 'quote', subjectTemplate: '{{deal.name}}', bodyTemplate: '{{contact.name}}様', shared: true, createdBy: 'm1', createdByName: '課長', createdAt: '', updatedAt: '' }] });
    }
    if (method === 'POST' && path === '/api/email-templates/t1/render') {
      return jsonResponse(200, { templateId: 't1', templateName: '見積送付', subject: '新CRM案件', body: '佐藤様' });
    }
    if (method === 'POST' && path === '/api/sync/send-email') {
      sentBody = body;
      return jsonResponse(200, { ok: true, provider: 'google', messageId: 'm-1', recorded: false, warning: '商談履歴への記録に失敗しました。' });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const { root, container } = await mount(SendEmailModal, {
    dealId: 'd1',
    dealName: '新CRM案件',
    contacts: [
      { id: 'ct1', name: '佐藤', email: 'sato@customer.jp' },
      { id: 'ct2', name: 'メール未登録', email: '' },
    ],
    onClose: () => {},
    onSent: () => {},
    say: () => {},
  });
  const contactSelect = container.querySelector('select[aria-label="担当者から選択"]')!;
  assert.equal((container.querySelector('input[aria-label="宛先メールアドレス"]') as HTMLInputElement).value, 'sato@customer.jp');
  setNativeValue(contactSelect, 'ct2');
  await flush(10);
  assert.equal((container.querySelector('input[aria-label="宛先メールアドレス"]') as HTMLInputElement).value, '');
  setNativeValue(contactSelect, 'ct1');
  await flush(10);
  assert.equal((container.querySelector('input[aria-label="宛先メールアドレス"]') as HTMLInputElement).value, 'sato@customer.jp');
  const tplSelect = container.querySelector('select[aria-label="テンプレートを差し込む"]')!;
  setNativeValue(tplSelect, 't1');
  await flush(35);
  assert.equal((container.querySelector('input[aria-label="件名"]') as HTMLInputElement).value, '新CRM案件');
  const sendBtn = buttonByText(container, 'メールを送信');
  assert.ok(sendBtn);
  await act(async () => { sendBtn.closest('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
  await flush(35);
  assert.equal(sentBody?.to, 'sato@customer.jp');
  assert.ok(container.textContent?.includes('商談履歴への記録に失敗しました。'));
  assert.equal(sendBtn.disabled, true);
  await act(async () => { root.unmount(); });
  container.remove();
});

test('SendEmailModal discards stale template render response when contact changes during pending render', async () => {
  let resolveRender!: (res: any) => void;
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/sync/connections') {
      return jsonResponse(200, { items: [{ id: 'c1', provider: 'google', accountEmail: 'aoki@example.jp', enabled: true, hasToken: true }] });
    }
    if (method === 'GET' && path === '/api/email-templates') {
      return jsonResponse(200, { items: [{ id: 't1', name: '見積送付', category: 'quote', subjectTemplate: '{{deal.name}}', bodyTemplate: '{{contact.name}}様', shared: true, createdBy: 'm1', createdByName: '課長', createdAt: '', updatedAt: '' }] });
    }
    if (method === 'POST' && path === '/api/email-templates/t1/render') {
      return new Promise((resolve) => { resolveRender = resolve; });
    }
    return jsonResponse(404, { error: 'not found' });
  };
  const { root, container } = await mount(SendEmailModal, {
    dealId: 'd1',
    dealName: '新CRM案件',
    contacts: [
      { id: 'ct1', name: '佐藤', email: 'sato@customer.jp' },
      { id: 'ct2', name: '鈴木', email: 'suzuki@customer.jp' },
    ],
    onClose: () => {},
    onSent: () => {},
    say: () => {},
  });
  const tplSelect = container.querySelector('select[aria-label="テンプレートを差し込む"]') as HTMLSelectElement;
  const contactSelect = container.querySelector('select[aria-label="担当者から選択"]') as HTMLSelectElement;
  setNativeValue(tplSelect, 't1');
  await flush(10);
  assert.ok(resolveRender);
  // Switch contact before render resolves.
  setNativeValue(contactSelect, 'ct2');
  await flush(10);
  assert.equal((container.querySelector('input[aria-label="宛先メールアドレス"]') as HTMLInputElement).value, 'suzuki@customer.jp');
  assert.equal(tplSelect.value, '');
  // Now resolve the stale render for ct1.
  await act(async () => {
    resolveRender(jsonResponse(200, { templateId: 't1', templateName: '見積送付', subject: '佐藤向け件名', body: '佐藤様' }));
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal((container.querySelector('input[aria-label="件名"]') as HTMLInputElement).value, '');
  assert.equal((container.querySelector('textarea[aria-label="本文"]') as HTMLTextAreaElement).value, '');
  assert.equal((container.querySelector('input[aria-label="宛先メールアドレス"]') as HTMLInputElement).value, 'suzuki@customer.jp');
  await act(async () => { root.unmount(); });
  container.remove();
});

test('SendEmailModal treats transport and response-decode failures on send as unknown delivery outcomes', async () => {
  for (const mode of ['network', 'bad_json'] as const) {
    handler = (method, path) => {
      if (method === 'GET' && path === '/api/sync/connections') {
        return jsonResponse(200, { items: [{ id: 'c1', provider: 'google', accountEmail: 'aoki@example.jp', enabled: true, hasToken: true }] });
      }
      if (method === 'GET' && path === '/api/email-templates') {
        return jsonResponse(200, { items: [] });
      }
      if (method === 'POST' && path === '/api/sync/send-email') {
        if (mode === 'network') throw new TypeError('Failed to fetch');
        return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } };
      }
      return jsonResponse(404, { error: 'not found' });
    };
    const { root, container } = await mount(SendEmailModal, {
      dealId: 'd1',
      dealName: '新CRM案件',
      contacts: [{ id: 'ct1', name: '佐藤', email: 'sato@customer.jp' }],
      onClose: () => {},
      onSent: () => {},
      say: () => {},
    });
    setNativeValue(container.querySelector('input[aria-label="件名"]'), 'テスト件名');
    setNativeValue(container.querySelector('textarea[aria-label="本文"]'), 'テスト本文');
    const sendBtn = buttonByText(container, 'メールを送信')!;
    await act(async () => { sendBtn.closest('form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })); });
    await flush(35);
    assert.equal(sendBtn.disabled, true, `send button must stay disabled on ${mode}`);
    assert.ok(container.textContent?.includes('送信済みフォルダーを確認してください'), `warning must show on ${mode}`);
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
