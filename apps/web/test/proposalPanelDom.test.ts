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
let ProposalPanel: any;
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
const buttonByText = (container: Element, label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label || b.textContent?.includes(label)) as HTMLButtonElement | undefined;

async function mount(props: Record<string, any>) {
  const container = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(ProposalPanel, props));
  });
  await flush(45);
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
  ProposalPanel = (await vite.ssrLoadModule('/src/ui/ProposalPanel.tsx')).ProposalPanel;
});

after(async () => {
  await vite?.close();
  dom?.window.close();
});

test('ProposalPanel distinguishes hidden restricted fields from unset values and keeps only reject actionable', async () => {
  let rejectedId: string | null = null;
  const future = new Date(Date.now() + 5 * 86400_000).toISOString();
  const now = new Date().toISOString();

  handler = (method, path) => {
    if (method === 'GET' && path === '/api/proposals/availability') {
      return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    }
    if (method === 'GET' && path === '/api/deals/deal-1/proposals') {
      return jsonResponse(200, {
        dealId: 'deal-1',
        version: 1,
        currentValues: {},
        hiddenCurrentFields: ['next_step', 'next_step_due_date'],
        proposals: [{
          id: 'prop-hidden',
          dealId: 'deal-1',
          effectKind: 'deal.update',
          originKind: 'rule',
          status: 'open',
          decisionReasonCode: null,
          baseVersion: 1,
          fieldNames: ['next_step', 'next_step_due_date'],
          baseValues: {},
          proposedValues: {},
          hiddenFields: ['next_step', 'next_step_due_date'],
          reasons: ['更新候補'],
          derivedFromId: null,
          humanEditedFields: [],
          expiresAt: future,
          createdAt: now,
          updatedAt: now,
          payloadPurgedAt: null,
          isExpired: false,
        }],
      });
    }
    if (method === 'POST' && path === '/api/proposals/prop-hidden/reject') {
      rejectedId = 'prop-hidden';
      return jsonResponse(200, {
        proposal: {
          id: 'prop-hidden',
          dealId: 'deal-1',
          effectKind: 'deal.update',
          originKind: 'rule',
          status: 'rejected',
          decisionReasonCode: 'HUMAN_REJECTED',
          baseVersion: 1,
          fieldNames: ['next_step', 'next_step_due_date'],
          baseValues: {},
          proposedValues: {},
          hiddenFields: ['next_step', 'next_step_due_date'],
          reasons: ['更新候補'],
          derivedFromId: null,
          humanEditedFields: [],
          expiresAt: future,
          createdAt: now,
          updatedAt: now,
          payloadPurgedAt: null,
          isExpired: false,
        },
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount({ dealId: 'deal-1', dealVersion: 1, dealName: 'テスト商談' });
  try {
    const text = container.textContent ?? '';
    assert.ok(text.includes('閲覧できません'), 'hidden fields must show 閲覧できません');
    assert.equal(text.includes('（未設定）'), false, 'hidden fields must not be rendered as （未設定）');
    assert.ok(text.includes('修正・適用はできません'), 'note explaining disabled actions must appear');

    assert.equal(buttonByText(container, '適用'), undefined, 'apply button must be hidden');
    assert.equal(buttonByText(container, '編集して修正版を作成'), undefined, 'edit button must be hidden');
    const rejectBtn = buttonByText(container, '却下');
    assert.ok(rejectBtn, 'reject button must stay available');

    await act(async () => { rejectBtn!.click(); });
    await flush(35);
    assert.equal(rejectedId, 'prop-hidden');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('ProposalPanel renders empty readable values as （未設定） and keeps apply/edit buttons visible', async () => {
  const future = new Date(Date.now() + 5 * 86400_000).toISOString();
  const now = new Date().toISOString();

  handler = (method, path) => {
    if (method === 'GET' && path === '/api/proposals/availability') {
      return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    }
    if (method === 'GET' && path === '/api/deals/deal-2/proposals') {
      return jsonResponse(200, {
        dealId: 'deal-2',
        version: 1,
        currentValues: { next_step: '', next_step_due_date: null },
        proposals: [{
          id: 'prop-visible',
          dealId: 'deal-2',
          effectKind: 'deal.update',
          originKind: 'rule',
          status: 'open',
          decisionReasonCode: null,
          baseVersion: 1,
          fieldNames: ['next_step'],
          baseValues: { next_step: '' },
          proposedValues: { next_step: '次回連絡する' },
          reasons: ['更新候補'],
          derivedFromId: null,
          humanEditedFields: [],
          expiresAt: future,
          createdAt: now,
          updatedAt: now,
          payloadPurgedAt: null,
          isExpired: false,
        }],
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount({ dealId: 'deal-2', dealVersion: 1, dealName: '通常商談' });
  try {
    const text = container.textContent ?? '';
    assert.ok(text.includes('（未設定）'), 'empty readable value must show （未設定）');
    assert.equal(text.includes('閲覧できません'), false, 'readable value must not show 閲覧できません');
    assert.ok(buttonByText(container, '適用'), 'apply button must remain visible');
    assert.ok(buttonByText(container, '編集して修正版を作成'), 'edit button must remain visible');
    assert.ok(buttonByText(container, '却下'), 'reject button must remain visible');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('ProposalPanel clears apply confirmation and unlocks reject when refresh hides restricted fields, and omits note on closed proposals', async () => {
  const future = new Date(Date.now() + 5 * 86400_000).toISOString();
  const now = new Date().toISOString();
  let restricted = false;

  handler = (method, path) => {
    if (method === 'GET' && path === '/api/proposals/availability') {
      return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    }
    if (method === 'GET' && path === '/api/deals/deal-3/proposals') {
      if (!restricted) {
        return jsonResponse(200, {
          dealId: 'deal-3',
          version: 1,
          currentValues: { next_step: '旧値', next_step_due_date: null },
          proposals: [{
            id: 'prop-switch',
            dealId: 'deal-3',
            effectKind: 'deal.update',
            originKind: 'rule',
            status: 'open',
            decisionReasonCode: null,
            baseVersion: 1,
            fieldNames: ['next_step'],
            baseValues: { next_step: '旧値' },
            proposedValues: { next_step: '新値' },
            reasons: ['更新候補'],
            derivedFromId: null,
            humanEditedFields: [],
            expiresAt: future,
            createdAt: now,
            updatedAt: now,
            payloadPurgedAt: null,
            isExpired: false,
          }],
        });
      }
      return jsonResponse(200, {
        dealId: 'deal-3',
        version: 2,
        currentValues: {},
        hiddenCurrentFields: ['next_step', 'next_step_due_date'],
        proposals: [
          {
            id: 'prop-switch',
            dealId: 'deal-3',
            effectKind: 'deal.update',
            originKind: 'rule',
            status: 'open',
            decisionReasonCode: null,
            baseVersion: 1,
            fieldNames: ['next_step'],
            baseValues: {},
            proposedValues: {},
            hiddenFields: ['next_step', 'next_step_due_date'],
            reasons: ['更新候補'],
            derivedFromId: null,
            humanEditedFields: [],
            expiresAt: future,
            createdAt: now,
            updatedAt: now,
            payloadPurgedAt: null,
            isExpired: false,
          },
          {
            id: 'prop-closed-hidden',
            dealId: 'deal-3',
            effectKind: 'deal.update',
            originKind: 'rule',
            status: 'rejected',
            decisionReasonCode: 'HUMAN_REJECTED',
            baseVersion: 1,
            fieldNames: ['next_step'],
            baseValues: {},
            proposedValues: {},
            hiddenFields: ['next_step', 'next_step_due_date'],
            reasons: ['更新候補'],
            derivedFromId: null,
            humanEditedFields: [],
            expiresAt: future,
            createdAt: now,
            updatedAt: now,
            payloadPurgedAt: null,
            isExpired: false,
          },
        ],
      });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount({ dealId: 'deal-3', dealVersion: 1, dealName: '切替検証商談' });
  try {
    const applyBtn = buttonByText(container, '適用');
    assert.ok(applyBtn);
    await act(async () => { applyBtn!.click(); });
    await flush(25);
    assert.ok(container.querySelector('[aria-label="提案の適用確認"]'), 'apply confirmation dialog should open');

    // Policy changes to restrict Deal.next_step and dealVersion change triggers refresh.
    restricted = true;
    await act(async () => {
      root.render(React.createElement(ProposalPanel, { dealId: 'deal-3', dealVersion: 2, dealName: '切替検証商談' }));
    });
    await flush(45);

    assert.equal(container.querySelector('[aria-label="提案の適用確認"]'), null, 'apply confirmation dialog must close once fields are hidden');
    assert.equal(buttonByText(container, '適用'), undefined, 'apply button must disappear');
    assert.equal(buttonByText(container, '編集して修正版を作成'), undefined, 'edit button must disappear');
    const rejectBtn = buttonByText(container, '却下');
    assert.ok(rejectBtn && !rejectBtn.disabled, 'reject button must be unlocked');

    const closedArticle = container.querySelector('article[aria-label*="却下"]');
    assert.ok(closedArticle, 'closed hidden proposal card should render');
    assert.equal(closedArticle!.textContent?.includes('却下のみ可能です'), false, 'closed proposal must not show reject-only note');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('ProposalPanel closes revision editor and clears dirty state when refresh hides restricted fields', async () => {
  const future = new Date(Date.now() + 5 * 86400_000).toISOString();
  const now = new Date().toISOString();
  let restricted = false;
  const dirtyEvents: boolean[] = [];

  handler = (method, path) => {
    if (method === 'GET' && path === '/api/proposals/availability') {
      return jsonResponse(200, { available: true, tenantEnabled: true, syntheticDeclarationValid: true, applyEnabled: true, maxProposalsPerGeneration: 2, dailyGenerationLimit: 50 });
    }
    if (method === 'GET' && path === '/api/deals/deal-4/proposals') {
      return jsonResponse(200, restricted
        ? {
          dealId: 'deal-4',
          version: 2,
          currentValues: {},
          hiddenCurrentFields: ['next_step', 'next_step_due_date'],
          proposals: [{
            id: 'prop-edit',
            dealId: 'deal-4',
            effectKind: 'deal.update',
            originKind: 'rule',
            status: 'open',
            decisionReasonCode: null,
            baseVersion: 1,
            fieldNames: ['next_step'],
            baseValues: {},
            proposedValues: {},
            hiddenFields: ['next_step', 'next_step_due_date'],
            reasons: ['更新候補'],
            derivedFromId: null,
            humanEditedFields: [],
            expiresAt: future,
            createdAt: now,
            updatedAt: now,
            payloadPurgedAt: null,
            isExpired: false,
          }],
        }
        : {
          dealId: 'deal-4',
          version: 1,
          currentValues: { next_step: '旧値', next_step_due_date: null },
          proposals: [{
            id: 'prop-edit',
            dealId: 'deal-4',
            effectKind: 'deal.update',
            originKind: 'rule',
            status: 'open',
            decisionReasonCode: null,
            baseVersion: 1,
            fieldNames: ['next_step'],
            baseValues: { next_step: '旧値' },
            proposedValues: { next_step: '新値' },
            reasons: ['更新候補'],
            derivedFromId: null,
            humanEditedFields: [],
            expiresAt: future,
            createdAt: now,
            updatedAt: now,
            payloadPurgedAt: null,
            isExpired: false,
          }],
        });
    }
    return jsonResponse(404, { error: 'not found' });
  };

  const { root, container } = await mount({ dealId: 'deal-4', dealVersion: 1, dealName: '編集解除商談', onDirtyChange: (d: boolean) => dirtyEvents.push(d) });
  try {
    const editBtn = buttonByText(container, '編集して修正版を作成');
    assert.ok(editBtn);
    await act(async () => { editBtn!.click(); });
    await flush(25);
    assert.ok(container.querySelector('[aria-label="修正版エディタ"]'), 'revision editor should open');
    assert.equal(dirtyEvents.at(-1), true, 'opening editor marks panel dirty');

    restricted = true;
    await act(async () => {
      root.render(React.createElement(ProposalPanel, { dealId: 'deal-4', dealVersion: 2, dealName: '編集解除商談', onDirtyChange: (d: boolean) => dirtyEvents.push(d) }));
    });
    await flush(45);

    assert.equal(container.querySelector('[aria-label="修正版エディタ"]'), null, 'revision editor must close once fields are hidden');
    assert.equal(buttonByText(container, '編集して修正版を作成'), undefined, 'edit button must disappear');
    assert.equal(dirtyEvents.at(-1), false, 'closing editor clears dirty state');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
