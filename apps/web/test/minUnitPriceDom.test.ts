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
let ProductsPanel: any;
let Quotes: any;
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
  for (const key of ['window', 'document', 'HTMLElement', 'Element', 'Node', 'Event', 'CustomEvent', 'MouseEvent', 'KeyboardEvent', 'DOMException', 'FormData', 'HTMLFormElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLDialogElement', 'getComputedStyle', 'sessionStorage', 'localStorage', 'customElements', 'MutationObserver']) {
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
  ProductsPanel = (await vite.ssrLoadModule('/src/views/ProductsPanel.tsx')).ProductsPanel;
  Quotes = (await vite.ssrLoadModule('/src/views/Quotes.tsx')).Quotes;
});

after(async () => {
  await vite.close();
});

test('ProductsPanel renders min_unit_price, filters unset products, and displays save warnings', async () => {
  let savedPayload: any = null;
  handler = (method, path, body) => {
    if (method === 'GET' && path === '/api/products?active=all') {
      return jsonResponse(200, [
        { id: 'p1', code: 'P-SET', name: '設定済商品', category: '標準', unit: '式', unit_price: 100000, min_unit_price: 85001, cost_price: 50000, default_tax_rate_bp: 1000, billing_cycle: 'one_time', description: '', active: true, version: 1, created_at: '2026-12-30T00:00:00Z', updated_at: '2026-12-30T00:00:00Z' },
        { id: 'p2', code: 'P-UNSET', name: '未設定商品', category: '標準', unit: '式', unit_price: 120000, min_unit_price: null, cost_price: 50000, default_tax_rate_bp: 1000, billing_cycle: 'one_time', description: '', active: true, version: 1, created_at: '2026-12-30T00:00:00Z', updated_at: '2026-12-30T00:00:00Z' },
      ]);
    }
    if (method === 'POST' && path === '/api/products') {
      savedPayload = body;
      return jsonResponse(201, {
        id: 'p3', ...body, unit_price: body.unitPrice, min_unit_price: body.minUnitPrice, cost_price: body.costPrice,
        default_tax_rate_bp: 1000, billing_cycle: 'one_time', version: 1, created_at: '2026-12-30T00:00:00Z', updated_at: '2026-12-30T00:00:00Z',
        warnings: [{ code: 'MIN_PRICE_BELOW_COST', message: '最低単価が原価を下回っています。承認なしで赤字見積になる可能性があります。' }],
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount(ProductsPanel, { isAdmin: true, changed() {}, say() {} });
  try {
    assert.ok(container.textContent?.includes('¥85,001'), container.textContent ?? '');
    assert.ok(container.textContent?.includes('未設定'));

    // Filter to unset only
    const filterSelect = container.querySelector('select[aria-label="最低単価で絞り込み"]') as HTMLSelectElement;
    assert.ok(filterSelect);
    await act(async () => { setNativeValue(filterSelect, 'unset'); });
    await flush(15);
    assert.ok(container.textContent?.includes('P-UNSET'));
    assert.equal(container.textContent?.includes('P-SET'), false);

    // Submit a new product and confirm warning banner renders
    const codeInput = container.querySelector('input[placeholder="例：PRD-001"]') as HTMLInputElement;
    const nameInput = container.querySelector('input[placeholder="例：スタンダードプラン年額"]') as HTMLInputElement;
    const minInput = container.querySelector('input[placeholder="未設定"]') as HTMLInputElement;
    const form = container.querySelector('form')!;
    await act(async () => {
      setNativeValue(codeInput, 'P-WARN');
      setNativeValue(nameInput, '警告商品');
      setNativeValue(minInput, '40000');
    });
    const numberInputs = [...container.querySelectorAll('form input[type="number"]')] as HTMLInputElement[];
    await act(async () => {
      setNativeValue(numberInputs[0], '100000');
      setNativeValue(numberInputs[2], '50000');
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush(35);
    assert.equal(savedPayload?.minUnitPrice, 40000);
    const statusBanner = container.querySelector('[role="status"]');
    assert.ok(statusBanner?.textContent?.includes('最低単価が原価を下回っています'));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('Quotes drawer renders below_min_price, hides absent hash/policy, and displays cost overflow', async () => {
  const quoteRow = {
    id: 'q1', deal_id: 'd1', quote_number: 'Q-2026-0100', title: 'テスト見積', status: 'pending_approval',
    valid_until: '2027-06-30', notes: '', subtotal: 100000, discount_total: 8000, total: 92000,
    tax_rounding: 'floor', tax_total: 9200, grand_total: 101200, is_adopted: false,
    hash_version: 3, approval_reasons: ['below_min_price'], requires_approval: true, threshold_bp: 500,
    content_revision: 1, version: 2, confirmed_by: null, confirmed_at: null,
    created_by: 'u1', created_at: '2026-12-30T00:00:00Z', updated_at: '2026-12-30T00:00:00Z',
    deal_name: '商談A', deal_owner_id: 'u1', owner_name: '青木', creator_name: '青木', linesCount: 1,
    cost_total_overflow: true, cost_total: null, gross_profit: null, gross_margin_bp: null,
    latest_approval: {
      id: 'a1', quote_id: 'q1', content_revision: 1, engine: 'host', run_id: null, status: 'pending',
      step_no: 1, total_steps: 1, requested_by: 'u1', requested_by_name: '青木',
      requested_at: '2026-12-30T00:00:00Z', decided_by: null, decided_by_name: null, decided_at: null,
      decision_note: '', updated_at: '2026-12-30T00:00:00Z',
    },
  };
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/quotes') return jsonResponse(200, [quoteRow]);
    if (method === 'GET' && path === '/api/quotes/q1') {
      return jsonResponse(200, {
        ...quoteRow,
        deal_stage: 'proposal',
        tax_breakdown: [{ tax_rate_bp: 1000, taxable_amount: 92000, tax_amount: 9200 }],
        lines: [{
          id: 'l1', line_no: 1, product_id: 'p1', description: '商品A', quantity: 1,
          base_list_unit_price: 100000, price_book_unit_price: null, list_unit_price: 100000,
          min_unit_price: 95000, unit_price: 92000, discount_bp: 0, gross_amount: 100000,
          discount_amount: 8000, net_amount: 92000, tax_rate_bp: 1000, billing_cycle: 'one_time',
        }],
        approvals: [quoteRow.latest_approval],
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const me = { user: { id: 'u1', name: '青木', role: 'rep' }, team: [], isManager: false, isAdmin: false, stallDays: 14, capabilities: {} };
  const { root, container } = await mount(Quotes, { me, rev: 0, changed() {}, say() {} });
  try {
    const openBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Q-2026-0100')) as HTMLButtonElement;
    assert.ok(openBtn);
    await act(async () => { openBtn.click(); });
    await flush(35);

    const text = dom.window.document.body.textContent ?? '';
    assert.ok(text.includes('最低単価を下回る'), text);
    assert.ok(text.includes('上限（1兆円）超過'), text);
    assert.ok(text.includes('5%'), text);
    assert.equal(text.includes('基準 10%'), false, text);
    assert.equal(text.includes('hash '), false);
    assert.equal(text.includes('policy '), false);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('Approval queue and drawer show below_min_price reason without discount threshold label', async () => {
  const approvalItem = {
    id: 'a2', quote_id: 'q2', content_revision: 1, engine: 'host', run_id: null, status: 'pending',
    step_no: 1, total_steps: 1, requested_by: 'u1', requester_name: '青木',
    requested_at: '2026-12-30T00:00:00Z', decided_by: null, decider_name: null, decided_at: null,
    decision_note: '', updated_at: '2026-12-30T00:00:00Z',
    quote_number: 'Q-2026-0200', quote_title: '最低単価のみ申請', quote_status: 'pending_approval',
    deal_id: 'd1', deal_name: '商談B', deal_owner_name: '青木',
    subtotal: 100000, discount_total: 5000, total: 95000,
    approval_reasons: ['below_min_price'], requires_approval: true,
    effective_discount_bp: 500, threshold_bp: 1000, line_count: 1,
    tax_rounding: 'floor', tax_total: 9500, grand_total: 104500,
  };
  handler = (method, path) => {
    if (method === 'GET' && path === '/api/quotes') return jsonResponse(200, []);
    if (method === 'GET' && path.startsWith('/api/approvals?')) return jsonResponse(200, [approvalItem]);
    if (method === 'GET' && path === '/api/approvals/a2') {
      return jsonResponse(200, {
        ...approvalItem,
        lines: [{
          id: 'l2', line_no: 1, product_id: 'p1', description: '商品B', quantity: 1,
          list_unit_price: 100000, min_unit_price: 98000, unit_price: 95000, discount_bp: 0,
          gross_amount: 100000, discount_amount: 5000, net_amount: 95000, tax_rate_bp: 1000, billing_cycle: 'one_time',
        }],
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const me = { user: { id: 'm1', name: '上長', role: 'manager' }, team: [], isManager: true, isAdmin: false, stallDays: 14, capabilities: {} };
  const { root, container } = await mount(Quotes, { me, rev: 0, changed() {}, say() {} });
  try {
    const queueTab = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('承認待ち')) as HTMLButtonElement;
    assert.ok(queueTab);
    await act(async () => { queueTab.click(); });
    await flush(35);

    const queueText = container.textContent ?? '';
    assert.ok(queueText.includes('最低単価を下回る'), queueText);
    assert.equal(queueText.includes('基準 10% 超'), false, queueText);

    const openBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('確認して判断')) as HTMLButtonElement;
    assert.ok(openBtn);
    await act(async () => { openBtn.click(); });
    await flush(35);

    const drawerText = dom.window.document.body.textContent ?? '';
    assert.ok(drawerText.includes('承認理由'), drawerText);
    assert.ok(drawerText.includes('最低単価を下回る'), drawerText);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
